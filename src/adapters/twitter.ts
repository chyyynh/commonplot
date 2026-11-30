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

type VideoVariant = z.infer<typeof VideoVariantSchema>;

/** A post as the rest of this file reads it, whatever FxTwitter calls its fields. */
type Tweet = {
	id: string;
	url: string;
	createdAt: string;
	author?: { id?: string; userName: string; name: string; profilePicture?: string; isBlueVerified?: boolean };
	text: string;
	extendedEntities?: {
		media?: {
			media_url_https: string;
			type: string;
			video_info?: { variants: VideoVariant[] };
			sizes?: { large?: { w: number; h: number } };
		}[];
	};
	entities?: { urls?: { expanded_url?: string; url?: string }[] };
	lang?: string;
	quoted_tweet?: Tweet | null;
};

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

/** An X Article as blocks. FxTwitter attaches one only to the post that publishes it, so its author is the post's. */
type TwitterArticle = {
	title: string;
	cover_media_img_url: string | null;
	contents: TwitterArticleContent[];
	createdAt: string | null;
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
function twitterArticleTree(article: TwitterArticle): Root {
	const tree: Root = { type: 'root', children: [] };
	let previous: TwitterArticleContent | undefined;
	for (const block of article.contents ?? []) {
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
	lang: z.string().max(35).nullish(),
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

function tweetFromFx(fx: FxTweet): Tweet {
	return {
		id: fx.id,
		url: fx.url,
		createdAt: fx.created_at,
		author: {
			...(fx.author.id ? { id: fx.author.id } : {}),
			userName: fx.author.screen_name,
			name: fx.author.name,
			...(fx.author.avatar_url ? { profilePicture: fx.author.avatar_url } : {}),
			...(fx.author.verification ? { isBlueVerified: fx.author.verification.verified } : {}),
		},
		text: fx.raw_text.text,
		// Media t.co tokens stay unmapped, so expansion drops them.
		entities: {
			urls: fx.raw_text.facets.flatMap(({ type, original, replacement }) =>
				type === 'url' && original && replacement ? [{ url: original, expanded_url: replacement }] : [],
			),
		},
		extendedEntities: {
			media: (fx.media?.all ?? []).map((media) => ({
				// A video's media URL is its poster, as in Twitter's own entities.
				media_url_https: media.type === 'photo' ? media.url : (media.thumbnail_url ?? ''),
				type: media.type === 'gif' ? 'animated_gif' : media.type,
				...(media.variants?.length ? { video_info: { variants: media.variants } } : {}),
				...(media.width && media.height ? { sizes: { large: { w: media.width, h: media.height } } } : {}),
			})),
		},
		...(fx.lang ? { lang: fx.lang } : {}),
		quoted_tweet: fx.quote ? tweetFromFx(fx.quote) : null,
	};
}

function articleFromFx(article: NonNullable<FxTweet['article']>): TwitterArticle {
	const entities = new Map(article.content.entityMap.map(({ key, value }) => [key, value]));
	const media = new Map((article.media_entities ?? []).map(({ media_id, media_info }) => [media_id, media_info]));
	const contents = article.content.blocks.flatMap((block): TwitterArticleContent[] => {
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
	return {
		title: article.title,
		cover_media_img_url: article.cover_media?.media_info?.original_img_url ?? null,
		contents,
		createdAt: article.created_at ?? null,
	};
}

function requiredTweetAuthor(tweet: Tweet): NonNullable<Tweet['author']> {
	if (!tweet.author?.userName.trim() || !tweet.author.name.trim()) {
		throw new NonRetryableError(`Tweet ${tweet.id} has no complete author`);
	}
	return tweet.author;
}

function tweetAttachments(tweet: Tweet) {
	return (
		tweet.extendedEntities?.media?.flatMap((media) => {
			const url = media.media_url_https.trim();
			if (!url) return [];
			const playback =
				media.type === 'photo'
					? undefined
					: media.video_info?.variants
							.flatMap((variant) => {
								const type = variant.content_type.toLowerCase();
								const src = ResourceUrlSchema.safeParse(variant.url).data;
								return src && (type === 'video/mp4' || type === 'application/x-mpegurl')
									? [{ url: src, type, bitrate: variant.bitrate ?? 0 } as const]
									: [];
							})
							.sort((a, b) => Number(b.type === 'video/mp4') - Number(a.type === 'video/mp4') || b.bitrate - a.bitrate)[0];
			return [
				{
					kind: media.type === 'photo' ? 'image' : media.type === 'animated_gif' ? 'animated' : 'video',
					url,
					...(playback ? { playback: { url: playback.url, type: playback.type } } : {}),
					...(media.sizes?.large ? { width: media.sizes.large.w, height: media.sizes.large.h } : {}),
				} as const,
			];
		}) ?? []
	);
}

const TCO_TOKEN_RE = /https?:\/\/t\.co\/[A-Za-z0-9]+/g;

/** Each t.co token the tweet's url entities map to an expanded URL. */
function tcoExpansions(tweet: Tweet): Map<string, string> {
	const expansions = new Map<string, string>();
	for (const entity of tweet.entities?.urls ?? []) {
		const token = entity.url?.trim();
		const expanded = entity.expanded_url?.trim();
		if (token && expanded) expansions.set(token, expanded);
	}
	return expansions;
}

/**
 * Rewrite tweet text the way Twitter renders it: each t.co token becomes its
 * expanded URL. Tokens are dropped when Twitter hides them — media links
 * (expansions pointing at the tweet's own photo/video pages, or t.co with no
 * url entity at all) and a trailing link to the quoted tweet (the quote box
 * renders instead).
 */
function expandTweetUrls(text: string, tweet: Tweet): string {
	const replacements = new Map<string, string>();
	for (const [token, expanded] of tcoExpansions(tweet)) {
		const parsed = URL.parse(expanded);
		const mediaLink =
			parsed && resolveResourceUrl(expanded)?.resourcePlatform === 'twitter' && /\/status\/\d+\/(?:photo|video)\/\d+/.test(parsed.pathname);
		replacements.set(token, mediaLink ? '' : expanded);
	}
	const quotedTweetId = tweet.quoted_tweet?.id;
	const trailing = text.match(/(https?:\/\/\S+)\s*$/)?.[1];
	if (quotedTweetId && trailing) {
		const expandedTrailing = replacements.get(trailing) ?? trailing;
		if (tweetIdOf(expandedTrailing) === quotedTweetId) {
			replacements.set(trailing, '');
		}
	}
	return text
		.replace(TCO_TOKEN_RE, (token) => replacements.get(token) ?? '')
		.replace(/[^\S\n]+\n/g, '\n')
		.replace(/[^\S\n]{2,}/g, ' ')
		.trim();
}

/** Expand mapped t.co tokens only — for longform bodies, where unmapped t.co are the article's own links. */
function expandKnownTweetUrls(text: string, tweet: Tweet): string {
	const replacements = tcoExpansions(tweet);
	return text.replace(TCO_TOKEN_RE, (token) => replacements.get(token) ?? token);
}

/** The same expansion in a tree's text, link and image URLs. */
function expandKnownTweetUrlsIn(node: Nodes, tweet: Tweet): void {
	if ('value' in node && typeof node.value === 'string') node.value = expandKnownTweetUrls(node.value, tweet);
	if ('url' in node && typeof node.url === 'string') node.url = expandKnownTweetUrls(node.url, tweet);
	if ('children' in node) for (const child of node.children) expandKnownTweetUrlsIn(child, tweet);
}

function tweetIdOf(url: string): string | undefined {
	return resolveResourceUrl(url)?.identifiers.find(({ scheme }) => scheme === 'twitter')?.value;
}

/** The post's own Article as a blog. */
function scrapeTwitterLongform(tweet: Tweet, longform: TwitterArticle) {
	const tweetId = tweet.id;
	const author = requiredTweetAuthor(tweet);
	const title = longform.title?.trim();
	const tree = twitterArticleTree(longform);
	expandKnownTweetUrlsIn(tree, tweet);
	if (!title || !tree.children.length)
		throw new NonRetryableError(`Twitter longform ${tweetId} requires both title and renderable content`);
	const publishedDate = longform.createdAt?.trim() || tweet.createdAt;
	if (Number.isNaN(new Date(publishedDate).getTime()))
		throw new NonRetryableError(`Twitter longform ${tweetId} requires a valid published date`);

	console.info({ tag: 'TWITTER', msg: 'Longform fetched', title });

	return {
		kind: 'blog' as const,
		title,
		tree: resourceBody(tree),
		publishedDate,
		creators: [twitterCreator(author)],
		kindMetadata: null,
		previewImageUrl: longform.cover_media_img_url?.trim() || null,
		subjectUrl: null,
	};
}

function resolveTweetContent(tweet: Tweet, article: TwitterArticle | null) {
	const expandedUrls = (tweet.entities?.urls ?? []).flatMap((url) => {
		const expandedUrl = url.expanded_url?.trim();
		return expandedUrl ? [expandedUrl] : [];
	});
	const linkedContentUrl = expandedUrls.find((url) => {
		const hostname = URL.parse(url)?.hostname;
		return hostname && !isXHost(hostname) && !isSocialLinkHost(hostname);
	});
	// The quoted tweet is its own Resource; the quote box renders from that subject.
	const quote = tweet.quoted_tweet;
	const quotedUrl = quote && tweetIdOf(quote.url) === quote.id ? quote.url : undefined;
	// X shows the quote box instead of a link card, so the quote wins.
	const subjectUrl = quotedUrl ?? linkedContentUrl;
	const resource = { source: 'Twitter', summary: null, fileType: null };

	// FxTwitter attaches an Article only to the post that publishes it; a post sharing someone else's stays a post.
	if (article) return { ...scrapeTwitterLongform(tweet, article), ...resource } satisfies PlatformResource;

	const author = requiredTweetAuthor(tweet);
	const attachments = tweetAttachments(tweet);
	const content = expandTweetUrls(tweet.text.trim(), tweet);
	// A photo or GIF posted without a caption is the post its media makes.
	if (!content && !attachments.length) throw new NonRetryableError(`Tweet ${tweet.id} has no text or media`);

	console.info({ tag: 'TWITTER', msg: 'Tweet fetched', userName: author.userName });

	// A post is its author and text; it has no title or summary.
	return {
		kind: 'post' as const,
		title: null,
		// A tweet's text is plain text: `*` and `#` in it are what its author typed, not Markdown.
		tree: resourceBody(plainTextTree(content)),
		publishedDate: tweet.createdAt,
		creators: [twitterCreator(author)],
		kindMetadata: { attachments },
		previewImageUrl: null,
		...resource,
		subjectUrl: ResourceUrlSchema.safeParse(subjectUrl).data ?? null,
	} satisfies PlatformResource;
}

/** A post read from FxTwitter, which is free and needs no key. */
async function scrapeTweet(tweetId: string) {
	const fx = await fetchFxTweet(tweetId);
	return resolveTweetContent(tweetFromFx(fx), fx.article ? articleFromFx(fx.article) : null);
}

export function stageTwitterAcquisition(step: WorkflowStep, tweetId: string) {
	return stepJson(step, 'acquire-twitter-v7', { retries: FETCH_STEP_RETRIES, timeout: '120 seconds' }, () => scrapeTweet(tweetId));
}

function twitterCreator(author: NonNullable<Tweet['author']>) {
	const handle = author.userName.replace(/^\s*@/, '').trim();
	const profileUrl = handle ? `https://x.com/${encodeURIComponent(handle)}` : undefined;
	return {
		role: 'author' as const,
		literal: author.name.trim(),
		...(handle ? { handle } : {}),
		...(author.profilePicture?.trim() ? { avatarUrl: author.profilePicture.trim() } : {}),
		...(profileUrl ? { profileUrl } : {}),
		...(author.isBlueVerified === undefined ? {} : { verified: author.isBlueVerified }),
		...(author.id ? { account: { platform: 'twitter' as const, id: author.id } } : {}),
	};
}
