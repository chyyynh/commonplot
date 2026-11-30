import type { WorkflowStep } from 'cloudflare:workers';
import { NonRetryableError } from 'cloudflare:workflows';
import type { Nodes, PhrasingContent, Root, RootContent } from 'mdast';
import { z } from 'zod';
import type { PlatformResource } from '../contracts/acquired-resource';
import { parseMarkdown, plainTextTree, resourceBody } from '../contracts/markdown';
import { isSocialLinkHost } from '../contracts/resource-links';
import { isXHost, resolveResourceUrl, ResourceUrlSchema } from '../contracts/resource-url';
import { crawlerUserAgent } from '../services/response';
import { fetchOk } from '../services/response';
import { FETCH_STEP_RETRIES, stepJson } from '../services/workflow-step';

const VideoVariantSchema = z.object({ url: z.string(), content_type: z.string(), bitrate: z.number().nonnegative().optional() });

const TwitterArticleInlineStyleSchema = z.object({
	offset: z.int().nonnegative(),
	length: z.int().nonnegative(),
	style: z.string(),
});

const DRAFT_TEXT_BLOCKS = ['unstyled', 'header-one', 'header-two', 'header-three', 'unordered-list-item', 'ordered-list-item'] as const;

type TwitterArticleContent = {
	type: (typeof DRAFT_TEXT_BLOCKS)[number] | 'image' | 'gif' | 'markdown' | 'divider';
	text?: string | null;
	url?: string | null;
	previewUrl?: string | null;
	inlineStyleRanges?: z.infer<typeof TwitterArticleInlineStyleSchema>[] | null;
};

const ARTICLE_INLINE_STYLES = {
	bold: 'strong',
	italic: 'emphasis',
	strikethrough: 'delete',
	code: 'inlineCode',
	monospace: 'inlineCode',
} as const;

function styledArticleText(block: TwitterArticleContent): PhrasingContent[] {
	const text = block.text ?? '';
	const ranges = (block.inlineStyleRanges ?? []).flatMap(({ offset, length, style }) => {
		const type = ARTICLE_INLINE_STYLES[style.trim().toLowerCase() as keyof typeof ARTICLE_INLINE_STYLES];
		return type && length > 0 && offset + length <= text.length ? [{ start: offset, end: offset + length, type }] : [];
	});
	const boundaries = [...new Set([0, text.length, ...ranges.flatMap(({ start, end }) => [start, end])])].sort((a, b) => a - b);
	const children: PhrasingContent[] = [];
	for (let index = 1; index < boundaries.length; index++) {
		const start = boundaries[index - 1]!;
		const end = boundaries[index]!;
		const styles = new Set(ranges.filter((range) => range.start <= start && range.end >= end).map(({ type }) => type));
		let target = children;
		// Reuse adjacent containers so overlapping provider ranges remain valid Markdown nesting.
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
		const value = text.slice(start, end);
		const previous = target.at(-1);
		if (previous?.type === type) previous.value += value;
		else target.push({ type, value });
	}
	return children;
}

function twitterArticleBlock(block: TwitterArticleContent): RootContent[] {
	if (block.type === 'markdown') return block.text?.trim() ? parseMarkdown(block.text).children : [];
	const children = styledArticleText(block);
	switch (block.type) {
		case 'header-one':
		case 'header-two':
		case 'header-three':
			return block.text?.trim()
				? [{ type: 'heading', depth: block.type === 'header-one' ? 1 : block.type === 'header-two' ? 2 : 3, children }]
				: [];
		case 'unordered-list-item':
		case 'ordered-list-item':
			return block.text?.trim()
				? [
						{
							type: 'list',
							ordered: block.type === 'ordered-list-item',
							children: [{ type: 'listItem', children: [{ type: 'paragraph', children }] }],
						},
					]
				: [];
		case 'image':
			return block.url ? [{ type: 'paragraph', children: [{ type: 'image', url: block.url, alt: '' }] }] : [];
		case 'gif':
			return [
				...(block.previewUrl
					? [{ type: 'paragraph' as const, children: [{ type: 'image' as const, url: block.previewUrl, alt: 'GIF' }] }]
					: []),
				...(block.url
					? [
							{
								type: 'paragraph' as const,
								children: [{ type: 'link' as const, url: block.url, children: [{ type: 'text' as const, value: 'GIF' }] }],
							},
						]
					: []),
			];
		case 'divider':
			return [{ type: 'thematicBreak' }];
		case 'unstyled':
			return block.text?.trim() ? [{ type: 'paragraph', children }] : [];
	}
	return [];
}

/** The Article's blocks as one tree; consecutive items of one list type are one list. */
function twitterArticleTree(blocks: TwitterArticleContent[]): Root {
	const tree: Root = { type: 'root', children: [] };
	let previous: TwitterArticleContent | undefined;
	for (const block of blocks) {
		const nodes = twitterArticleBlock(block);
		if (!nodes.length) continue;
		const list = tree.children.at(-1);
		const [item] = nodes;
		if (previous?.type === block.type && list?.type === 'list' && item?.type === 'list') list.children.push(...item.children);
		else tree.children.push(...nodes);
		previous = block;
	}
	return tree;
}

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
				inlineStyleRanges: z.array(TwitterArticleInlineStyleSchema).optional(),
				entityRanges: z.array(z.object({ key: z.int() })).optional(),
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
	const response = await fetchOk(`https://api.fxtwitter.com/i/status/${tweetId}`, {
		label: `FxTwitter post ${tweetId}`,
		timeoutMs: 10_000,
		headers: { 'user-agent': crawlerUserAgent() },
	});
	const { tweet } = z.object({ tweet: FxTweetSchema }).parse(await response.json());
	if (tweet.id !== tweetId) throw new Error(`FxTwitter returned post ${tweet.id} for ${tweetId}`);
	return tweet;
}

