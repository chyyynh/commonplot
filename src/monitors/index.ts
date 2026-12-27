import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import pLimit from 'p-limit';
import { z } from 'zod';
import { enqueueMonitorEntries, type MonitorEntry } from '../ingest/requests';
import { errorMessage } from '../lib/response';
import { readFeed } from './feed';
import { readAccount } from './twitter';

type DueMonitor = Readonly<{
	id: string;
	/** Null for an X account, which is read by its current handle. */
	feedUrl: string | null;
	handle: string | null;
	name: string;
	state: unknown;
	createdAt: string;
}>;

/** What a monitor keeps between checks: a feed's validators, or how far an X account has been read. */
const MonitorStateSchema = z.object({
	etag: z.string().optional(),
	lastModified: z.string().optional(),
	windowEnd: z.iso.datetime({ offset: true }).optional(),
});
export type MonitorState = z.infer<typeof MonitorStateSchema>;
/** What reading a source found, the state for the next check, and the site a feed says it is of. */
export type MonitorReading = Readonly<{ entries: MonitorEntry[]; state: MonitorState; siteUrl?: string }>;

/** How far apart a monitor's checks may be, in seconds. */
type MonitorInterval = Readonly<{ min: number; max: number }>;

/** How often a feed is checked, and how many at once. */
const FEEDS = { interval: { min: 5 * 60, max: 2 * 60 * 60 }, concurrency: 5 };
/** A volunteer's service lists X accounts, so even the busiest is checked a few times a day. */
const X_ACCOUNTS = { interval: { min: 6 * 60 * 60, max: 24 * 60 * 60 }, concurrency: 3 };

/** A claimed monitor is not claimed again this long, so a check that died with its Worker runs again after it. */
const MONITOR_LEASE = sql`interval '10 minutes'`;
/**
 * A failed check runs again after 15 minutes, doubled per failure in a row up to a day: most outages are over long before
 * the next regular check. Seven doublings pass a day already; more would overflow in time.
 */
const RETRY_AFTER_SQL = sql`LEAST(interval '15 minutes' * power(2, LEAST(failures, 7)), interval '1 day')`;

/**
 * A quarter of the time between the entries the monitor listed in the last week and Core kept, within its reader's bounds:
 * a monitor is checked about four times per kept entry, and one whose entries were all rejected waits the longest.
 */
function cadenceSql({ min, max }: MonitorInterval) {
	return sql`LEAST(GREATEST(
		604800.0 / 4 / GREATEST((
			SELECT count(*) FROM resource_requests listed
			WHERE listed.monitor_id = monitors.id AND listed.status <> 'rejected'
			  AND listed.created_at > NOW() - interval '7 days'
		), 1),
		${min}::float8), ${max}::float8)`;
}

/** More than the cron ever finds due, so a backlog clears within a run or two. */
const CLAIM_LIMIT = 200;
/** A new monitor's backlog: what its source published longer than this before it was added is not brought in. */
const BACKLOG_MS = 7 * 24 * 60 * 60 * 1000;

/** Checks every monitor that is due, feeds and X accounts each at their own concurrency. */
export async function runMonitors(db: NodePgDatabase): Promise<void> {
	const { rows: due } = await db.execute<DueMonitor>(sql`
		UPDATE monitors monitor SET next_check_at = NOW() + ${MONITOR_LEASE}
		FROM (
			SELECT id FROM monitors
			WHERE status = 'active' AND next_check_at <= NOW()
			ORDER BY next_check_at
			LIMIT ${CLAIM_LIMIT}
			FOR UPDATE SKIP LOCKED
		) due
		WHERE monitor.id = due.id
		RETURNING monitor.id::text, monitor.name, monitor.created_at AS "createdAt", monitor.feed_url AS "feedUrl",
		          -- Read in full, not answered 304, until it has said which site it is of.
		          CASE WHEN monitor.feed_url IS NOT NULL AND monitor.site_url IS NULL THEN '{}'::jsonb ELSE monitor.state END AS state,
		          (SELECT lower(account.profile ->> 'handle') FROM entity_identities account
		           WHERE account.source = 'twitter' AND account.external_id = monitor.x_user_id) AS handle
	`);
	const feeds = pLimit(FEEDS.concurrency);
	const accounts = pLimit(X_ACCOUNTS.concurrency);
	const results = await Promise.allSettled(due.map((monitor) => (monitor.feedUrl ? feeds : accounts)(() => checkMonitor(db, monitor))));
	for (const [index, result] of results.entries()) {
		if (result.status === 'fulfilled') continue;
		const { id, name } = due[index]!;
		console.error({ tag: 'MONITOR', msg: 'Monitor check was not recorded', id, name, error: errorMessage(result.reason) });
	}
}

/**
 * Reads a source, admits what it lists and schedules the next check. One that failed, or whose entries were not admitted,
 * keeps its state and is checked again sooner; its row says why.
 */
async function checkMonitor(db: NodePgDatabase, { id, feedUrl, handle, name, state, createdAt }: DueMonitor) {
	try {
		const kept = MonitorStateSchema.parse(state);
		const reading = await (feedUrl ? readFeed(feedUrl, kept) : readAccount(handle, kept));
		const oldest = Date.parse(createdAt) - BACKLOG_MS;
		await enqueueMonitorEntries(
			db,
			id,
			reading.entries.filter(({ published }) => !published || Date.parse(published) >= oldest),
		);
		await db.execute(sql`
			UPDATE monitors SET state = ${JSON.stringify(reading.state)}::jsonb, failures = 0, last_error = NULL,
			       site_url = COALESCE(site_url, ${reading.siteUrl ?? null}), checked_at = NOW(), updated_at = NOW(),
			       next_check_at = NOW() + make_interval(secs => ${cadenceSql((feedUrl ? FEEDS : X_ACCOUNTS).interval)})
			WHERE id = ${id}::uuid
		`);
	} catch (cause) {
		const error = errorMessage(cause);
		const { rows } = await db.execute<{ failures: number; nextCheckAt: string }>(sql`
			UPDATE monitors SET failures = failures + 1, last_error = LEFT(${error}, 500),
			       checked_at = NOW(), updated_at = NOW(), next_check_at = NOW() + ${RETRY_AFTER_SQL}
			WHERE id = ${id}::uuid
			RETURNING failures, next_check_at AS "nextCheckAt"
		`);
		console.error({
			tag: 'MONITOR',
			msg: 'Monitor check failed',
			id,
			name,
			failures: rows[0]?.failures,
			next_check_at: rows[0]?.nextCheckAt,
			error,
		});
	}
}
