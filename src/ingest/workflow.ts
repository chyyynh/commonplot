import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import { sql } from 'drizzle-orm';
import { stageResourceAcquisition } from '../acquire';
import { stagePaperPage } from '../acquire/paper/pdf';
import { stageResourceReferences } from '../acquire/paper/references';
import type { AcquisitionInput } from '../acquire/types';
import { resourceImageSources, withHostedImages } from '../contracts/image-mapping';
import { AUTOMATIC_TRANSLATION_LANGS } from '../contracts/languages';
import { stringifyMarkdown } from '../contracts/markdown';
import { ResourceProcessingTargetSchema, type ResourceProcessingTarget } from '../contracts/processing-target';
import type { ResourceKind } from '../contracts/resource-kinds';
import { isTranslatable } from '../contracts/resource-language';
import { blobKey } from '../contracts/storage-keys';
import { admitPendingTranslations, deriveResource } from '../derive/workflow';
import { stageBoilerplate } from '../judge/boilerplate';
import { stageLanguage } from '../judge/language';
import { stageQuality } from '../judge/quality';
import { MONITOR_QUALITY_MIN } from '../judge/quality-criteria';
import { deleteOwnedImages, stageResourceImages } from '../lib/image-rehosting';
import { errorMessage, namedErrorMessage } from '../lib/response';
import { STORAGE_STEP, timedStep } from '../lib/workflow-step';
import { withCoreDb } from '../store/db';
import { failRequests, judgeMonitorRequests } from '../store/requests';
import {
	claimAcquisitionFence,
	claimImageOwner,
	loadReacquisitionSource,
	persistResolvedResource,
	type ResourcePersistenceTarget,
} from '../store/resources';
import { admitRequests, enqueueMonitorDrafts } from './requests';

/** The row a run already knows it writes: the Resource it reacquires, or the file Resource of an upload it could not identify. */
function existingResource(target: ResourceProcessingTarget, kind: ResourceKind): { existingId?: string } {
	if (target.kind === 'reacquire') return { existingId: target.resourceId };
	return target.kind === 'storedBlob' && kind !== 'paper' ? { existingId: target.objectId } : {};
}

/** A cold PDF container, then one render; it is tried twice, and the paper stays a text card if both fail. */
const PAPER_PAGE_STEP = { retries: { limit: 1, delay: '30 seconds', backoff: 'constant' }, timeout: '5 minutes' } as const;

/** The published Resource, or a run a newer attempt replaced. */
type ResourceProcessingOutput =
	| { outcome: 'ready'; resourceId: string; revision: number }
	| { outcome: 'superseded' }
	| { outcome: 'rejected'; quality: number };

/** What the persistence step commits, and the acquired Resource its follow-ups read. */
type Persistence = Exclude<Awaited<ReturnType<typeof persistResolvedResource>>, { outcome: 'superseded' }>;
type PublishedSource = Parameters<typeof persistResolvedResource>[1];

