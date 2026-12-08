import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import pLimit from 'p-limit';
import type { z } from 'zod';
import type { MonitorKind } from '../contracts/monitors';
import type { SourceResourceDraft } from '../contracts/processing-target';
import { enqueueMonitorDrafts } from '../ingest/requests';
import { errorMessage } from '../lib/response';
import { feedMonitor, youtubeMonitor } from './feed';
import { twitterMonitor } from './twitter';

type DueMonitor = Readonly<{
	id: string;
	kind: MonitorKind;
	/** What its adapter reads: a feed's URL, a YouTube channel id, or an X account's current handle. */
	locator: string;
	name: string;
	state: Record<string, unknown>;
	createdAt: string;
}>;

/** How far apart a monitor's checks may be, in seconds. */
type MonitorInterval = Readonly<{ min: number; max: number }>;

/** A claimed monitor is not claimed again this long, so a check that died with its Worker runs again after it. */
const MONITOR_LEASE = sql`interval '10 minutes'`;
const MAX_BACKOFF_SECONDS = 24 * 60 * 60;

/** Active monitors whose check is due, oldest due first, leased so overlapping crons check each once. */
async function claimDueMonitors(db: NodePgDatabase, limit: number) {
	const { rows } = await db.execute<DueMonitor>(sql`
		UPDATE monitors monitor SET next_check_at = NOW() + ${MONITOR_LEASE}
		FROM (
			SELECT id FROM monitors
			WHERE status = 'active' AND next_check_at <= NOW()
			ORDER BY next_check_at
			LIMIT ${limit}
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
		          monitor.name, monitor.state, monitor.created_at AS "createdAt"
	`);
	return rows;
}

/**
 * A quarter of the time between the entries the monitor listed in the last week and Core kept, within the kind's bounds:
 * a monitor is checked about four times per kept entry, and one whose entries were all rejected waits the longest.
 */
function cadenceSql({ min, max }: MonitorInterval) {
	return sql`LEAST(GREATEST(
		604800.0 / 4 / GREATEST((
			SELECT count(*) FROM resource_requests listed
			WHERE listed.requester = 'monitor' AND listed.monitor_id = monitors.id AND listed.status <> 'rejected'
			  AND listed.created_at > NOW() - interval '7 days'
		), 1),
		${min}::float8), ${max}::float8)`;
}

/**
 * Records a check and schedules the next one. A success stores the adapter's new state and clears the failures; a
 * failure keeps the old state and waits the cadence doubled per failure in a row, up to a day, so a source that recovers
 * is read again within a day.
 */
async function recordMonitorCheck(
	db: NodePgDatabase,
	monitorId: string,
	interval: MonitorInterval,
	result: Readonly<{ state: Record<string, unknown> }> | Readonly<{ error: string }>,
) {
	const { rows } = await db.execute<{ failures: number; nextCheckAt: string }>(
		'state' in result
			? sql`
				UPDATE monitors SET state = ${JSON.stringify(result.state)}::jsonb, failures = 0, last_error = NULL,
				       checked_at = NOW(), updated_at = NOW(), next_check_at = NOW() + make_interval(secs => ${cadenceSql(interval)})
				WHERE id = ${monitorId}::uuid
				RETURNING failures, next_check_at AS "nextCheckAt"
			`
			: sql`
				UPDATE monitors SET failures = failures + 1, last_error = LEFT(${result.error}, 500),
				       checked_at = NOW(), updated_at = NOW(),
				       next_check_at = NOW() + make_interval(secs => LEAST(${cadenceSql(interval)} * power(2, failures), ${MAX_BACKOFF_SECONDS}::float8))
				WHERE id = ${monitorId}::uuid
				RETURNING failures, next_check_at AS "nextCheckAt"
			`,
	);
	return rows[0];
}

export type Monitor<State> = Omit<DueMonitor, 'state'> & Readonly<{ state: State }>;

/** What one check found: the entries to admit, how many it dropped, the state for the next check, and what to log. */
type MonitorPoll<State> = Readonly<{
	drafts: SourceResourceDraft[];
	skipped: number;
	state: State;
	details?: Record<string, unknown>;
}>;

/** How one kind of monitor is checked. Its state is whatever it needs between checks, validated on the way in. */
export type MonitorAdapter<State extends Record<string, unknown>> = Readonly<{
	stateSchema: z.ZodType<State>;
	interval: MonitorInterval;
	/** Checks of this kind that run at once. */
	concurrency: number;
	poll(env: CoreEnv, monitor: Monitor<State>): Promise<MonitorPoll<State>>;
}>;

