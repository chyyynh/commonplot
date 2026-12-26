import type { WorkflowStep } from 'cloudflare:workers';
import { NonRetryableError } from 'cloudflare:workflows';
import type { Nodes, Paragraph, PhrasingContent, Root, RootContent } from 'mdast';
import { visit } from 'unist-util-visit';
import { z } from 'zod';
import { decodeCharacterReferences, parseMarkdown, plainTextTree } from '../contracts/markdown';
import type { QuotedPost } from '../contracts/resource-kinds';
import { isXHost, resolveResourceUrl, ResourceUrlSchema } from '../contracts/resource-url';
import { crawlerUserAgent, fetchJson } from '../lib/response';
import { FETCH_STEP_RETRIES, stepJson } from '../lib/workflow-step';
import { embedOf, isSocialLinkHost } from './links';
import type { PlatformResource } from './types';

const VideoVariantSchema = z.object({ url: z.string(), content_type: z.string(), bitrate: z.number().nonnegative().optional() });

const FxMediaSchema = z.object({
	type: z.enum(['photo', 'video', 'gif']),
	url: z.string(),
	thumbnail_url: z.string().optional(),
	width: z.number().optional(),
	height: z.number().optional(),
	variants: z.array(VideoVariantSchema).optional(),
});

const FxAuthorSchema = z.object({
	id: z.string().regex(/^\d+$/).optional(),
	screen_name: z.string(),
	name: z.string(),
	avatar_url: z.string().nullish(),
	verification: z.object({ verified: z.boolean() }).nullish(),
});

const FxArticleMediaInfoSchema = z.object({
	__typename: z.string(),
	original_img_url: z.string().optional(),
	preview_image: z.object({ original_img_url: z.string() }).optional(),
	variants: z.array(z.object({ url: z.string() })).optional(),
});

/** A stretch of a block's text, in UTF-16 units as JavaScript counts them. */
const DraftRangeSchema = z.object({ offset: z.int().nonnegative(), length: z.int().nonnegative() });

/** X Articles arrive as Draft.js raw content: text blocks plus atomic blocks pointing into entityMap. */
const FxArticleSchema = z.object({
	title: z.string(),
	created_at: z.string().nullish(),
	cover_media: z.object({ media_info: FxArticleMediaInfoSchema.optional() }).nullish(),
	content: z.object({
		blocks: z.array(
			z.object({
				type: z.string(),
				text: z.string(),
				inlineStyleRanges: z.array(DraftRangeSchema.extend({ style: z.string() })).optional(),
				entityRanges: z.array(DraftRangeSchema.extend({ key: z.int() })).optional(),
			}),
		),
		entityMap: z.array(z.object({ key: z.string(), value: z.object({ type: z.string(), data: z.record(z.string(), z.unknown()) }) })),
	}),
	media_entities: z.array(z.object({ media_id: z.string(), media_info: FxArticleMediaInfoSchema.optional() })).nullish(),
});

const FxTweetSchema = z.object({
	id: z.string().regex(/^\d+$/),
	url: z.string().min(1),
	created_at: z.string().min(1),
	// raw_text keeps the t.co tokens; its url facets map each one to its destination.
	raw_text: z.object({
		text: z.string(),
		facets: z.array(z.object({ type: z.string(), original: z.string().optional(), replacement: z.string().optional() })),
	}),
	author: FxAuthorSchema,
	media: z.object({ all: z.array(FxMediaSchema).optional() }).nullish(),
	article: FxArticleSchema.nullish(),
	get quote(): z.ZodCatch<z.ZodOptional<z.ZodNullable<typeof FxTweetSchema>>> {
		return FxTweetSchema.nullish().catch(null);
	},
});

type FxTweet = z.infer<typeof FxTweetSchema>;

async function fetchFxTweet(tweetId: string): Promise<FxTweet> {
	// FxTwitter rejects requests without an identifying User-Agent (HTTP 401).
	const { tweet } = await fetchJson(`https://api.fxtwitter.com/i/status/${tweetId}`, z.object({ tweet: FxTweetSchema }), {
		label: `FxTwitter post ${tweetId}`,
		timeoutMs: 10_000,
		// It answers 404 in spells for posts that are there.
		transient: [404],
		headers: { 'user-agent': crawlerUserAgent() },
	});
	if (tweet.id !== tweetId) throw new Error(`FxTwitter returned post ${tweet.id} for ${tweetId}`);
	return tweet;
}

type FxArticle = NonNullable<FxTweet['article']>;
type DraftBlock = FxArticle['content']['blocks'][number];
type DraftEntities = Map<string, FxArticle['content']['entityMap'][number]['value']>;

const INLINE_STYLES = {
	bold: 'strong',
	italic: 'emphasis',
	strikethrough: 'delete',
	code: 'inlineCode',
	monospace: 'inlineCode',
} as const;

