import { parseFeed } from 'feedsmith';
import { z } from 'zod';
import type { MonitorAdapter } from '.';
import type { SourceResourceDraft } from '../contracts/processing-target';
import { isTrackingParameter, resolveResourceUrl, ResourceUrlSchema } from '../contracts/resource-url';
import { BROWSER_USER_AGENT, fetchOk, readBoundedResponseText } from '../lib/response';

const MAX_FEED_BYTES = 8 * 1024 * 1024;
const MAX_FEED_ITEMS = 30;

/** What a feed last answered with, sent back so an unchanged feed answers 304. */
const FeedStateSchema = z.object({ etag: z.string().optional(), lastModified: z.string().optional() });
type FeedState = z.infer<typeof FeedStateSchema>;
/** One entry of any feed format, in the fields a monitor reads of it. */
type FeedEntry = Readonly<{ id?: string; link?: string; published?: string }>;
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
					published: entryDate(entry.published ?? entry.updated),
				};
			});
		case 'json':
			return latest(feed.items).map((item) => ({
				id: item.id,
				link: entryLink(item.url ?? item.id, feedUrl),
				published: entryDate(item.date_published),
			}));
		case 'rdf':
			return latest(feed.items).map((item) => ({
				link: entryLink(item.link, feedUrl),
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
			'User-Agent': BROWSER_USER_AGENT,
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

/** An entry's draft, carrying its feed date only for generic web pages whose HTML may omit one. */
function feedEntryDraft(entry: FeedEntry): SourceResourceDraft | null {
	const id = resolveResourceUrl(entry.id);
	const url = id?.resourcePlatform ? id : resolveResourceUrl(entry.link);
	if (!url) return null;
	return {
		url: url.url,
		...(!url.resourcePlatform && entry.published ? { sourceHints: { publishedDate: entry.published } } : {}),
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
