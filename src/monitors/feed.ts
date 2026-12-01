import { parseFeed } from 'feedsmith';
import { fromHtml } from 'hast-util-from-html';
import { toText } from 'hast-util-to-text';
import { z } from 'zod';
import type { MonitorAdapter } from '.';
import { cleanText } from '../contracts/markdown';
import type { SourceResourceDraft } from '../contracts/processing-target';
import { isTrackingParameter, resolveResourceUrl, ResourceUrlSchema } from '../contracts/resource-url';
import { fetchOk, readBoundedResponseText } from '../services/response';

const MAX_FEED_BYTES = 8 * 1024 * 1024;
const MAX_FEED_ITEMS = 30;
const FEED_SUMMARY_MAX_CHARS = 500;
const RSS_FETCH_USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36';

/** What a feed last answered with, sent back so an unchanged feed answers 304. */
const FeedStateSchema = z.object({ etag: z.string().optional(), lastModified: z.string().optional() });
type FeedState = z.infer<typeof FeedStateSchema>;
/** One entry of any feed format, in the four things a monitor reads of it; what it says of itself is still HTML. */
type FeedEntry = Readonly<{ id?: string; link?: string; html?: string; published?: string }>;
type ParsedFeed = ReturnType<typeof parseFeed>;

/**
 * An entry's page as its feed links it, absolute against the feed's own address, without the tracking a feed adds to
 * its links or a fragment.
 */
function entryLink(link: string | undefined, feedUrl: string): string | undefined {
	const url = link ? URL.parse(link.trim(), feedUrl) : null;
	if (!url || !['http:', 'https:'].includes(url.protocol)) return undefined;
	// Listed first: a delete must not move the listing under way.
	for (const name of Array.from(url.searchParams.keys())) if (isTrackingParameter(name)) url.searchParams.delete(name);
	url.hash = '';
	return url.toString();
}

/** A feed's date in the one form a draft takes; a feed's own formats are many, and some are not dates. */
function entryDate(value: unknown): string | undefined {
	const date = typeof value === 'string' && value ? new Date(value) : null;
	return date && !Number.isNaN(date.getTime()) ? date.toISOString() : undefined;
}

/** The first of these an entry has: a feed says what an entry holds under several names. */
const firstHtml = (...candidates: (string | undefined)[]) => candidates.find((value) => value?.trim());

/** An entry's own words as a summary's text, by innerText-style extraction, which separates blocks and skips scripts. */
function entryDescription(html: string): string {
	const text = cleanText(toText(fromHtml(html, { fragment: true })));
	if (text.length <= FEED_SUMMARY_MAX_CHARS) return text;
	const cut = text.slice(0, FEED_SUMMARY_MAX_CHARS);
	const wordEnd = cut.lastIndexOf(' ');
	return `${(wordEnd > FEED_SUMMARY_MAX_CHARS * 0.8 ? cut.slice(0, wordEnd) : cut).trimEnd()}…`;
}

/**
 * A feed's entries, whatever its format. Feedsmith keeps each format's own shape, so each names its own fields here:
 * an RSS item's link is its `guid` when that says it is one, an Atom entry's is its alternate link, and so on.
 */
function feedEntries({ format, feed }: ParsedFeed, feedUrl: string): FeedEntry[] {
	// Its latest only, taken before anything is made of them.
	const latest = <Item>(items: Item[] | undefined) => (items ?? []).slice(0, MAX_FEED_ITEMS);
	switch (format) {
		case 'rss':
			return latest(feed.items).map((item) => ({
				id: item.guid?.value,
				link: entryLink((item.guid?.isPermaLink && item.guid.value) || item.link || item.guid?.value, feedUrl),
				html: firstHtml(item.description, item.content?.encoded),
				published: entryDate(item.pubDate),
			}));
		case 'atom':
			return latest(feed.entries).map((entry) => {
				// RFC 4287: a link without rel, or with rel="alternate", is the entry's own page.
				const links = entry.links ?? [];
				const own = links.find(({ rel }) => !rel || rel.toLowerCase() === 'alternate') ?? links[0];
				return {
					id: entry.id,
					link: entryLink(own?.href ?? entry.id, feedUrl),
					html: firstHtml(entry.summary?.value, entry.content?.value),
					published: entryDate(entry.published ?? entry.updated),
				};
			});
		case 'json':
			return latest(feed.items).map((item) => ({
				id: item.id,
				link: entryLink(item.url ?? item.id, feedUrl),
				html: firstHtml(item.summary, item.content_text, item.content_html),
				published: entryDate(item.date_published),
			}));
		case 'rdf':
			return latest(feed.items).map((item) => ({
				link: entryLink(item.link, feedUrl),
				html: firstHtml(item.description, item.content?.encoded),
				published: entryDate(item.dc?.dates?.[0]),
			}));
	}
}

