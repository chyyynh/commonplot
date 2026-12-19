import type { WorkflowEvent, WorkflowStep } from 'cloudflare:workers';
import { sql } from 'drizzle-orm';
import type { ResourceProcessingTarget } from '../contracts/processing-target';
import { withCoreDb } from '../store/db';

/** What a run's `ingest_run` log line reports beside its step timings; the weekly ingest review reads these lines. */
export type IngestRun = {
	resourceKind?: string;
	resourcePlatform?: string | null;
	contentSource?: string;
	chars?: number;
	quality?: number | null;
	/** An article's blocks Jev was asked about, and those removed as the site's own. */
	boilerplateAsked?: number;
	boilerplateRemoved?: number;
	writtenAt?: number;
	dbRttMs?: number;
};

/** One query's round trip on an already-open DB connection. */
export async function measureDbRtt(db: Parameters<Parameters<typeof withCoreDb>[1]>[0]): Promise<number> {
	const startedAt = performance.now();
	await db.execute(sql`SELECT 1`);
	return Math.round(performance.now() - startedAt);
}

/**
 * Where this run executed and how far that is from the database: the colo Cloudflare reports for an outbound request,
 * and one query's round trip (reusing `knownRtt` from the persist connection when available).
 */
async function measurePlacement(env: CoreEnv, knownRtt?: number): Promise<{ colo: string | null; db_rtt_ms: number | null }> {
	const [colo, rtt] = await Promise.allSettled([
		fetch('https://www.cloudflare.com/cdn-cgi/trace', { signal: AbortSignal.timeout(2_000) })
			.then((response) => response.text())
			.then((text) => /^colo=(\w+)$/m.exec(text)?.[1] ?? null),
		knownRtt !== undefined
			? Promise.resolve(knownRtt)
			: withCoreDb(env, async (db) => {
					// The first query opens the connection; the second is one round trip.
					await db.execute(sql`SELECT 1`);
					return measureDbRtt(db);
				}),
	]);
	return {
		colo: colo.status === 'fulfilled' ? colo.value : null,
		db_rtt_ms: rtt.status === 'fulfilled' ? rtt.value : null,
	};
}

/** Emits one checkpointed `ingest_run` log line summarizing the run's outcome, timings, and placement. */
export function recordIngestRun(
	env: CoreEnv,
	step: WorkflowStep,
	{
		event,
		target,
		run,
		timings,
		outcome,
		error,
	}: {
		event: WorkflowEvent<ResourceProcessingTarget>;
		target: ResourceProcessingTarget;
		run: IngestRun;
		timings: Record<string, number>;
		outcome: string;
		error?: string;
	},
) {
	return step.do('record-ingest-run-v1', async () => {
		const placement = await measurePlacement(env, run.dbRttMs);
		console.info({
			tag: 'INGEST',
			event: 'ingest_run',
			workflow_id: event.instanceId,
			requester: target.requester,
			target_kind: target.kind,
			outcome,
			resource_kind: run.resourceKind ?? null,
			resource_platform: run.resourcePlatform ?? null,
			content_source: run.contentSource ?? null,
			chars: run.chars ?? null,
			quality: run.quality ?? null,
			boilerplate_asked: run.boilerplateAsked ?? null,
			boilerplate_removed: run.boilerplateRemoved ?? null,
			// From the Workflow's creation, so queueing counts: when the import could first show as ready.
			written_ms: run.writtenAt ? run.writtenAt - event.timestamp.getTime() : null,
			total_ms: Date.now() - event.timestamp.getTime(),
			...(error ? { error: error.slice(0, 500) } : {}),
			steps: timings,
			...placement,
		});
	});
}
