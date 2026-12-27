import { parseFeed } from 'feedsmith';
import type { MonitorReading, MonitorState } from '.';
import { isTrackingParameter, resolveResourceUrl, ResourceUrlSchema } from '../contracts/resource-url';
import type { MonitorEntry } from '../ingest/requests';
import { BROWSER_USER_AGENT, fetchOk, readBoundedResponseText } from '../lib/response';

const MAX_FEED_BYTES = 8 * 1024 * 1024;
const MAX_FEED_ITEMS = 30;

type ParsedFeed = ReturnType<typeof parseFeed>;

/** What Core acquires a link by at most (`requests.ts`). */
const MAX_URL_LENGTH = 2_048;

/**
 * The page an entry links to, absolute against the feed's own address, without the tracking a feed adds to its links or
 * a fragment; none for a link Core cannot read, and for a YouTube Short.
 */
function entryUrl(link: string | undefined, feedUrl: string): string | undefined {
	const parsed = link ? URL.parse(link.trim(), feedUrl) : null;
	if (!parsed) return undefined;
	// Listed first: a delete must not move the listing under way.
	for (const name of Array.from(parsed.searchParams.keys())) if (isTrackingParameter(name)) parsed.searchParams.delete(name);
	parsed.hash = '';
	const resolved = resolveResourceUrl(parsed.toString());
	if (!resolved || resolved.url.length > MAX_URL_LENGTH) return undefined;
	if (resolved.resourcePlatform === 'youtube' && parsed.pathname.startsWith('/shorts/')) return undefined;
	return resolved.url;
}

/** A feed's date in the one form a draft takes; a feed's own formats are many, and some are not dates. */
function entryDate(value: unknown): string | undefined {
	const date = typeof value === 'string' && value ? new Date(value) : null;
	return date && !Number.isNaN(date.getTime()) ? date.toISOString() : undefined;
}

/**
 * A feed's latest entries, whatever its format. Feedsmith keeps each format's own shape, so each names its own fields
 * here: an RSS item's link is its `guid` when that says it is one, an Atom entry's is its alternate link, and so on.
 */
function feedEntries({ format, feed }: ParsedFeed, feedUrl: string): MonitorEntry[] {
	// Its latest only, taken before anything is made of them.
	const latest = <Item>(items: Item[] | undefined, read: (item: Item) => { link: string | undefined; date: unknown }) =>
		(items ?? []).slice(0, MAX_FEED_ITEMS).flatMap((item) => {
			const { link, date } = read(item);
			const url = entryUrl(link, feedUrl);
			return url ? [{ url, published: entryDate(date) }] : [];
		});
	switch (format) {
		case 'rss':
			return latest(feed.items, ({ guid, link, pubDate }) => ({
				link: (guid?.isPermaLink && guid.value) || link || guid?.value,
				date: pubDate,
			}));
		case 'atom':
			return latest(feed.entries, ({ id, links = [], published, updated }) => {
				// RFC 4287: a link without rel, or with rel="alternate", is the entry's own page.
				const own = links.find(({ rel }) => !rel || rel.toLowerCase() === 'alternate') ?? links[0];
				return { link: own?.href ?? id, date: published ?? updated };
			});
		case 'json':
			return latest(feed.items, (item) => ({ link: item.url ?? item.id, date: item.date_published }));
		case 'rdf':
			return latest(feed.items, ({ link, dc }) => ({ link, date: dc?.dates?.[0] }));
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
		entries: feedEntries(parsed, response.url),
		siteUrl: feedSite(parsed, response.url),
		state: { etag: response.headers.get('etag') ?? undefined, lastModified: response.headers.get('last-modified') ?? undefined },
	};
}
