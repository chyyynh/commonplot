import { z } from 'zod';
import type { MonitorAdapter } from '.';
import type { SourceResourceDraft } from '../contracts/processing-target';
import { crawlerUserAgent } from '../services/response';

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

/**
 * The listing answers "not found" with no posts about one time in five, for an account that is there and that the next
 * request finds. That answer must not read as an account with nothing new, so a page is asked for this many times.
 */
const PAGE_ATTEMPTS = 4;
const ATTEMPT_DELAY_MS = 1_500;
const REQUEST_TIMEOUT_MS = 20_000;
/** Pages of about twenty posts; an account that posts more than this between two checks loses its oldest. */
const MAX_PAGES = 3;
/**
 * Each check looks this far back past the last one: the listing can trail the account by a while, and a post made
 * just before a check would be older than the next one's start. Admission drops the posts seen twice.
 */
const OVERLAP_SECONDS = 30 * 60;

/** One page of the account's posts, newest first; null when it has none newer than `since`. */
async function listPage(handle: string, since: number, cursor: string | null) {
	const url = new URL(`https://api.fxtwitter.com/2/profile/${encodeURIComponent(handle)}/statuses`);
	// Without a cursor, `since` only makes an unchanged account answer 204: the posts are not filtered by it.
	if (cursor) url.searchParams.set('cursor', cursor);
	else url.searchParams.set('since', String(since));
	let failure = '';
	for (let attempt = 1; attempt <= PAGE_ATTEMPTS; attempt++) {
		if (attempt > 1) await scheduler.wait(ATTEMPT_DELAY_MS);
		try {
			// FxTwitter rejects requests without an identifying User-Agent (HTTP 401).
			const response = await fetch(url, { headers: { 'user-agent': crawlerUserAgent() }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
			if (response.status === 204) return null;
			if (response.ok) return ListingSchema.parse(await response.json());
			failure = `HTTP ${response.status}`;
		} catch (error) {
			failure = String(error);
		}
	}
	throw new Error(`FxTwitter listing of @${handle} failed ${PAGE_ATTEMPTS} times: ${failure}`);
}

/** The account's own posts since `since`, as drafts, and what the listing held besides. */
async function ownPosts(handle: string, since: number) {
	const drafts: SourceResourceDraft[] = [];
	const counts = { listed: 0, reposts: 0, replies: 0, skipped: 0, pages: 0 };
	let cursor: string | null = null;
	while (counts.pages < MAX_PAGES) {
		const page = await listPage(handle, since, cursor);
		if (!page) break;
		counts.pages++;
		// Reposts keep their original's time, so only the account's own posts say how far back the page reaches.
		let reachedSince = false;
		for (const item of page.results) {
			counts.listed++;
			const post = ListedPostSchema.safeParse(item).data;
			if (!post) counts.skipped++;
			else if (post.reposted_by) counts.reposts++;
			else if (post.author.screen_name.trim().toLowerCase() !== handle) counts.skipped++;
			else if (post.created_timestamp <= since) reachedSince = true;
			else if (post.replying_to) counts.replies++;
			else
				drafts.push({
					url: `https://x.com/i/status/${post.id}`,
					sourceHints: { publishedDate: new Date(post.created_timestamp * 1000).toISOString() },
				});
		}
		cursor = page.cursor?.bottom?.trim() || null;
		if (reachedSince || !cursor || !page.results.length) break;
	}
	return { drafts, counts };
}

/** An X account, located by its lowercase handle. Each check lists what it posted since the last one. */
const TwitterStateSchema = z.object({ windowEnd: z.iso.datetime({ offset: true }).optional() });

export const twitterMonitor: MonitorAdapter<z.infer<typeof TwitterStateSchema>> = {
	stateSchema: TwitterStateSchema,
	// A volunteer's service answers these, so even the busiest account is checked a few times a day.
	interval: { min: 6 * 60 * 60, max: 24 * 60 * 60 },
	concurrency: 3,
	async poll(_env, monitor) {
		// An account whose profile has no handle cannot be listed.
		if (!monitor.locator) throw new Error('The X account has no handle');
		const windowEnd = new Date();
		const since = monitor.state.windowEnd
			? Math.floor(new Date(monitor.state.windowEnd).getTime() / 1000) - OVERLAP_SECONDS
			: Math.floor(new Date(monitor.createdAt).getTime() / 1000);
		const { drafts, counts } = await ownPosts(monitor.locator, since);
		return {
			drafts,
			skipped: counts.skipped,
			state: { windowEnd: windowEnd.toISOString() },
			details: { since_time: since, pages: counts.pages, listed: counts.listed, reposts: counts.reposts, replies: counts.replies },
		};
	},
};