/** The block's text from `from` to `to`, with its inline styles. */
function styledText(block: DraftBlock, from: number, to: number): PhrasingContent[] {
	const ranges = (block.inlineStyleRanges ?? []).flatMap(({ offset, length, style }) => {
		const type = INLINE_STYLES[style.trim().toLowerCase() as keyof typeof INLINE_STYLES];
		const start = Math.max(offset, from);
		const end = Math.min(offset + length, to);
		return type && start < end && offset + length <= block.text.length ? [{ start, end, type }] : [];
	});
	const boundaries = [...new Set([from, to, ...ranges.flatMap(({ start, end }) => [start, end])])].sort((a, b) => a - b);
	const children: PhrasingContent[] = [];
	for (let index = 1; index < boundaries.length; index++) {
		const start = boundaries[index - 1]!;
		const end = boundaries[index]!;
		const styles = new Set(ranges.filter((range) => range.start <= start && range.end >= end).map(({ type }) => type));
		let target = children;
		// Reuse adjacent containers so overlapping ranges remain valid Markdown nesting.
		for (const type of ['strong', 'emphasis', 'delete'] as const) {
			if (!styles.has(type)) continue;
			const previous = target.at(-1);
			if (previous?.type === type && 'children' in previous) target = previous.children;
			else {
				const children: PhrasingContent[] = [];
				target.push({ type, children });
				target = children;
			}
		}
		const type = styles.has('inlineCode') ? 'inlineCode' : 'text';
		const value = block.text.slice(start, end);
		const previous = target.at(-1);
		if (previous?.type === type) previous.value += value;
		else target.push({ type, value });
	}
	return children;
}

/** The block's text with its styles and its links, which are entities over stretches of it. */
function blockText(block: DraftBlock, entities: DraftEntities): PhrasingContent[] {
	const links = (block.entityRanges ?? [])
		.flatMap(({ key, offset, length }) => {
			const entity = entities.get(String(key));
			const url = entity?.type === 'LINK' ? ResourceUrlSchema.safeParse(entity.data.url).data : undefined;
			return url && length > 0 && offset + length <= block.text.length ? [{ start: offset, end: offset + length, url }] : [];
		})
		.sort((a, b) => a.start - b.start);
	const children: PhrasingContent[] = [];
	let at = 0;
	for (const link of links) {
		if (link.start < at) continue;
		children.push(...styledText(block, at, link.start), { type: 'link', url: link.url, children: styledText(block, link.start, link.end) });
		at = link.end;
	}
	return [...children, ...styledText(block, at, block.text.length)];
}

const paragraphOf = (...children: PhrasingContent[]): Paragraph => ({ type: 'paragraph', children });

/** What an atomic block stands for: a divider, Markdown the author pasted, a picture, or another post. */
function atomicBlock(block: DraftBlock, entities: DraftEntities, article: FxArticle): RootContent[] {
	const entity = entities.get(String(block.entityRanges?.[0]?.key));
	if (entity?.type === 'DIVIDER') return [{ type: 'thematicBreak' }];
	if (entity?.type === 'MARKDOWN') return typeof entity.data.markdown === 'string' ? parseMarkdown(entity.data.markdown).children : [];
	if (entity?.type === 'TWEET') {
		const id = z.string().regex(/^\d+$/).safeParse(entity.data.tweetId).data;
		const post = embedOf(id && `https://x.com/i/status/${id}`);
		return post ? [post] : [];
	}
	if (entity?.type !== 'MEDIA') return [];
	const { mediaItems, caption } = z
		.object({ mediaItems: z.array(z.object({ mediaId: z.string() })), caption: z.string().nullish() })
		.catch({ mediaItems: [] })
		.parse(entity.data);
	const info = article.media_entities?.find(({ media_id }) => media_id === mediaItems[0]?.mediaId)?.media_info;
	const preview = info?.preview_image?.original_img_url;
	const gif = info?.__typename === 'ApiGif';
	const picture = (info?.__typename === 'ApiImage' && info.original_img_url) || preview;
	const media: Paragraph[] = [
		...(picture ? [paragraphOf({ type: 'image', url: picture, alt: gif ? 'GIF' : '' })] : []),
		// A GIF is a video file; its still stands in the body and the file is linked.
		...(gif && info.variants?.[0]
			? [paragraphOf({ type: 'link', url: info.variants[0].url, children: [{ type: 'text', value: 'GIF' }] })]
			: []),
	];
	if (!media.length || !caption?.trim()) return media;
	return [
		{
			type: 'container',
			kind: 'figure',
			children: [...media, { type: 'caption', children: [paragraphOf({ type: 'text', value: caption.trim() })] }],
		},
	];
}

