import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import { sql } from 'drizzle-orm';
import { stageResourceAcquisition } from '../acquire';
import type { NormalizedResource } from '../acquire/normalize';
import type { AcquisitionInput } from '../acquire/types';
import { resourceImageOwner, resourceImageSources, withHostedImages, withSourceImages } from '../contracts/image-mapping';
import { stringifyMarkdown } from '../contracts/markdown';
import { QUALITY_MIN } from '../contracts/monitors';
import { deriveEntities, startAutomaticTranslations } from '../derive/workflow';
import { stageJudge } from '../judge';
import { deleteOwnedImages, stageResourceImages } from '../lib/image-rehosting';
import { errorMessage, namedErrorMessage } from '../lib/response';
import { STORAGE_STEP, timedStep } from '../lib/workflow-step';
import { withCoreDb } from '../store/db';
import { claimImageOwner, completeResource, loadReacquisitionSource, persistResolvedResource, type RunResource } from '../store/resources';
import { failRequests, rejectMonitorRequests, type ResourceProcessingTarget, ResourceProcessingTargetSchema } from './requests';

/** The published Resource, or a run that quality rejected. */
type ResourceProcessingOutput = { outcome: 'ready'; resourceId: string; revision: number } | { outcome: 'rejected'; quality: number };

type Persistence = Awaited<ReturnType<typeof persistResolvedResource>>;
type PublishedSource = Parameters<typeof persistResolvedResource>[1];
type ImageOwnerClaim = Awaited<ReturnType<typeof claimImageOwner>>;
/** What is still to be derived from a written Resource. */
type Derivable = Pick<Persistence, 'id' | 'revision' | 'deriveEntities' | 'translations'>;

/** A web page with less text than this may be a bot check or an error, so it is judged before anyone sees it. */
const BRIEF_PAGE_CHARS = 2_000;

