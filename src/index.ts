import { WorkerEntrypoint } from 'cloudflare:workers';
import { z } from 'zod';
import { keyImageOwner, resourceImageOwner } from './contracts/image-mapping';
import { CONTENT_TRANSLATION_LANGS } from './contracts/languages';
import { IMPORT_WORKFLOW_PREFIX, ResourceImportDispatchSchema } from './contracts/processing-target';
import { resolveResourceUrl, ResourceUrlSchema } from './contracts/resource-url';
import type {} from './env';
import { runMonitors } from './monitors';
import { nearCorpusResources, nearInterest, type PublicResourceSearchInput, searchPublicResources } from './search/search-index';
import { consumeSearchSyncBatch } from './search/sync-consumer';
import { deleteOwnedImages } from './services/image-rehosting';
import { withCoreDb } from './store/db';
import { importProgress } from './store/derivations';
import { deleteResource, findResourcesByUrls } from './store/resources';
import { cleanStoredArticle } from './workflows/boilerplate';
import { rederiveEntities, sweepDerivations } from './workflows/derivation';
import { matchEntities } from './workflows/entities';
import { stagePaperPage } from './workflows/paper-page';
import { admitRequests, reconcileRequests } from './workflows/requests';
import { requestContentTranslation } from './workflows/translation';

export { ZoteroSdt } from './services/zotero-sdt-service';
export { CorpusVectorsBackfillWorkflow } from './search/vectors-backfill-workflow';
export { ResourceProcessingV2Workflow } from './workflows/processing';
export { ResourceDerivationWorkflow } from './workflows/derivation';
export { PageFetcher } from './services/page-fetcher';
export { YouTubeCaptionFetcher } from './services/youtube-captions';

export default class CoreWorker extends WorkerEntrypoint<CoreEnv> {
	override fetch(_request: Request): Response {
		return new Response('Not found', { status: 404 });
	}