function articleBlock(block: DraftBlock, entities: DraftEntities, article: FxArticle): RootContent[] {
	if (block.type === 'atomic') return atomicBlock(block, entities, article);
	if (!block.text.trim()) return [];
	const children = blockText(block, entities);
	switch (block.type) {
		case 'header-one':
			return [{ type: 'heading', depth: 1, children }];
		case 'header-two':
			return [{ type: 'heading', depth: 2, children }];
		case 'header-three':
			return [{ type: 'heading', depth: 3, children }];
		case 'unordered-list-item':
		case 'ordered-list-item':
			return [
				{
					type: 'list',
					ordered: block.type === 'ordered-list-item',
					children: [{ type: 'listItem', children: [paragraphOf(...children)] }],
				},
			];
		case 'blockquote':
			return [{ type: 'blockquote', children: [paragraphOf(...children)] }];
		default:
			// Any other text block keeps its words as a paragraph.
			return [paragraphOf(...children)];
	}
}

/** The Article's body; consecutive items of one list type are one list, and consecutive quoted blocks one quote. */
function articleTree(article: FxArticle): Root {
	const entities: DraftEntities = new Map(article.content.entityMap.map(({ key, value }) => [key, value]));
	const tree: Root = { type: 'root', children: [] };
	let previous: string | undefined;
	for (const block of article.content.blocks) {
		const nodes = articleBlock(block, entities, article);
		if (!nodes.length) continue;
		const last = tree.children.at(-1);
		const [node] = nodes;
		const continues = previous === block.type && block.type !== 'atomic';
		if (continues && last?.type === 'list' && node?.type === 'list') last.children.push(...node.children);
		else if (continues && last?.type === 'blockquote' && node?.type === 'blockquote') last.children.push(...node.children);
		else tree.children.push(...nodes);
		previous = block.type;
	}
	return tree;
}

function twitterCreator(tweet: FxTweet) {
	const { author } = tweet;
	const handle = author.screen_name.replace(/^\s*@/, '').trim();
	const literal = author.name.trim();
	if (!handle || !literal) throw new NonRetryableError(`Tweet ${tweet.id} has no complete author`);
	return {
		literal,
		handle,
		...(author.avatar_url?.trim() ? { avatarUrl: author.avatar_url.trim() } : {}),
		profileUrl: `https://x.com/${encodeURIComponent(handle)}`,
		...(author.verification ? { verified: author.verification.verified } : {}),
		...(author.id ? { account: { platform: 'twitter' as const, id: author.id } } : {}),
	};
}

function tweetAttachments(tweet: FxTweet) {
	return (tweet.media?.all ?? []).flatMap((media) => {
		// A video's or GIF's picture is its poster.
		const url = (media.type === 'photo' ? media.url : (media.thumbnail_url ?? '')).trim();
		if (!url) return [];
		const playback =
			media.type === 'photo'
				? undefined
				: media.variants
						?.flatMap((variant) => {
							const type = variant.content_type.toLowerCase();
							const src = ResourceUrlSchema.safeParse(variant.url).data;
							return src && (type === 'video/mp4' || type === 'application/x-mpegurl')
								? [{ url: src, type, bitrate: variant.bitrate ?? 0 } as const]
								: [];
						})
						.sort((a, b) => Number(b.type === 'video/mp4') - Number(a.type === 'video/mp4') || b.bitrate - a.bitrate)[0];
		return [
			{
				kind: media.type === 'photo' ? 'image' : media.type === 'gif' ? 'animated' : 'video',
				url,
				...(playback ? { playback: { url: playback.url, type: playback.type } } : {}),
				...(media.width && media.height ? { width: media.width, height: media.height } : {}),
			} as const,
		];
	});
}

const TCO_TOKEN_RE = /https?:\/\/t\.co\/[A-Za-z0-9]+/g;

/** Each t.co token in the post's text that its url facets map to a destination. A media token has none. */
function tcoExpansions(tweet: FxTweet): Map<string, string> {
	const expansions = new Map<string, string>();
	for (const facet of tweet.raw_text.facets) {
		const token = facet.original?.trim();
		const expanded = facet.replacement?.trim();
		if (facet.type === 'url' && token && expanded) expansions.set(token, expanded);
	}
	return expansions;
}

function tweetIdOf(url: string): string | undefined {
	return resolveResourceUrl(url)?.identifiers.find(({ scheme }) => scheme === 'twitter')?.value;
}

/**
 * The post's text the way X shows it: each t.co token becomes its destination. A token X hides is dropped: a media
 * link (one pointing at the post's own photo or video page, or with no destination at all) and a trailing link to the
 * quoted post, which the quote box shows instead.
 */
