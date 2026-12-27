import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import pLimit from 'p-limit';
import { z } from 'zod';
import type { MonitorKind } from '../contracts/monitors';
import { enqueueMonitorDrafts, type SourceResourceDraft } from '../ingest/requests';
import { errorMessage } from '../lib/response';
import { readFeed } from './feed';
import { readAccount } from './twitter';

type DueMonitor = Readonly<{
	id: string;
	kind: MonitorKind;
	/** What is read: a feed's URL, a YouTube channel id, or an X account's current handle. */
	locator: string;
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
/** One entry a source lists, dated by the source when it says. */
export type MonitorEntry = Readonly<{ published?: string; draft: SourceResourceDraft }>;
/** What reading a source found, the state for the next check, and the site a feed says it is of. */
export type MonitorReading = Readonly<{ entries: MonitorEntry[]; state: MonitorState; siteUrl?: string }>;

/** How far apart a monitor's checks may be, in seconds. */
type MonitorInterval = Readonly<{ min: number; max: number }>;

const FEED_INTERVAL: MonitorInterval = { min: 5 * 60, max: 2 * 60 * 60 };
/** How each kind is read, how often, and how many at once. */
const MONITORS: Record<
	MonitorKind,
	Readonly<{ interval: MonitorInterval; concurrency: number; read(locator: string, state: MonitorState): Promise<MonitorReading> }>
> = {
	feed: { interval: FEED_INTERVAL, concurrency: 4, read: readFeed },
	youtube: {
		interval: FEED_INTERVAL,
		concurrency: 2,
		read: (channelId, state) => readFeed(`https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`, state),
	},
	// A volunteer's service answers these, so even the busiest account is checked a few times a day.
	twitter: { interval: { min: 6 * 60 * 60, max: 24 * 60 * 60 }, concurrency: 3, read: readAccount },
};

/** A claimed monitor is not claimed again this long, so a check that died with its Worker runs again after it. */
const MONITOR_LEASE = sql`interval '10 minutes'`;
/** A failed check runs again this long after, doubling per failure in a row: most outages are over long before the next regular check. */
const RETRY_SECONDS = 15 * 60;
const MAX_BACKOFF_SECONDS = 24 * 60 * 60;
/** Enough doublings to pass the longest wait; more would overflow in time. */
const MAX_DOUBLINGS = 10;

/**
 * A quarter of the time between the entries the monitor listed in the last week and Core kept, within the kind's bounds:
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

/**
 * Records a check and schedules the next one. A success stores the new state and clears the failures; a
 * failure keeps the old state and waits `RETRY_SECONDS` doubled per failure in a row, up to a day, so a source that
 * recovers is read again within a day.
 */
async function recordMonitorCheck(
	db: NodePgDatabase,
	monitorId: string,
	interval: MonitorInterval,
	result: Pick<MonitorReading, 'state' | 'siteUrl'> | Readonly<{ error: string }>,
) {
	const { rows } = await db.execute<{ failures: number; nextCheckAt: string }>(
		'state' in result
			? sql`
				UPDATE monitors SET state = ${JSON.stringify(result.state)}::jsonb, failures = 0, last_error = NULL,
				       site_url = COALESCE(site_url, ${result.siteUrl ?? null}),
				       checked_at = NOW(), updated_at = NOW(), next_check_at = NOW() + make_interval(secs => ${cadenceSql(interval)})
				WHERE id = ${monitorId}::uuid
				RETURNING failures, next_check_at AS "nextCheckAt"
			`
			: sql`
				UPDATE monitors SET failures = failures + 1, last_error = LEFT(${result.error}, 500),
				       checked_at = NOW(), updated_at = NOW(),
				       next_check_at = NOW() + make_interval(secs => LEAST(${RETRY_SECONDS}::float8 * power(2, LEAST(failures, ${MAX_DOUBLINGS})), ${MAX_BACKOFF_SECONDS}::float8))
				WHERE id = ${monitorId}::uuid
				RETURNING failures, next_check_at AS "nextCheckAt"
			`,
	);
	return rows[0];
}

/** More than the cron ever finds due, so a backlog clears within a run or two. */
const CLAIM_LIMIT = 200;
/** A new monitor's backlog: what its source published longer than this before it was added is not brought in. */
const BACKLOG_MS = 7 * 24 * 60 * 60 * 1000;

/** Checks every monitor that is due, each kind at its own concurrency. */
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
		RETURNING monitor.id::text, monitor.kind,
		          CASE monitor.kind
		            WHEN 'feed' THEN monitor.locator
		            WHEN 'youtube' THEN monitor.account_value
		            ELSE (SELECT lower(account.profile ->> 'handle') FROM entity_identities account
		                  WHERE account.source = monitor.account_scheme AND account.external_id = monitor.account_value)
		          END AS locator,
		          monitor.name, monitor.created_at AS "createdAt",
		          -- Read in full, not answered 304, until it has said which site it is of.
		          CASE WHEN monitor.kind = 'feed' AND monitor.site_url IS NULL THEN '{}'::jsonb ELSE monitor.state END AS state
	`);
	const limits = new Map(Object.entries(MONITORS).map(([kind, { concurrency }]) => [kind, pLimit(concurrency)]));
	const results = await Promise.allSettled(due.map((monitor) => limits.get(monitor.kind)!(() => checkMonitor(db, monitor))));
	for (const [index, result] of results.entries()) {
		if (result.status === 'fulfilled') continue;
		const { kind, name } = due[index]!;
		console.error({ tag: 'MONITOR', msg: 'Monitor check was not recorded', kind, name, error: errorMessage(result.reason) });
	}
}

/** Admits what one check found; a failed one is logged, and the monitor's row keeps why. */
async function checkMonitor(db: NodePgDatabase, { id, kind, locator, name, state, createdAt }: DueMonitor) {
	const { interval, read } = MONITORS[kind];
	let reading: MonitorReading;
	// A check whose entries were not admitted failed too: its state stays as it was, and it backs off.
	try {
		reading = await read(locator, MonitorStateSchema.parse(state));
		const oldest = Date.parse(createdAt) - BACKLOG_MS;
		const recent = reading.entries.filter(({ published }) => !published || Date.parse(published) >= oldest);
		await enqueueMonitorDrafts(
			db,
			id,
			recent.map(({ draft }) => draft),
		);
	} catch (error) {
		const message = errorMessage(error);
		const checked = await recordMonitorCheck(db, id, interval, { error: message });
		console.error({
			tag: 'MONITOR',
			msg: 'Monitor check failed',
			kind,
			name,
			failures: checked?.failures,
			next_check_at: checked?.nextCheckAt,
			error: message,
		});
		return;
	}
	await recordMonitorCheck(db, id, interval, reading);
}
