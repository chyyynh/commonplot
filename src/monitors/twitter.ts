import { z } from 'zod';
import type { MonitorReading, MonitorState } from '.';
import type { MonitorEntry } from '../ingest/requests';
import { crawlerUserAgent, fetchJson } from '../lib/response';

/**
 * An X account's own posts, read from FxTwitter's listing of the account: free, and in the shape the adapter already
 * reads a single post in. A post the account only reposted is someone else's, and a reply is part of a thread its
 * first post already carries, so neither is listed.
 */

const ListedPostSchema = z.object({
	id: z.string().trim().regex(/^\d+$/),
	/** When it was posted, in Unix seconds. A repost carries the original's, not when it was reposted. */
	created_timestamp: z.number(),
	author: z.object({ screen_name: z.string() }),
	reposted_by: z.unknown().optional(),
	replying_to: z.unknown().optional(),
});
const ListingSchema = z.object({
	results: z.array(z.unknown()),
	cursor: z.object({ bottom: z.string().nullish() }).nullish(),
});

/** The listing often answers 404 or 500 for an account that is there, so a page is asked for twice. */
const RETRY_DELAY_MS = 1_500;
const REQUEST_TIMEOUT_MS = 20_000;
/** Pages of about twenty posts; an account that posts more than this between two checks loses its oldest. */
const MAX_PAGES = 3;
/**
 * Each check looks this far back past the last one: the listing can trail the account by a while, and a post made
 * just before a check would be older than the next one's start. Admission drops the posts seen twice.
 */
const OVERLAP_SECONDS = 30 * 60;

/**
 * One page of the account's posts, newest first; null when it has none newer than `since`. A page that fails twice
 * fails the check, which must not read as an account with nothing new.
 */
function listPage(handle: string, since: number | null, cursor: string | null) {
	const url = new URL(`https://api.fxtwitter.com/2/profile/${encodeURIComponent(handle)}/statuses`);
	// Without a cursor, `since` only makes an unchanged account answer 204: the posts are not filtered by it.
	if (cursor) url.searchParams.set('cursor', cursor);
	else if (since !== null) url.searchParams.set('since', String(since));
	const read = () =>
		fetchJson(url, ListingSchema, {
			label: `FxTwitter listing @${handle}`,
			timeoutMs: REQUEST_TIMEOUT_MS,
			missing: [204],
			// FxTwitter rejects requests without an identifying User-Agent (HTTP 401).
			headers: { 'user-agent': crawlerUserAgent() },
		});
	return read().catch(async () => {
		await scheduler.wait(RETRY_DELAY_MS);
		return read();
	});
}

/**
 * What an X account, by its lowercase handle, posted since the last check, not its reposts, replies, or what others
 * posted; the first check reads its latest page.
 */
export async function readAccount(handle: string | null, { windowEnd }: MonitorState): Promise<MonitorReading> {
	// An account whose profile has no handle cannot be listed.
	if (!handle) throw new Error('The X account has no handle');
	const state = { windowEnd: new Date().toISOString() };
	const since = windowEnd ? Math.floor(Date.parse(windowEnd) / 1000) - OVERLAP_SECONDS : null;
	const entries: MonitorEntry[] = [];
	let cursor: string | null = null;
	for (let pages = 0; pages < MAX_PAGES; pages++) {
		const page = await listPage(handle, since, cursor);
		if (!page) break;
		// Reposts keep their original's time, so only the account's own posts say how far back the page reaches.
		let reachedSince = since === null;
		for (const item of page.results) {
			const post = ListedPostSchema.safeParse(item).data;
			if (!post || post.reposted_by || post.author.screen_name.trim().toLowerCase() !== handle) continue;
			if (since !== null && post.created_timestamp <= since) reachedSince = true;
			else if (!post.replying_to)
				entries.push({
					published: new Date(post.created_timestamp * 1000).toISOString(),
					url: `https://x.com/i/status/${post.id}`,
				});
		}
		cursor = page.cursor?.bottom?.trim() || null;
		if (reachedSince || !cursor || !page.results.length) break;
	}
	return { entries, state };
}