function expandTweetUrls(tweet: FxTweet, expansions: Map<string, string>): string {
	// X writes `<`, `>` and `&` in a post as HTML character references.
	const text = decodeCharacterReferences(tweet.raw_text.text).trim();
	const replacements = new Map<string, string>();
	for (const [token, expanded] of expansions) {
		const parsed = URL.parse(expanded);
		const mediaLink =
			parsed && resolveResourceUrl(expanded)?.resourcePlatform === 'twitter' && /\/status\/\d+\/(?:photo|video)\/\d+/.test(parsed.pathname);
		replacements.set(token, mediaLink ? '' : expanded);
	}
	const trailing = text.match(/(https?:\/\/\S+)\s*$/)?.[1];
	if (tweet.quote && trailing && tweetIdOf(replacements.get(trailing) ?? trailing) === tweet.quote.id) replacements.set(trailing, '');
	return text
		.replace(TCO_TOKEN_RE, (token) => replacements.get(token) ?? '')
		.replace(/[^\S\n]+\n/g, '\n')
		.replace(/[^\S\n]{2,}/g, ' ')
		.trim();
}

/** Mapped t.co tokens expanded in an Article's text, link and image URLs; an unmapped one is the Article's own link. */
function expandKnownTweetUrlsIn(tree: Nodes, expansions: Map<string, string>): void {
	const expand = (text: string) => text.replace(TCO_TOKEN_RE, (token) => expansions.get(token) ?? token);
	visit(tree, (node) => {
		if ('value' in node && typeof node.value === 'string') node.value = expand(node.value);
		if ('url' in node && typeof node.url === 'string') node.url = expand(node.url);
	});
}

/** The quoted post as its box shows it; an Article it publishes is its title. */
function quotedPost(quote: FxTweet): QuotedPost {
	const published = new Date(quote.created_at);
	return {
		url: quote.url,
		text: quote.article?.title.trim() || expandTweetUrls(quote, tcoExpansions(quote)),
		creator: twitterCreator(quote),
		...(Number.isNaN(published.getTime()) ? {} : { publishedAt: published.toISOString() }),
		attachments: tweetAttachments(quote),
	};
}

/**
 * A post read from FxTwitter, which is free and needs no key. One that carries an Article is that Article, a blog:
 * FxTwitter attaches an Article only to the post that publishes it, so a post sharing someone else's stays a post.
 */
async function scrapeTweet(tweetId: string): Promise<PlatformResource> {
	const tweet = await fetchFxTweet(tweetId);
	const creators = [twitterCreator(tweet)];
	const expansions = tcoExpansions(tweet);

	if (tweet.article) {
		const title = tweet.article.title.trim();
		const tree = articleTree(tweet.article);
		expandKnownTweetUrlsIn(tree, expansions);
		if (!title || !tree.children.length)
			throw new NonRetryableError(`Twitter longform ${tweetId} requires both title and renderable content`);
		const publishedDate = tweet.article.created_at?.trim() || tweet.created_at;
		if (Number.isNaN(new Date(publishedDate).getTime()))
			throw new NonRetryableError(`Twitter longform ${tweetId} requires a valid published date`);
		return {
			kind: 'blog',
			source: 'Twitter',
			title,
			tree,
			publishedDate,
			creators,
			previewImageUrl: tweet.article.cover_media?.media_info?.original_img_url?.trim() || null,
		};
	}

	const attachments = tweetAttachments(tweet);
	const content = expandTweetUrls(tweet, expansions);
	// A photo or GIF posted without a caption is the post its media makes.
	if (!content && !attachments.length) throw new NonRetryableError(`Tweet ${tweetId} has no text or media`);
	// X shows a quoted post's box instead of a link's card, so the quote wins.
	const quote = tweet.quote && tweet.quote.author.name.trim() && tweetIdOf(tweet.quote.url) === tweet.quote.id ? tweet.quote : undefined;
	const linkedUrl = [...expansions.values()].find((url) => {
		const hostname = URL.parse(url)?.hostname;
		return hostname && !isXHost(hostname) && !isSocialLinkHost(hostname);
	});
	// A post is its author and text; it has no title or summary.
	return {
		kind: 'post',
		source: 'Twitter',
		// A post's text is plain text: `*` and `#` in it are what its author typed, not Markdown.
		tree: plainTextTree(content),
		publishedDate: tweet.created_at,
		creators,
		kindMetadata: { attachments, ...(quote ? { quote: quotedPost(quote) } : {}) },
		subjectUrl: ResourceUrlSchema.safeParse(quote?.url ?? linkedUrl).data ?? null,
	};
}

export function stageTwitterAcquisition(step: WorkflowStep, tweetId: string) {
	return stepJson(step, 'acquire-twitter-v10', { retries: FETCH_STEP_RETRIES, timeout: '120 seconds' }, () => scrapeTweet(tweetId));
}