/** The Resource with the pictures that are its own: a site's default card is none, and is not hosted. */
function picturedBy<T extends NormalizedResource>(resource: T, owned: ImageOwnerClaim): T {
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
function logIngestRun(
	event: WorkflowEvent<ResourceProcessingTarget>,
	target: ResourceProcessingTarget,
	run: IngestRun,
	timings: Record<string, number>,
	outcome: string,
	error?: string,
) {
	console.info({
		tag: 'INGEST',
		event: 'ingest_run',
		workflow_id: event.instanceId,
		monitored: target.monitored,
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
			logIngestRun(event, target, run, timings, output.outcome);
			return output;
		} catch (error) {
			const message = namedErrorMessage(error);
			await step.do('fail-resource-requests-v1', STORAGE_STEP, () =>
				withCoreDb(this.env, (db) => failRequests(db, target.requestId, message)),
			);
			logIngestRun(event, target, run, timings, 'failed', message);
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

		const resource = this.runResource(target);
		const { resource: raw, unidentified } = await stageResourceAcquisition(this.env, step, input, resource.id, instanceId);
		// A monitor's entry is judged before its pictures are hosted, so a rejected one stores none. What the app asked for
		// someone chose already, and waits for: its pictures are hosted beside the judgement, which takes none out of the tree.
		const { monitored } = target;
		// Someone who saved a link reads it at once: it is written as it was read, and completed behind them.
		if (target.kind === 'draft' && !monitored && !(unidentified && stringifyMarkdown(raw.tree).length < BRIEF_PAGE_CHARS))
			return this.writeThenComplete(step, target.requestId, raw, unidentified, resource, instanceId, run);
		// Both settle before either failure is raised, so the rollback finds every picture hosted.
		const [judgement, early] = await Promise.allSettled([
			this.judge(step, raw, { identify: unidentified, quality: monitored }, instanceId, run),
			monitored ? null : this.stageImages(step, resource, raw, instanceId),
		]);
		if (judgement.status === 'rejected') throw judgement.reason;
		if (early.status === 'rejected') throw early.reason;
		const judged = judgement.value;

		if (
			judged.quality !== null &&
			judged.quality < QUALITY_MIN &&
			(await step.do('reject-monitor-requests-v1', STORAGE_STEP, () =>
				withCoreDb(this.env, (db) => rejectMonitorRequests(db, target.requestId, judged.quality!)),
			))
		)
			return { outcome: 'rejected', quality: judged.quality };

		const { owned, images } = early.value ?? (await this.stageImages(step, resource, judged.resource, instanceId));
		run.images = images.length;
		const hosted: PublishedSource = {
			...withHostedImages(picturedBy(judged.resource, owned), owned.resourceId, images),
			qualityScore: judged.quality,
		};
		const persistence = await this.persist(step, target.requestId, hosted, resource, owned, instanceId, run);
		await Promise.all([this.tellApp(step, persistence.asked), this.followUp(step, instanceId, hosted, persistence)]);
		return { outcome: 'ready', resourceId: persistence.id, revision: persistence.revision };
	}

	/**
	 * Writes a link's Resource as soon as it is read, its pictures where they were published, and tells the app. Then it is
	 * judged and its pictures are hosted, and it is written once more. When any of that
	 * fails, the Resource stays as it was read.
	 */
	private async writeThenComplete(
		step: WorkflowStep,
		requestId: string,
		raw: NormalizedResource,
		identify: boolean,
		target: RunResource,
		instanceId: string,
		run: IngestRun,
	): Promise<ResourceProcessingOutput> {
		const owned = await this.claimImages(step, target, raw, instanceId);
		const read: PublishedSource = { ...withSourceImages(picturedBy(raw, owned)), qualityScore: null };
		const written = await this.persist(step, requestId, read, target, owned, instanceId, run);
		const told = this.tellApp(step, written.asked);
		if (written.outcome === 'kept') {
			await Promise.all([told, this.followUp(step, instanceId, read, written)]);
			return { outcome: 'ready', resourceId: written.id, revision: written.revision };
		}
		let source = read;
		let derivable: Derivable = written;
		try {
			const [judged, images] = await Promise.all([
				this.judge(step, raw, { identify }, instanceId, run),
				this.hostImages(step, owned, raw, instanceId),
			]);
			run.images = images.length;
			const complete = { ...withHostedImages(picturedBy(judged.resource, owned), owned.resourceId, images), qualityScore: null };
			const completed = await step.do('complete-resource-v1', STORAGE_STEP, () =>
				withCoreDb(this.env, (db) => completeResource(db, complete, written.id, written.revision)),
			);
			source = complete;
			// The same text is derived from as the first write opened it.
			if (completed.revision !== written.revision) derivable = completed;
		} catch (error) {
			console.error({ tag: 'WORKFLOW', msg: 'Resource stays as it was read', resource_id: written.id, error: errorMessage(error) });
		}
		await Promise.all([told, this.followUp(step, instanceId, source, derivable)]);
		return { outcome: 'ready', resourceId: written.id, revision: derivable.revision };
	}

	private async judge(
		step: WorkflowStep,
		raw: NormalizedResource,
		options: { identify: boolean; quality?: boolean },
		instanceId: string,
		run: IngestRun,
	) {
		const judged = await stageJudge(this.env, step, raw, options, instanceId);
		const { resource, quality, boilerplateAsked, boilerplateRemoved } = judged;
		Object.assign(run, {
			resourceKind: resource.kind,
			resourcePlatform: resource.resourcePlatform,
			contentSource: resource.contentSource,
			chars: stringifyMarkdown(resource.tree).length,
			quality,
			boilerplateAsked,
			boilerplateRemoved,
		});
		return judged;
	}

	/** What this run acquires: the link asked for, or what the Resource is read from again. */
	private async loadInput(target: ResourceProcessingTarget, step: WorkflowStep): Promise<AcquisitionInput> {
		switch (target.kind) {
			case 'draft':
				return { kind: 'url', url: target.url, ...(target.sourceHints ? { sourceHints: target.sourceHints } : {}) };
			case 'reacquire':
				return step.do('load-resource-reacquisition-source-v8', STORAGE_STEP, () =>
					withCoreDb(this.env, (db) => loadReacquisitionSource(db, target.resourceId, target.lang)),
				);
		}
	}

	/** The Resource a run reads for: the one read again, or for a link the new id it was started with. */
	private runResource(target: ResourceProcessingTarget): RunResource {
		switch (target.kind) {
			case 'reacquire':
				return {
					id: target.resourceId,
					resolves: false,
					...(target.force ? { force: true } : {}),
					...(target.rederive ? { rederive: true } : {}),
				};
			case 'draft':
				return { id: target.newResourceId, resolves: true };
		}
	}

	/** Claims the image owner ID (with saga rollback for fresh IDs) and hosts the Resource's images under it. */
	private async stageImages(step: WorkflowStep, run: RunResource, resource: NormalizedResource, instanceId: string) {
		const owned = await this.claimImages(step, run, resource, instanceId);
		return { owned, images: await this.hostImages(step, owned, resource, instanceId) };
	}

	private claimImages(step: WorkflowStep, run: RunResource, resource: NormalizedResource, instanceId: string) {
		return step.do('claim-image-owner-v2', STORAGE_STEP, () => withCoreDb(this.env, (db) => claimImageOwner(db, run, resource)), {
			rollback: ({ output }) => rollbackFreshImages(this.env, output, instanceId),
			rollbackConfig: STORAGE_STEP,
		});
	}

	private hostImages(step: WorkflowStep, owned: ImageOwnerClaim, resource: NormalizedResource, instanceId: string) {
		const sources = resourceImageSources(picturedBy(resource, owned), owned.resourceId);
		return stageResourceImages(this.env, step, instanceId, sources, owned.fresh ? owned.resourceId : null);
	}

	/** Tells the app its requests are there to be filed; one it misses, its own sweep finds. */
	private async tellApp(step: WorkflowStep, asked: readonly string[]) {
		if (!asked.length) return;
		await step
			.do('tell-requests-fulfilled-v1', STORAGE_STEP, async () => {
				await this.env.EVENTS?.requestsFulfilled([...asked]);
			})
			.catch((error: unknown) => console.error({ tag: 'WORKFLOW', msg: 'App was not told', error: errorMessage(error) }));
	}

	/** Commits the Resource and drops fresh images if a concurrent run won under a different Resource ID. */
	private async persist(
		step: WorkflowStep,
		requestId: string,
		hosted: PublishedSource,
		target: RunResource,
		owned: ImageOwnerClaim,
		instanceId: string,
		run: IngestRun,
	) {
		const persistence = await step.do('persist-resolved-resource-v17', STORAGE_STEP, () =>
			withCoreDb(this.env, async (db) => {
				const committed = await persistResolvedResource(db, hosted, target, requestId, instanceId);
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
	private async followUp(step: WorkflowStep, instanceId: string, hosted: PublishedSource, persistence: Derivable) {
		const { id: resourceId, revision } = persistence;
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
				name: 'search-sync',
				when: true,
				run: () =>
					step.do('enqueue-resolved-ai-search-sync-v3', STORAGE_STEP, async () => {
						await this.env.RESOURCE_SEARCH_SYNC_QUEUE.sendBatch([{ body: { resourceId } }]);
					}),
			},
			{
				name: 'translations',
				when: persistence.translations.length > 0,
				run: () => step.do('start-resource-translations-v2', STORAGE_STEP, () => startAutomaticTranslations(persistence.translations)),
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