/** An adapter with its state type erased, so the runner can hold every kind in one table. */
type MonitorRunner = Pick<MonitorAdapter<Record<string, unknown>>, 'interval' | 'concurrency'> &
	Readonly<{ check(env: CoreEnv, monitor: DueMonitor): Promise<MonitorPoll<Record<string, unknown>>> }>;

function runner<State extends Record<string, unknown>>(adapter: MonitorAdapter<State>): MonitorRunner {
	return {
		interval: adapter.interval,
		concurrency: adapter.concurrency,
		check: (env, monitor) => adapter.poll(env, { ...monitor, state: adapter.stateSchema.parse(monitor.state) }),
	};
}

const MONITORS: Record<MonitorKind, MonitorRunner> = {
	feed: runner(feedMonitor),
	youtube: runner(youtubeMonitor),
	twitter: runner(twitterMonitor),
};
/** More than the cron ever finds due, so a backlog clears within a run or two. */
const CLAIM_LIMIT = 200;
/** From this many failed checks in a row a monitor logs as failing, which the weekly ingest review lists. */
const FAILING_FAILURES = 4;

type Failure = Readonly<{ kind: MonitorKind; name: string; failures: number; nextCheckAt?: string; error: string }>;

/**
 * Checks every monitor that is due, each kind at its own concurrency, and logs one MONITOR line per check. Monitors of a
 * kind that failed with the same error, such as a provider that is down, share one line.
 */
export async function runMonitors(env: CoreEnv, db: NodePgDatabase): Promise<void> {
	const due = await claimDueMonitors(db, CLAIM_LIMIT);
	const limits = new Map(Object.entries(MONITORS).map(([kind, monitor]) => [kind, pLimit(monitor.concurrency)]));
	const results = await Promise.allSettled(due.map((monitor) => limits.get(monitor.kind)!(() => checkMonitor(env, db, monitor))));
	const failed = new Map<string, Failure[]>();
	for (const [index, result] of results.entries()) {
		const { kind, name } = due[index]!;
		if (result.status === 'rejected') {
			console.error({ tag: 'MONITOR', msg: 'Monitor check was not recorded', kind, name, error: errorMessage(result.reason) });
		} else if (result.value) {
			const key = `${kind}\n${result.value.error}`;
			failed.set(key, [...(failed.get(key) ?? []), result.value]);
		}
	}
	for (const group of failed.values()) {
		const [first] = group as [Failure];
		const failures = Math.max(...group.map((failure) => failure.failures));
		console.error({
			tag: 'MONITOR',
			kind: first.kind,
			...(group.length === 1 ? { name: first.name, next_check_at: first.nextCheckAt } : { names: group.map(({ name }) => name) }),
			outcome: failures >= FAILING_FAILURES ? 'failing' : 'failed',
			failures,
			error: first.error,
		});
	}
}

/** Admits what one check found and logs it; a failed check is returned for `runMonitors` to log. */
async function checkMonitor(env: CoreEnv, db: NodePgDatabase, monitor: DueMonitor): Promise<Failure | undefined> {
	const { interval } = MONITORS[monitor.kind];
	let polled, admission;
	// A check whose entries were not admitted failed too: its window stays where it was, and it backs off.
	try {
		polled = await MONITORS[monitor.kind].check(env, monitor);
		admission = await enqueueMonitorDrafts(db, monitor.id, polled.drafts);
	} catch (error) {
		const message = errorMessage(error);
		const checked = await recordMonitorCheck(db, monitor.id, interval, { error: message });
		return { kind: monitor.kind, name: monitor.name, failures: checked?.failures ?? 0, nextCheckAt: checked?.nextCheckAt, error: message };
	}
	const checked = await recordMonitorCheck(db, monitor.id, interval, { state: polled.state });
	console.info({
		tag: 'MONITOR',
		kind: monitor.kind,
		name: monitor.name,
		outcome: admission.created ? 'new' : 'unchanged',
		created: admission.created,
		deduplicated: admission.deduplicated,
		skipped: polled.skipped + admission.skipped,
		failures: 0,
		next_check_at: checked?.nextCheckAt,
		...polled.details,
	});
	return undefined;
}
