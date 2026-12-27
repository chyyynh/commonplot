import { parseFeed } from 'feedsmith';
import type { MonitorEntry, MonitorReading, MonitorState } from '.';
import { isTrackingParameter, resolveResourceUrl, ResourceUrlSchema } from '../contracts/resource-url';
import { BROWSER_USER_AGENT, fetchOk, readBoundedResponseText } from '../lib/response';

const MAX_FEED_BYTES = 8 * 1024 * 1024;
const MAX_FEED_ITEMS = 30;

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

/**
 * The site a feed says it is of, without a query, which may hold a reader's key; its own origin when it names none or
 * itself.
 */
function feedSite({ format, feed }: ParsedFeed, feedUrl: string): string {
	const own = new URL(feedUrl);
	const named =
		format === 'atom'
			? feed.links?.find(({ rel }) => !rel || rel.toLowerCase() === 'alternate')?.href
			: format === 'json'
				? feed.home_page_url
				: feed.link;
	const site = named ? URL.parse(named.trim(), feedUrl) : null;
	if (!site || !['http:', 'https:'].includes(site.protocol) || (site.host === own.host && site.pathname === own.pathname))
		return own.origin;
	return site.origin + site.pathname;
}

/** A feed entry as a monitor's: null without an address, and for a YouTube Short. */
function monitorEntry(entry: FeedEntry): MonitorEntry | null {
	const id = resolveResourceUrl(entry.id);
	const url = id?.resourcePlatform ? id : resolveResourceUrl(entry.link);
	if (!url || (url.resourcePlatform === 'youtube' && new URL(url.url).pathname.startsWith('/shorts/'))) return null;
	return {
		published: entry.published,
		// The feed's date is a hint only for a generic web page, whose HTML may omit one.
		draft: { url: url.url, ...(!url.resourcePlatform && entry.published ? { sourceHints: { publishedDate: entry.published } } : {}) },
	};
}

/** A feed's latest entries, and the validators that let it answer 304 next time; none when it did. */
export async function readFeed(url: string, state: MonitorState): Promise<MonitorReading> {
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
	if (!response) return { entries: [], state };
	const content = await readBoundedResponseText(response, MAX_FEED_BYTES, 'Feed');
	const parsed: ParsedFeed = parseFeed(content);
	return {
		entries: feedEntries(parsed, response.url).flatMap((entry) => monitorEntry(entry) ?? []),
		siteUrl: feedSite(parsed, response.url),
		state: { etag: response.headers.get('etag') ?? undefined, lastModified: response.headers.get('last-modified') ?? undefined },
	};
}
