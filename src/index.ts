import { WorkerEntrypoint } from 'cloudflare:workers';
import { z } from 'zod';
import { resourceImageOwner } from './contracts/image-mapping';
import type { ContentTranslationLang } from './contracts/languages';
import { matchEntities } from './derive/entities';
import { DeriveSchema, requestDerivation, sweepDerivations } from './derive/workflow';
import type {} from './env';
import { AcquireSchema, admitRequests, reconcileRequests } from './ingest/requests';
import { deleteOwnedImages } from './lib/image-rehosting';
import { runMonitors } from './monitors';
import { consumeSearchSyncBatch } from './search/corpus-vectors';
import { search, type SearchInput } from './search/search';
import { withCoreDb } from './store/db';
import { deleteResource } from './store/resources';

export { PdfRender } from './acquire/pdf';
export { CorpusVectorsBackfillWorkflow } from './search/vectors-backfill-workflow';
export { ResourceProcessingV2Workflow } from './ingest/workflow';
export { AutomaticTranslationWorkflow, ResourceDerivationWorkflow } from './derive/workflow';
export { PageFetcher } from './lib/page-fetcher';

export default class CoreWorker extends WorkerEntrypoint<CoreEnv> {
	override fetch(_request: Request): Response {
		return new Response('Not found', { status: 404 });
	}

	override scheduled(_event: ScheduledController): void {
		// Each monitor keeps its own next check, so one cron serves every kind.
		const jobs = { runMonitors, sweepDerivations, reconcileRequests, matchEntities };
		this.ctx.waitUntil(
			withCoreDb(this.env, async (db) => {
				const names = Object.keys(jobs) as Array<keyof typeof jobs>;
				const results = await Promise.allSettled([
					runMonitors(this.env, db),
					sweepDerivations(db),
					reconcileRequests(db),
					matchEntities(this.env, db),
				]);
				for (const [index, result] of results.entries()) {
					if (result.status === 'rejected')
						console.error({ tag: 'CORE', msg: 'Scheduled job failed', job: names[index], error: String(result.reason) });
				}
			}),
		);
	}

	override queue(batch: MessageBatch<unknown>): Promise<void> {
		return consumeSearchSyncBatch(this.env, batch);
	}

	// What the app asks of Core, over its service binding.

	/**
	 * Reads a link, or a stored Resource again from where it came, and starts its Workflow: its id, or null when one
	 * already reading the same thing was joined. The app may name the request by `requestId`, to follow it in
	 * `resource_requests` and be told when it is fulfilled (`EVENTS`). For a Resource read again, a much shorter text
	 * keeps the stored one unless `force` is set, `rederive` makes its entities and translations again even when the text
	 * is unchanged, and an uploaded image's caption is written in `lang`.
	 */
	async acquire(input: z.input<typeof AcquireSchema>): Promise<string | null> {
		const { requestId: id, ...asked } = AcquireSchema.parse(input);
		const target = 'url' in asked ? { kind: 'draft' as const, ...asked } : { kind: 'reacquire' as const, ...asked };
		const leads = await withCoreDb(this.env, (db) => admitRequests(db, [{ id, target }]));
		return leads[0]?.workflowId ?? null;
	}

	/** Translates a stored Resource, or finds its entities again (`requestDerivation`). The app decides who may ask, and bills it. */
	derive(resourceId: string, derivation: z.input<typeof DeriveSchema>) {
		return requestDerivation(this.env, z.uuid().parse(resourceId), DeriveSchema.parse(derivation));
	}

	/**
	 * Removes a Resource and what is kept for it alone: its rows, the images it owns and, once the queue is read, its
	 * vectors. Deleting the row marks a PDF Core fetched for it `deleting`, and Web's hourly sweep removes its bytes.
	 * Called again for one already gone, it finishes what an earlier call left. Nothing
	 * remembers the removal, so a monitor or a reader may bring the same page in again.
	 */
	async remove(resourceId: string) {
		const id = z.uuid().parse(resourceId);
		const deleted = await withCoreDb(this.env, (db) => deleteResource(db, id));
		const images = await deleteOwnedImages(this.env.IMAGES, resourceImageOwner(id).creator);
		// The sync finds no Resource and deletes its vectors.
		await this.env.RESOURCE_SEARCH_SYNC_QUEUE.send({ resourceId: id });
		console.info({ tag: 'CORE', msg: 'Resource removed', resource_id: id, deleted, images });
		return { deleted, images };
	}

	/** The public corpus nearest some words (`text`) or some Resources (`like`); the app filters and hydrates it. */
	search(input: SearchInput) {
		return search(this.env, input);
	}

	// What Web called before 1.8.41, for the minutes a deploy has the new Core beside the old Web. Gone in the release after.

	async dispatchResourceImport({
		requestId,
		payload,
	}: {
		requestId: string;
		payload: { kind: 'draft'; url: string } | { kind: 'reacquire'; resourceId: string };
	}): Promise<void> {
		await this.acquire({ requestId, ...(payload.kind === 'draft' ? { url: payload.url } : { resourceId: payload.resourceId }) });
	}

	async resyncResource(
		resourceId: string,
		{ entities, ...options }: { force?: boolean; rederive?: boolean; entities?: boolean; lang?: string } = {},
	) {
		if (!entities) return this.acquire({ resourceId, ...options });
		const derived = await this.derive(resourceId, { kind: 'entities' });
		return derived.status === 'running' ? derived.workflowId : null;
	}

	async requestResourceTranslation(resourceId: string, lang: ContentTranslationLang) {
		const derived = await this.derive(resourceId, { kind: 'translation', lang });
		return derived.status === 'running' ? { status: derived.status, admitted: derived.workflowId !== null } : derived;
	}

	removeResource(resourceId: string) {
		return this.remove(resourceId);
	}
}
