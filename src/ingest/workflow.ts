import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import { sql } from 'drizzle-orm';
import { stageResourceAcquisition } from '../acquire';
import type { NormalizedResource } from '../acquire/normalize';
import { hostPaperCover } from '../acquire/pdf';
import type { AcquisitionInput } from '../acquire/types';
import { resourceImageOwner, resourceImageSources, withHostedImages } from '../contracts/image-mapping';
import { stringifyMarkdown } from '../contracts/markdown';
import { QUALITY_MIN } from '../contracts/monitors';
import { ResourceProcessingTargetSchema, type ResourceProcessingTarget } from '../contracts/processing-target';
import { kindHas, type ResourceKind } from '../contracts/resource-kinds';
import { blobKey } from '../contracts/storage-keys';
import { deriveEntities, startAutomaticTranslations } from '../derive/workflow';
import { stageJudge } from '../judge';
import { deleteOwnedImages, stageResourceImages } from '../lib/image-rehosting';
import { errorMessage, namedErrorMessage } from '../lib/response';
import { STORAGE_STEP, timedStep } from '../lib/workflow-step';
import { withCoreDb } from '../store/db';
import {
	claimImageOwner,
	loadPaperPdfHash,
	loadReacquisitionSource,
	persistResolvedResource,
	type ResourcePersistenceTarget,
	writePaperPage,
} from '../store/resources';
import { failRequests, rejectMonitorRequests } from './requests';

/** A cold PDF container, then one render; it is tried twice, and the paper stays a text card if both fail. */
const PAPER_PAGE_STEP = { retries: { limit: 1, delay: '30 seconds', backoff: 'constant' }, timeout: '5 minutes' } as const;

/** The published Resource, or a run a newer attempt replaced or quality rejected. */
type ResourceProcessingOutput =
	| { outcome: 'ready'; resourceId: string; revision: number }
	| { outcome: 'superseded' }
	| { outcome: 'rejected'; quality: number };

type Persistence = Awaited<ReturnType<typeof persistResolvedResource>>;
type PublishedSource = Parameters<typeof persistResolvedResource>[1];
type ImageOwnerClaim = Awaited<ReturnType<typeof claimImageOwner>>;
/** What acquisition found, before the judgement says its language. */
type AcquiredOriginal = Omit<NormalizedResource, 'originalLang'>;

/** The row a run already knows it writes: the Resource it reacquires, or the file Resource of an upload it could not identify. */
function existingResource(target: ResourceProcessingTarget, kind: ResourceKind): { existingId?: string } {
	if (target.kind === 'reacquire') return { existingId: target.resourceId };
	return target.kind === 'storedBlob' && kind !== 'paper' ? { existingId: target.objectId } : {};
}

function persistenceTargetOf(target: ResourceProcessingTarget, kind: ResourceKind, newId: string): ResourcePersistenceTarget {
	switch (target.kind) {
		case 'draft':
			return { kind: 'draft', id: newId };
		case 'reacquire':
			return {
				kind: 'existing',
				resourceId: target.resourceId,
				...(target.force ? { force: true } : {}),
				...(target.rederive ? { rederive: true } : {}),
			};
		case 'storedBlob':
			return kind === 'paper' ? { kind: 'draft', id: newId, uploadId: target.objectId } : { kind: 'upload', objectId: target.objectId };
	}
}

/** The Resource with the pictures that are its own: a site's default card is none, and is not hosted. */
function picturedBy<T extends AcquiredOriginal>(resource: T, owned: ImageOwnerClaim): T {
	return owned.siteDefaultPreview ? { ...resource, previewImageUrl: null } : resource;
}

/** What a run's `ingest_run` log line reports beside its outcome and step timings; the weekly ingest review reads it. */
type IngestRun = {
	resourceKind?: string;
	resourcePlatform?: string | null;
	contentSource?: string;
	chars?: number;
	quality?: number | null;
	/** An article's blocks Jev was asked about, and those removed as the site's own. */
	boilerplateAsked?: number;
	boilerplateRemoved?: number;
	images?: number;
	writtenAt?: number;
};

/** Logs one `ingest_run` line, the run's last act, so a replay of the earlier steps never logs it twice. */
async function logIngestRun(
	event: WorkflowEvent<ResourceProcessingTarget>,
	target: ResourceProcessingTarget,
	run: IngestRun,
	timings: Record<string, number>,
	outcome: string,
	error?: string,
) {
	// Where the run executed: a Workflow has no request to read `cf.colo` from.
	const colo = await fetch('https://www.cloudflare.com/cdn-cgi/trace', { signal: AbortSignal.timeout(2_000) })
		.then(async (response) => /^colo=(\w+)$/m.exec(await response.text())?.[1] ?? null)
		.catch(() => null);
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
		images: run.images ?? null,
		// From the Workflow's creation, so queueing counts: when the import could first show as ready.
		written_ms: run.writtenAt ? run.writtenAt - event.timestamp.getTime() : null,
		total_ms: Date.now() - event.timestamp.getTime(),
		...(error ? { error: error.slice(0, 500) } : {}),
		steps: timings,
		colo,
	});
}

