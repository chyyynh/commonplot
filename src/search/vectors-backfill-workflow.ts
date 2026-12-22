import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import { sql } from 'drizzle-orm';
import { READABLE_ORIGINAL_SQL, withCoreDb } from '../store/db';

/** The most messages one `sendBatch` takes. */
const PAGE_SIZE = 100;
/** About how long the queue's consumer takes to write a page, so a new Resource never waits behind the whole corpus. */
const PAGE_INTERVAL = '30 seconds';
const PAGE_STEP_OPTIONS = { retries: { limit: 5, delay: '10 seconds', backoff: 'exponential' }, timeout: '60 seconds' } as const;

/** Queues every searchable Resource in UUID order, a page per step, for the sync queue's consumer to write its vectors and words. */
export class CorpusVectorsBackfillWorkflow extends WorkflowEntrypoint<CoreEnv> {
	async run(_event: WorkflowEvent<unknown>, step: WorkflowStep) {
		let cursor: string | null = null;
		let queued = 0;
		for (let page = 0; ; page++) {
			const sent: { cursor: string | null; queued: number } = await step.do(`queue-page-${page}`, PAGE_STEP_OPTIONS, async () => {
				const { rows } = await withCoreDb(this.env, (db) =>
					db.execute<{ id: string }>(sql`
						SELECT resource.id::text FROM resources resource
						WHERE ${READABLE_ORIGINAL_SQL} AND (${cursor}::uuid IS NULL OR resource.id > ${cursor}::uuid)
						ORDER BY resource.id
						LIMIT ${PAGE_SIZE}
					`),
				);
				if (rows.length) await this.env.RESOURCE_SEARCH_SYNC_QUEUE.sendBatch(rows.map(({ id }) => ({ body: { resourceId: id } })));
				return { cursor: rows.at(-1)?.id ?? null, queued: rows.length };
			});
			queued += sent.queued;
			if (sent.queued < PAGE_SIZE) return { queued };
			cursor = sent.cursor;
			await step.sleep(`pace-page-${page}`, PAGE_INTERVAL);
		}
	}
}