/** What a run's `ingest_run` log line reports beside its step timings; the weekly ingest review reads these lines. */
type IngestRun = {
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
async function measureDbRtt(db: Parameters<Parameters<typeof withCoreDb>[1]>[0]): Promise<number> {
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

export class ResourceProcessingV2Workflow extends WorkflowEntrypoint<CoreEnv, ResourceProcessingTarget> {
	async run(event: WorkflowEvent<ResourceProcessingTarget>, step: WorkflowStep): Promise<ResourceProcessingOutput> {
		const target = ResourceProcessingTargetSchema.parse(event.payload);
		const timings: Record<string, number> = {};
		const run: IngestRun = {};
		const record = (outcome: string, error?: string) =>
			step.do('record-ingest-run-v1', async () => {
				const placement = await measurePlacement(this.env, run.dbRttMs);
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
		try {
			const output = await this.process(target, event.instanceId, timedStep(step, timings), run);
			await record(output.outcome);
			return output;
		} catch (error) {
			// Every request waiting on this acquisition settles with it, so none waits for a workflow that ended.
			const message = namedErrorMessage(error);
			await step.do('fail-resource-requests-v1', STORAGE_STEP, () =>
				withCoreDb(this.env, (db) => failRequests(db, target.requestId, message)),
			);
			await record('failed', message);
			throw error;
		}
	}

	private async process(
		target: ResourceProcessingTarget,
		instanceId: string,
		step: WorkflowStep,
		run: IngestRun,
	): Promise<ResourceProcessingOutput> {
		const loaded = await this.loadInput(target, instanceId, step);
		if (!loaded) return { outcome: 'superseded' };
		// An uploaded PDF identified as a paper publishes that paper, read from the upload.
		const raw = await stageResourceAcquisition(this.env, step, loaded.input, instanceId);
		// Images are kept for the Resource they belong to, so its id is settled before any is hosted.
		// Boilerplate removal never drops blocks containing images, so image hosting can overlap with it.
		const hostImages = async (source: typeof raw) => {
			const owner = await step.do('claim-image-owner-v1', STORAGE_STEP, () =>
				withCoreDb(this.env, (db) => claimImageOwner(db, existingResource(target, source.kind), source)),
			);
			// A site's default card is no page's own picture: it is not hosted.
			const pictured = owner.siteDefaultPreview ? { ...source, previewImageUrl: null } : source;
			const images = await stageResourceImages(this.env, step, instanceId, resourceImageSources(pictured, owner.resourceId));
			return { ...owner, images };
		};
		// A monitor entry cleans boilerplate first, then runs language + quality in parallel before hosting images so a
		// rejected entry stores none. Non-monitor requests already chose the Resource: clean, detect language, and host
		// images all in parallel.
		let cleaned: Awaited<ReturnType<typeof stageBoilerplate<typeof raw>>>;
		let originalLang: string;
		let quality: number | null;
		let earlyImages: Awaited<ReturnType<typeof hostImages>> | null = null;
		if (target.requester === 'monitor') {
			cleaned = await stageBoilerplate(this.env, step, raw, instanceId);
			[originalLang, quality] = await Promise.all([
				stageLanguage(this.env, step, cleaned.resource, instanceId),
				stageQuality(this.env, step, cleaned.resource, instanceId),
			]);
		} else {
			[cleaned, originalLang, earlyImages] = await Promise.all([
				stageBoilerplate(this.env, step, raw, instanceId),
				stageLanguage(this.env, step, raw, instanceId),
				hostImages(raw),
			]);
			quality = null;
		}
		const resource = { ...cleaned.resource, originalLang };
		Object.assign(run, {
			resourceKind: resource.kind,
			resourcePlatform: resource.resourcePlatform,
			contentSource: resource.contentSource,
			chars: stringifyMarkdown(resource.tree).length,
			quality,
			boilerplateAsked: cleaned.asked,
			boilerplateRemoved: cleaned.removed,
		});
		// Only entries below the threshold can be rejected; accepted ones record their score when fulfilled.
		if (quality !== null && quality < MONITOR_QUALITY_MIN && (await this.rejectForMonitors(target, step, resource.subjectUrl, quality)))
			return { outcome: 'rejected', quality };
		const owned = earlyImages ?? (await hostImages(resource));
		const persistenceTarget = this.persistenceTarget(target, resource.kind, owned.resourceId, loaded.fence);
		console.info({
			tag: 'WORKFLOW',
			msg: 'Starting',
			resourceKind: resource.kind,
			resourcePlatform: resource.resourcePlatform,
			processing_id: instanceId,
			target_kind: target.kind,
		});
		const hosted = {
			...withHostedImages(owned.siteDefaultPreview ? { ...resource, previewImageUrl: null } : resource, owned.resourceId, owned.images),
			qualityScore: quality,
		};
		const persistence = await step.do('persist-resolved-resource-v10', STORAGE_STEP, () =>
			withCoreDb(this.env, async (db) => {
				const committed = await persistResolvedResource(
					db,
					hosted,
					persistenceTarget,
					target.requestId,
					instanceId,
					async (contentHash) => (await this.env.R2.head(blobKey(contentHash))) !== null,
				);
				// Read in the step, so a replayed run reports when the write landed and its warm DB round trip.
				return { ...committed, writtenAt: Date.now(), dbRttMs: await measureDbRtt(db).catch(() => undefined) };
			}),
		);
		run.dbRttMs = persistence.dbRttMs;
		if (persistence.outcome === 'superseded') return { outcome: 'superseded' };
		// Another run wrote this Resource under its own id first, and this one's original was kept out: the images it
		// hosted under the id it chose belong to no row.
		if (owned.fresh && persistence.id !== owned.resourceId && persistence.outcome === 'kept')
			await step.do('drop-unowned-images-v1', async () => ({ deleted: await deleteOwnedImages(this.env.IMAGES, owned.resourceId) }));
		run.writtenAt = persistence.writtenAt;
		await this.followUp(step, instanceId, hosted, persistence);
		console.info({ tag: 'WORKFLOW', msg: 'Completed', resource_id: persistence.id, target_kind: target.kind });
		return { outcome: 'ready', resourceId: persistence.id, revision: persistence.revision };
	}

	/**
	 * What this run acquires; null when a newer attempt of the same upload replaced it. The stored side of a reacquisition
	 * is read here, so adapters never touch the database; Web describes the upload.
	 */
	private async loadInput(
		target: ResourceProcessingTarget,
		instanceId: string,
		step: WorkflowStep,
	): Promise<{ input: AcquisitionInput; fence?: number } | null> {
		switch (target.kind) {
			case 'draft':
				return { input: { kind: 'url', url: target.url, ...(target.sourceHints ? { sourceHints: target.sourceHints } : {}) } };
			case 'reacquire': {
				// Claim the fencing token in the attempt's first step so an older slow resync can never beat a newer one.
				return step.do('load-resource-reacquisition-source-v5', STORAGE_STEP, () =>
					withCoreDb(this.env, async (db) => ({
						fence: await claimAcquisitionFence(db, target.resourceId),
						input: await loadReacquisitionSource(db, target.resourceId),
					})),
				);
			}
			case 'storedBlob': {
				// Web owns the upload: it confirms this attempt and describes the bytes. Core only rechecks, when it commits, that the object is still ready.
				const upload = await step.do('start-owned-pdf-attempt-v2', async () => {
					const verified = await this.env.APP.verifyStoredBlobProcessing(target.objectId, instanceId);
					return verified && { contentHash: verified.contentHash, fileName: verified.fileName };
				});
				if (upload) return { input: { kind: 'storedPdf', objectId: target.objectId, pdf: upload } };
				// A newer attempt of the same upload, or one Web gave up on, waits behind this lead or retries on its own.
				await step.do('supersede-upload-request-v1', STORAGE_STEP, () =>
					withCoreDb(this.env, (db) => failRequests(db, target.requestId, 'Superseded by a newer upload attempt', true)),
				);
				return null;
			}
		}
	}

	/**
	 * Records a monitor entry's score; true when it is kept out: an entry a reader would not save, unless someone besides
	 * monitors asked for it too. What a rejected post quotes or links may be worth reading on its own, so each monitor asks
	 * for it as an entry it found, judged by its own text.
	 */
	private async rejectForMonitors(
		target: ResourceProcessingTarget,
		step: WorkflowStep,
		subjectUrl: string | null | undefined,
		quality: number,
	) {
		const monitors = await step.do('judge-monitor-requests-v2', STORAGE_STEP, () =>
			withCoreDb(this.env, (db) => judgeMonitorRequests(db, target.requestId, quality, MONITOR_QUALITY_MIN)),
		);
		if (!monitors.length) return false;
		if (subjectUrl)
			await step.do('request-rejected-subject-v1', STORAGE_STEP, () =>
				withCoreDb(this.env, async (db) => {
					for (const monitorId of new Set(monitors)) await enqueueMonitorDrafts(db, monitorId, [{ url: subjectUrl }]);
				}),
			);
		return true;
	}

	/**
	 * Where this attempt writes. Reacquiring an existing Resource claims a fencing token, so it commits only if no newer
	 * attempt has committed first. An upload runs one attempt at a time: an identified one writes its paper, and any
	 * other writes the upload's file Resource. Web then files whichever it is, as for a link.
	 */
	private persistenceTarget(
		target: ResourceProcessingTarget,
		kind: ResourceKind,
		newId: string,
		fence?: number,
	): ResourcePersistenceTarget {
		switch (target.kind) {
			case 'draft':
				return { kind: 'draft', id: newId };
			case 'reacquire':
				return {
					kind: 'existing',
					resourceId: target.resourceId,
					fence: fence!,
					...(target.force ? { force: true } : {}),
					...(target.rederive ? { rederive: true } : {}),
				};
			case 'storedBlob':
				return kind === 'paper' ? { kind: 'draft', id: newId, uploadId: target.objectId } : { kind: 'upload', objectId: target.objectId };
		}
	}

	/**
	 * What follows a published Resource. Its card and entities are derived from what was written, and each follow-up waits
	 * only for the derivations it reads. Every one runs to completion even when another fails: the Resource is published,
	 * so a lost follow-up is logged rather than failing the import that already landed.
	 */
	private async followUp(step: WorkflowStep, instanceId: string, hosted: PublishedSource, persistence: Persistence) {
		const { id: resourceId, subjectResourceId, revision, carriers, imports } = persistence;
		const written = persistence.outcome === 'written';
		const derivations = persistence.derivations.map((derivation) => ({
			derivation,
			done: deriveResource(
				this.env,
				step,
				resourceId,
				revision,
				{
					...hosted,
					content: stringifyMarkdown(hosted.tree),
					description: hosted.summary,
					byline: hosted.creators.map((creator) => creator.literal),
				},
				derivation,
				instanceId,
			),
		}));
		const summary = () => Promise.all(derivations.flatMap(({ derivation, done }) => (derivation.kind === 'summary' ? [done] : [])));
		const subjectUrl = hosted.subjectUrl;
		const followUps: Array<{ name: string; when: boolean; run: () => Promise<unknown> }> = [
			{
				// Web files each user import that asked for this Resource where its user asked.
				name: 'save-imports',
				when: imports.length > 0,
				run: () =>
					step.do('save-imported-resources-v1', STORAGE_STEP, async () => {
						await this.env.APP.saveImportedResources(imports);
					}),
			},
			{
				// Search documents lead with the summaries. Attaching a subject rewrote its carrier's search document, and a
				// replaced upload file's goes, so those sync too.
				name: 'search-sync',
				when: true,
				run: async () => {
					await summary();
					await step.do('enqueue-resolved-ai-search-sync-v3', STORAGE_STEP, async () => {
						await this.env.RESOURCE_SEARCH_SYNC_QUEUE.sendBatch([resourceId, ...carriers].map((id) => ({ body: { resourceId: id } })));
					});
				},
			},
			// Content translates here where it does automatically, or to renew one a reader has; readers request the rest.
			// Waits for the cards so each translation reads its language's title and summary for names to keep.
			{
				name: 'translations',
				when: !written || persistence.pendingTranslations.length > 0,
				run: async () => {
					await summary();
					const automaticLangs = AUTOMATIC_TRANSLATION_LANGS.filter((lang) => isTranslatable(hosted, lang));
					await step.do('start-resource-translations-v1', STORAGE_STEP, () =>
						withCoreDb(this.env, (db) => admitPendingTranslations(db, resourceId, automaticLangs)),
					);
				},
			},
			{
				name: 'subject',
				when: !!subjectUrl && written && subjectResourceId === null,
				run: () =>
					step.do('request-subject-v1', STORAGE_STEP, async () => {
						const leads = await withCoreDb(this.env, (db) =>
							admitRequests(db, [
								{
									requester: 'subject',
									parentResourceId: resourceId,
									parentRevision: revision,
									target: {
										kind: 'draft',
										url: subjectUrl!,
										// Carrier-resolved hints only; the subject page still wins when it states its own date.
										...(hosted.publishedDate ? { sourceHints: { publishedDate: hosted.publishedDate } } : {}),
									},
								},
							]),
						);
						return leads.map(({ workflowId }) => workflowId);
					}),
			},
			{
				// Crossref fills in the citations that name no work.
				name: 'references',
				when: persistence.kind === 'paper' && written && !!hosted.references?.some(({ doi, arxivId }) => !doi && !arxivId),
				run: () => stageResourceReferences(this.env, step, resourceId),
			},
			{
				// The card of a paper or a document shows its first page, whatever image its site gave it.
				name: 'paper-page',
				when: (persistence.kind === 'paper' || persistence.kind === 'document') && written,
				run: () =>
					step.do('stage-paper-page-v1', PAPER_PAGE_STEP, async () => {
						await stagePaperPage(this.env, resourceId, { replace: false });
					}),
			},
		];
		const due = followUps.filter(({ when }) => when);
		const results = await Promise.allSettled([...due.map(({ run }) => run()), ...derivations.map(({ done }) => done)]);
		const failures = results.flatMap((result, index) =>
			result.status === 'rejected' ? [{ followUp: due[index]?.name ?? 'derivation', error: errorMessage(result.reason) }] : [],
		);
		if (failures.length) console.error({ tag: 'WORKFLOW', msg: 'Follow-up failed', resource_id: resourceId, failures });
	}
}
