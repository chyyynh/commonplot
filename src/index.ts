import { WorkerEntrypoint } from 'cloudflare:workers';
import { z } from 'zod';
import { resourceImageOwner } from './contracts/image-mapping';
import { CONTENT_TRANSLATION_LANGS } from './contracts/languages';
import { ResourceImportDispatchSchema } from './contracts/processing-target';
import type { ResourceKind } from './contracts/resource-kinds';
import { resolveResourceUrl, ResourceUrlSchema } from './contracts/resource-url';
import { MAX_CLIP_CHARACTERS, SPEECH_LANGUAGE, speechClipName } from './contracts/speech';
import { matchEntities } from './derive/entities';
import { speak } from './derive/speech';
import { rederiveEntities, requestContentTranslation, sweepDerivations } from './derive/workflow';
import type {} from './env';
import { admitRequests, reconcileRequests } from './ingest/requests';
import { deleteOwnedImages } from './lib/image-rehosting';
import { runMonitors } from './monitors';
import { consumeSearchSyncBatch } from './search/corpus-vectors';
import { search, type SearchInput } from './search/search';
import { withCoreDb } from './store/db';
import { deleteResource, findResourcesByUrls } from './store/resources';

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
		const { requestId, userId, payload } = ResourceImportDispatchSchema.parse(input);
		await withCoreDb(this.env, (db) => admitRequests(db, [{ requester: 'user', id: requestId, userId, target: payload }]));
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
	 * Removes a Resource and what is kept for it alone: its rows, the images it owns and, once the queue is read, its
	 * vectors. Deleting the row marks a PDF Core fetched for it `deleting`, and Web's hourly sweep removes its bytes.
	 * Called again for one already gone, it finishes what an earlier call left. Nothing
	 * remembers the removal, so a monitor or a reader may bring the same page in again.
	 */
	async removeResource(resourceId: string) {
		const id = z.uuid().parse(resourceId);
		const deleted = await withCoreDb(this.env, (db) => deleteResource(db, id));
		const images = await deleteOwnedImages(this.env.IMAGES, resourceImageOwner(id).creator);
		// The sync finds no Resource and deletes its vectors.
		await this.env.RESOURCE_SEARCH_SYNC_QUEUE.send({ resourceId: id });
		console.info({ tag: 'CORE', msg: 'Resource removed', resource_id: id, deleted, images });
		return { deleted, images };
	}

	/**
	 * A reader's full translation into `lang`. The app Worker checks entitlement and bills an admitted request. */
	requestResourceTranslation(resourceId: string, lang: string) {
		const id = z.uuid().parse(resourceId);
		return requestContentTranslation(this.env, id, z.enum(CONTENT_TRANSLATION_LANGS).parse(lang));
	}

	/**
	 * A passage read aloud: its stored clip, made first if nobody has heard it. The app Worker decides what a
	 * Resource's passages are and bills a clip that was made.
	 */
	speakPassage(text: string, language: string) {
		const words = z.string().trim().min(1).max(MAX_CLIP_CHARACTERS).parse(text);
		const spoken = z.string().regex(SPEECH_LANGUAGE).parse(language);
		return speak(this.env, speechClipName(words, spoken), words, spoken);
	}

	/** The public corpus nearest some words (`text`) or some Resources (`like`); the app Worker filters and hydrates it. */
	search(input: SearchInput) {
		return search(this.env, input);
	}

	// What Web called before `search`, in the shapes and score scales it expects. Core deploys first, so they stay for
	// the release that adds `search`; delete them in the next one.

	async searchCorpus({ query, limit, filters }: OldTextSearch) {
		const hits = await search(this.env, { text: query, limit, kind: filters?.kinds?.[0], publishedAfter: filters?.publishedAfter });
		return hits.map(({ id, passages }) => ({ id, passages }));
	}

	async nearCorpusResources(resourceId: string) {
		const hits = await search(this.env, { like: [{ id: resourceId, weight: 1 }], limit: 50 });
		return hits.map(({ id, score }) => ({ id, similarity: score * 0.956 }));
	}

	async nearInterest({ items, limit = 50, publishedAfter, publishedBefore, maxClusters }: OldInterestSearch) {
		const like = items.map(({ resourceId, weight }) => ({ id: resourceId, weight }));
		const hits = await search(this.env, { like, limit, publishedAfter, publishedBefore, maxClusters });
		return hits.map(({ id, score }) => ({ id, similarity: score * 0.872 }));
	}
}

type OldTextSearch = { query: string; limit: number; filters?: { publishedAfter?: Date; kinds?: ResourceKind[] } };
type OldInterestSearch = {
	items: Array<{ resourceId: string; weight: number }>;
	publishedAfter: Date;
	publishedBefore?: Date;
	maxClusters?: number;
	limit?: number;
};