	override scheduled(event: ScheduledController): void {
		console.info({ tag: 'CORE', msg: 'Scheduled', cron: event.cron });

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

	// Service-binding RPC for engine capabilities. Product-domain writes live on
	// the app Worker's DomainRpc binding.

	/** Batch identity lookup only: acquisition stays durable and user saves remain app-owned. */
	async resolveResourceUrls(urls: string[]) {
		const parsed = z.array(ResourceUrlSchema.max(2_048)).max(20).parse(urls);
		if (!parsed.length) return [];
		return withCoreDb(this.env, (db) =>
			findResourcesByUrls(
				db,
				parsed.map((url) => resolveResourceUrl(url)!),
			),
		);
	}

	/**
	 * Records a user's import as a request named by the handle's UUID and starts its acquisition; dispatching it again
	 * records nothing new. Web dispatches only committed uploads, and the Workflow rechecks ownership and the latest
	 * attempt before provider execution. Web keeps the import itself, reads its progress from the request and files its Resource.
	 */
	async dispatchResourceImport(input: z.input<typeof ResourceImportDispatchSchema>): Promise<void> {
		const { workflowId, userId, payload } = ResourceImportDispatchSchema.parse(input);
		const id = workflowId.slice(IMPORT_WORKFLOW_PREFIX.length);
		await withCoreDb(this.env, (db) => admitRequests(db, [{ requester: 'user', id, userId, target: payload }]));
	}

	/** What Web's ready imports show for their cards and content translations, by Resource. */
	async importTranslations(input: { resourceId: string; textHash: string }[]) {
		const items = z
			.array(z.strictObject({ resourceId: z.uuid(), textHash: z.string().min(1) }))
			.max(50)
			.parse(input);
		return withCoreDb(this.env, async (db) =>
			Object.fromEntries(
				await Promise.all(
					items.map(async ({ resourceId, textHash }) => [resourceId, await importProgress(db, resourceId, textHash)] as const),
				),
			),
		);
	}

	/**
	 * Reacquire a URL-backed resource through the enrichment workflow. A much shorter result keeps
	 * the stored original unless `force` is set, e.g. when the source itself was cut down; `rederive`
	 * derives its cards and translations again even when the text is unchanged. A resync already in
	 * flight for the Resource is joined rather than repeated. `entities` alone reacquires nothing: it
	 * derives only the Resource's entities again from the text it has, after a change to how they are found.
	 */
	async resyncResource(resourceId: string, options: { force?: boolean; rederive?: boolean; entities?: boolean } = {}) {
		const id = z.uuid().parse(resourceId);
		const { force, rederive, entities } = z
			.strictObject({ force: z.boolean().optional(), rederive: z.boolean().optional(), entities: z.boolean().optional() })
			.refine((given) => !given.entities || !(given.force || given.rederive), '`entities` is used alone')
			.parse(options);
		if (entities) return rederiveEntities(this.env, id);
		const leads = await withCoreDb(this.env, (db) =>
			admitRequests(db, [
				{
					requester: 'resync',
					target: { kind: 'reacquire', resourceId: id, ...(force ? { force: true } : {}), ...(rederive ? { rederive: true } : {}) },
				},
			]),
		);
		return leads[0]?.workflowId ?? null;
	}

	/**
	 * Cleans a stored article of what its site added to the page, from the text it has, for one that arrived before
	 * acquisition did so. Reports the blocks asked about and removed; its cards stay, and its translations lose the same blocks.
	 */
	cleanResource(resourceId: string) {
		return cleanStoredArticle(this.env, z.uuid().parse(resourceId));
	}

	/**
	 * Removes a Resource and what is kept for it alone: its rows, the images it owns and the figures cut for its arXiv
	 * id, and, once the queue is read, its vectors. Its stored PDF goes when the storage reconciler finds nothing reads
	 * it. Called again for one already gone, it finishes what an earlier call left. Nothing remembers the removal, so a
	 * monitor or a reader may bring the same page in again.
	 */
	async removeResource(resourceId: string) {
		const id = z.uuid().parse(resourceId);
		const { deleted, arxivIds, carriers } = await withCoreDb(this.env, (db) => deleteResource(db, id));
		const owners = [resourceImageOwner(id), ...arxivIds.map((arxivId) => keyImageOwner('arxiv', arxivId))];
		let images = 0;
		for (const owner of owners) images += await deleteOwnedImages(this.env.IMAGES, owner.creator);
		// The Resource's vectors are deleted, and its carriers' written again without it as their subject.
		await this.env.RESOURCE_SEARCH_SYNC_QUEUE.sendBatch([id, ...carriers].map((each) => ({ body: { resourceId: each } })));
		console.info({ tag: 'CORE', msg: 'Resource removed', resource_id: id, deleted, images, carriers: carriers.length });
		return { deleted, images, carriers: carriers.length };
	}

	/** Renders the first page of a paper or a document over its image, for those that arrived before this and after a design change. */
	renderPaperPage(resourceId: string) {
		return stagePaperPage(this.env, z.uuid().parse(resourceId), { replace: true });
	}

	/**
	 * A reader's full translation into `lang`. The app Worker checks entitlement and bills an admitted request. */
	requestResourceTranslation(resourceId: string, lang: string) {
		const id = z.uuid().parse(resourceId);
		return requestContentTranslation(this.env, id, z.enum(CONTENT_TRANSLATION_LANGS).parse(lang));
	}

	/** Ranked corpus candidates with matched passages; the app Worker authoritatively filters and hydrates them. */
	searchCorpus(input: PublicResourceSearchInput) {
		return searchPublicResources(this.env, input);
	}

	/** The corpus nearest a Resource in meaning, each with its similarity; the app Worker filters and ranks them. */
	nearCorpusResources(resourceId: string) {
		return nearCorpusResources(this.env, z.uuid().parse(resourceId));
	}

	/** Recent corpus publications nearest a reader's weighted items, each with its similarity; Web owns whose items they are. */
	nearInterest(input: Parameters<typeof nearInterest>[1]) {
		return nearInterest(this.env, input);
	}
}