/** Drops images hosted under a speculative fresh Resource ID if the Resource never landed in Postgres. */
async function rollbackFreshImages(env: CoreEnv, output: ImageOwnerClaim | undefined, processingId: string) {
	if (!output?.fresh) return;
	const committed = await withCoreDb(env, async (db) => {
		const { rows } = await db.execute<{ exists: boolean }>(
			sql`SELECT EXISTS (SELECT 1 FROM resources WHERE id = ${output.resourceId}::uuid) AS exists`,
		);
		return rows[0]?.exists ?? false;
	});
	if (committed) return;
	const deleted = await deleteOwnedImages(env.IMAGES, resourceImageOwner(output.resourceId).creator);
	if (deleted)
		console.info({
			tag: 'RESOURCE_IMAGE',
			event: 'rollback_images_deleted',
			processing_id: processingId,
			resource_id: output.resourceId,
			deleted,
		});
}

export class ResourceProcessingV2Workflow extends WorkflowEntrypoint<CoreEnv, ResourceProcessingTarget> {
	async run(event: WorkflowEvent<ResourceProcessingTarget>, step: WorkflowStep): Promise<ResourceProcessingOutput> {
		const target = ResourceProcessingTargetSchema.parse(event.payload);
		const timings: Record<string, number> = {};
		const run: IngestRun = {};
		try {
			const output = await this.process(target, event.instanceId, timedStep(step, timings), run);
			await logIngestRun(event, target, run, timings, output.outcome);
			return output;
		} catch (error) {
			const message = namedErrorMessage(error);
			await step.do('fail-resource-requests-v1', STORAGE_STEP, () =>
				withCoreDb(this.env, (db) => failRequests(db, target.requestId, message)),
			);
			await logIngestRun(event, target, run, timings, 'failed', message);
			throw error;
		}
	}

	private async process(
		target: ResourceProcessingTarget,
		instanceId: string,
		step: WorkflowStep,
		run: IngestRun,
	): Promise<ResourceProcessingOutput> {
		const input = await this.loadInput(target, step);
		if (!input) return { outcome: 'superseded' };

		const { resource: raw, unidentified } = await stageResourceAcquisition(this.env, step, input, instanceId);
		// A monitor's entry is judged before its pictures are hosted, so a rejected one stores none. Whoever else asked chose
		// it already, and waits for it: its pictures are hosted beside the judgement, which takes none out of the tree.
		const monitored = target.requester === 'monitor';
		// Both settle before either failure is raised, so the rollback finds every picture hosted.
		const [judgement, early] = await Promise.allSettled([
			stageJudge(this.env, step, raw, { identify: unidentified, quality: monitored }, instanceId),
			monitored ? null : this.stageImages(step, target, raw, instanceId),
		]);
		if (judgement.status === 'rejected') throw judgement.reason;
		if (early.status === 'rejected') throw early.reason;
		const judged = judgement.value;
		Object.assign(run, {
			resourceKind: judged.resource.kind,
			resourcePlatform: judged.resource.resourcePlatform,
			contentSource: judged.resource.contentSource,
			chars: stringifyMarkdown(judged.resource.tree).length,
			quality: judged.quality,
			boilerplateAsked: judged.boilerplateAsked,
			boilerplateRemoved: judged.boilerplateRemoved,
		});

		if (
			judged.quality !== null &&
			judged.quality < QUALITY_MIN &&
			(await step.do('reject-monitor-requests-v1', STORAGE_STEP, () =>
				withCoreDb(this.env, (db) => rejectMonitorRequests(db, target.requestId, judged.quality!)),
			))
		)
			return { outcome: 'rejected', quality: judged.quality };

		const { owned, images } = early.value ?? (await this.stageImages(step, target, judged.resource, instanceId));
		run.images = images.length;
		const hosted: PublishedSource = {
			...withHostedImages(picturedBy(judged.resource, owned), owned.resourceId, images),
			qualityScore: judged.quality,
		};
		const persistenceTarget = persistenceTargetOf(target, judged.resource.kind, owned.resourceId);
		const persistence = await this.persist(step, target, hosted, persistenceTarget, owned, instanceId, run);
		await this.followUp(step, instanceId, hosted, persistence, persistenceTarget);
		return { outcome: 'ready', resourceId: persistence.id, revision: persistence.revision };
	}

	/** What this run acquires; null when a newer attempt of the same upload replaced it. */
	private async loadInput(target: ResourceProcessingTarget, step: WorkflowStep): Promise<AcquisitionInput | null> {
		switch (target.kind) {
			case 'draft':
				return { kind: 'url', url: target.url, ...(target.sourceHints ? { sourceHints: target.sourceHints } : {}) };
			case 'reacquire':
				return step.do('load-resource-reacquisition-source-v6', STORAGE_STEP, () =>
					withCoreDb(this.env, (db) => loadReacquisitionSource(db, target.resourceId)),
				);
			case 'storedBlob': {
				const upload = await step.do('start-owned-pdf-attempt-v2', async () => {
					const verified = await this.env.APP.verifyStoredBlobProcessing(target.objectId, target.requestId);
					return verified && { contentHash: verified.contentHash, fileName: verified.fileName };
				});
				if (upload) return { kind: 'storedPdf', objectId: target.objectId, pdf: upload };
				await step.do('supersede-upload-request-v1', STORAGE_STEP, () =>
					withCoreDb(this.env, (db) => failRequests(db, target.requestId, 'Superseded by a newer upload attempt', true)),
				);
				return null;
			}
		}
	}