/** The feed's latest entries and new validators; null when it answered 304. */
async function readFeed(url: string, state: FeedState): Promise<{ entries: FeedEntry[]; state: FeedState } | null> {
	const requestedUrl = ResourceUrlSchema.safeParse(url).data;
	if (!requestedUrl) throw new Error('The feed address is not an http(s) URL');
	const response = await fetchOk(requestedUrl, {
		label: 'Feed fetch',
		timeoutMs: 15_000,
		missing: [304],
		headers: {
			'User-Agent': RSS_FETCH_USER_AGENT,
			Accept: 'application/rss+xml, application/atom+xml, application/feed+json, application/json, application/xml, text/xml, */*',
			...(state.etag ? { 'If-None-Match': state.etag } : {}),
			...(state.lastModified ? { 'If-Modified-Since': state.lastModified } : {}),
		},
	});
	if (!response) return null;
	const content = await readBoundedResponseText(response, MAX_FEED_BYTES, 'Feed');
	return {
		entries: feedEntries(parseFeed(content), response.url),
		state: { etag: response.headers.get('etag') ?? undefined, lastModified: response.headers.get('last-modified') ?? undefined },
	};
}

/**
 * An entry's draft, by the platform identity in its id when it has one. A feed's description only fills in for a
 * generic page, so only such a page's is read: a platform's own data says more of a video or a paper.
 */
function feedEntryDraft(entry: FeedEntry): SourceResourceDraft | null {
	const id = resolveResourceUrl(entry.id);
	const url = id?.resourcePlatform ? id : resolveResourceUrl(entry.link);
	if (!url) return null;
	return {
		url: url.url,
		sourceHints: {
			summary: (!url.resourcePlatform && entry.html && entryDescription(entry.html)) || undefined,
			publishedDate: entry.published || undefined,
		},
	};
}

/** A monitor that reads one feed per check, keeping the entries `keep` accepts. */
function feedReader(
	concurrency: number,
	feedUrl: (locator: string) => string,
	keep: (entry: FeedEntry) => boolean = () => true,
): MonitorAdapter<FeedState> {
	return {
		stateSchema: FeedStateSchema,
		interval: { min: 5 * 60, max: 2 * 60 * 60 },
		concurrency,
		async poll(_env, monitor) {
			const feed = await readFeed(feedUrl(monitor.locator), monitor.state);
			if (!feed) return { drafts: [], skipped: 0, state: monitor.state, details: { not_modified: true } };
			const drafts = feed.entries.flatMap((entry) => (keep(entry) ? (feedEntryDraft(entry) ?? []) : []));
			return { drafts, skipped: feed.entries.length - drafts.length, state: feed.state, details: { entries: feed.entries.length } };
		},
	};
}

/** An RSS, Atom or JSON feed, located by its URL. */
export const feedMonitor = feedReader(4, (url) => url);

/** A YouTube channel, located by its channel id and read through the channel's Atom feed, without its Shorts. */
export const youtubeMonitor = feedReader(
	2,
	(channelId) => `https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`,
	(entry) => {
		// Check the entry's link before canonical identity erases the Shorts path.
		const link = resolveResourceUrl(entry.link);
		return !link || !new URL(link.url).pathname.startsWith('/shorts/');
	},
);