/** An Article's Draft.js blocks as the blocks this file writes: atomic ones resolved through the entity and media maps. */
function articleBlocks(article: NonNullable<FxTweet['article']>): TwitterArticleContent[] {
	const entities = new Map(article.content.entityMap.map(({ key, value }) => [key, value]));
	const media = new Map((article.media_entities ?? []).map(({ media_id, media_info }) => [media_id, media_info]));
	return article.content.blocks.flatMap((block): TwitterArticleContent[] => {
		if (block.type !== 'atomic') {
			// Other text blocks (quotes, code) keep their words as paragraphs.
			const type = DRAFT_TEXT_BLOCKS.find((type) => type === block.type) ?? 'unstyled';
			return [{ type, text: block.text, inlineStyleRanges: block.inlineStyleRanges ?? null }];
		}
		const entity = entities.get(String(block.entityRanges?.[0]?.key));
		if (entity?.type === 'DIVIDER') return [{ type: 'divider' }];
		if (entity?.type === 'MARKDOWN') {
			const markdown = z.object({ markdown: z.string() }).safeParse(entity.data).data?.markdown;
			return markdown ? [{ type: 'markdown', text: markdown }] : [];
		}
		if (entity?.type !== 'MEDIA') return [];
		const mediaId = z.object({ mediaItems: z.array(z.object({ mediaId: z.string() })) }).safeParse(entity.data).data
			?.mediaItems[0]?.mediaId;
		const info = mediaId ? media.get(mediaId) : undefined;
		if (info?.__typename === 'ApiImage' && info.original_img_url) return [{ type: 'image', url: info.original_img_url }];
		const preview = info?.preview_image?.original_img_url;
		if (info?.__typename === 'ApiGif') return [{ type: 'gif', previewUrl: preview ?? null, url: info.variants?.[0]?.url ?? null }];
		return preview ? [{ type: 'image', url: preview }] : [];
	});
}

function twitterCreator(tweet: FxTweet) {
	const { author } = tweet;
	const handle = author.screen_name.replace(/^\s*@/, '').trim();
	const literal = author.name.trim();
	if (!handle || !literal) throw new NonRetryableError(`Tweet ${tweet.id} has no complete author`);
	return {
		role: 'author' as const,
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
	const text = tweet.raw_text.text.trim();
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
function expandKnownTweetUrlsIn(node: Nodes, expansions: Map<string, string>): void {
	const expand = (text: string) => text.replace(TCO_TOKEN_RE, (token) => expansions.get(token) ?? token);
	if ('value' in node && typeof node.value === 'string') node.value = expand(node.value);
	if ('url' in node && typeof node.url === 'string') node.url = expand(node.url);
	if ('children' in node) for (const child of node.children) expandKnownTweetUrlsIn(child, expansions);
}

/**
 * A post read from FxTwitter, which is free and needs no key. One that carries an Article is that Article, a blog:
 * FxTwitter attaches an Article only to the post that publishes it, so a post sharing someone else's stays a post.
 */
async function scrapeTweet(tweetId: string): Promise<PlatformResource> {
	const tweet = await fetchFxTweet(tweetId);
	const creators = [twitterCreator(tweet)];
	const expansions = tcoExpansions(tweet);
	const resource = { source: 'Twitter', summary: null, fileType: null };

	if (tweet.article) {
		const title = tweet.article.title.trim();
		const tree = twitterArticleTree(articleBlocks(tweet.article));
		expandKnownTweetUrlsIn(tree, expansions);
		if (!title || !tree.children.length)
			throw new NonRetryableError(`Twitter longform ${tweetId} requires both title and renderable content`);
		const publishedDate = tweet.article.created_at?.trim() || tweet.created_at;
		if (Number.isNaN(new Date(publishedDate).getTime()))
			throw new NonRetryableError(`Twitter longform ${tweetId} requires a valid published date`);
		return {
			kind: 'blog',
			title,
			tree: resourceBody(tree),
			publishedDate,
			creators,
			kindMetadata: null,
			previewImageUrl: tweet.article.cover_media?.media_info?.original_img_url?.trim() || null,
			...resource,
			subjectUrl: null,
		};
	}

	const attachments = tweetAttachments(tweet);
	const content = expandTweetUrls(tweet, expansions);
	// A photo or GIF posted without a caption is the post its media makes.
	if (!content && !attachments.length) throw new NonRetryableError(`Tweet ${tweetId} has no text or media`);
	// The quoted post is its own Resource, and X shows its box instead of a link's card, so the quote wins.
	const quotedUrl = tweet.quote && tweetIdOf(tweet.quote.url) === tweet.quote.id ? tweet.quote.url : undefined;
	const linkedUrl = [...expansions.values()].find((url) => {
		const hostname = URL.parse(url)?.hostname;
		return hostname && !isXHost(hostname) && !isSocialLinkHost(hostname);
	});
	// A post is its author and text; it has no title or summary.
	return {
		kind: 'post',
		title: null,
		// A post's text is plain text: `*` and `#` in it are what its author typed, not Markdown.
		tree: resourceBody(plainTextTree(content)),
		publishedDate: tweet.created_at,
		creators,
		kindMetadata: { attachments },
		previewImageUrl: null,
		...resource,
		subjectUrl: ResourceUrlSchema.safeParse(quotedUrl ?? linkedUrl).data ?? null,
	};
}

export function stageTwitterAcquisition(step: WorkflowStep, tweetId: string) {
	return stepJson(step, 'acquire-twitter-v7', { retries: FETCH_STEP_RETRIES, timeout: '120 seconds' }, () => scrapeTweet(tweetId));
}