	/** Claims the image owner ID (with saga rollback for fresh IDs) and hosts the Resource's images under it. */
	private async stageImages(step: WorkflowStep, target: ResourceProcessingTarget, resource: AcquiredOriginal, instanceId: string) {
		const owned = await step.do(
			'claim-image-owner-v1',
			STORAGE_STEP,
			() => withCoreDb(this.env, (db) => claimImageOwner(db, existingResource(target, resource.kind), resource)),
			{
				rollback: ({ output }) => rollbackFreshImages(this.env, output, instanceId),
				rollbackConfig: STORAGE_STEP,
			},
		);
		const sources = resourceImageSources(picturedBy(resource, owned), owned.resourceId);
		return { owned, images: await stageResourceImages(this.env, step, instanceId, sources, owned.fresh ? owned.resourceId : null) };
	}

	/** Commits the Resource and drops fresh images if a concurrent run won under a different Resource ID. */
	private async persist(
		step: WorkflowStep,
		target: ResourceProcessingTarget,
		hosted: PublishedSource,
		persistenceTarget: ResourcePersistenceTarget,
		owned: ImageOwnerClaim,
		instanceId: string,
		run: IngestRun,
	) {
		const persistence = await step.do('persist-resolved-resource-v15', STORAGE_STEP, () =>
			withCoreDb(this.env, async (db) => {
				const committed = await persistResolvedResource(
					db,
					hosted,
					persistenceTarget,
					target.requestId,
					instanceId,
					async (contentHash) => (await this.env.R2.head(blobKey(contentHash))) !== null,
				);
				return { ...committed, writtenAt: Date.now() };
			}),
		);
		run.writtenAt = persistence.writtenAt;
		if (owned.fresh && persistence.id !== owned.resourceId && persistence.outcome === 'kept')
			await step.do('drop-unowned-images-v1', async () => ({
				deleted: await deleteOwnedImages(this.env.IMAGES, resourceImageOwner(owned.resourceId).creator),
			}));
		return persistence;
	}

	/** Best-effort post-publish fan-out: one failing does not fail the already-published Resource. */
	private async followUp(
		step: WorkflowStep,
		instanceId: string,
		hosted: PublishedSource,
		persistence: Persistence,
		target: ResourcePersistenceTarget,
	) {
		const { id: resourceId, revision, imports } = persistence;
		const written = persistence.outcome === 'written';
		const followUps: Array<{ name: string; when: boolean; run: () => Promise<unknown> }> = [
			{
				name: 'entities',
				when: persistence.deriveEntities,
				run: () =>
					deriveEntities(
						this.env,
						step,
						resourceId,
						revision,
						{ title: hosted.title, content: stringifyMarkdown(hosted.tree) },
						instanceId,
					),
			},
			{
				name: 'save-imports',
				when: imports.length > 0,
				run: () =>
					step.do('save-imported-resources-v1', STORAGE_STEP, async () => {
						await this.env.APP.saveImportedResources(imports);
					}),
			},
			{
				name: 'search-sync',
				when: true,
				run: () =>
					step.do('enqueue-resolved-ai-search-sync-v3', STORAGE_STEP, async () => {
						await this.env.RESOURCE_SEARCH_SYNC_QUEUE.sendBatch(
							[resourceId, ...(target.kind === 'draft' && target.uploadId ? [target.uploadId] : [])].map((id) => ({
								body: { resourceId: id },
							})),
						);
					}),
			},
			{
				name: 'translations',
				when: persistence.translations.length > 0,
				run: () => step.do('start-resource-translations-v2', STORAGE_STEP, () => startAutomaticTranslations(persistence.translations)),
			},
			{
				// Fallback cover render if acquisition skipped it (busy container or paper read from web page with stored PDF).
				name: 'paper-page',
				when: kindHas(persistence.kind, 'pdf') && written && !hosted.previewImageUrl,
				run: () =>
					step.do('stage-paper-page-v1', PAPER_PAGE_STEP, async () => {
						const pdfHash = await withCoreDb(this.env, (db) => loadPaperPdfHash(db, resourceId));
						const page = pdfHash && (await hostPaperCover(this.env, pdfHash));
						if (page) await withCoreDb(this.env, (db) => writePaperPage(db, resourceId, page));
					}),
			},
		];
		const due = followUps.filter(({ when }) => when);
		const results = await Promise.allSettled(due.map(({ run }) => run()));
		const failures = results.flatMap((result, index) =>
			result.status === 'rejected' ? [{ followUp: due[index]?.name ?? 'followUp', error: errorMessage(result.reason) }] : [],
		);
		if (failures.length) console.error({ tag: 'WORKFLOW', msg: 'Follow-up failed', resource_id: resourceId, failures });
	}
}
