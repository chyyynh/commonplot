import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import { sql } from 'drizzle-orm';
import { stageResourceAcquisition } from '../adapters/acquire';
import type { AcquisitionInput } from '../contracts/acquired-resource';
import { keyImageOwner, resourceImageOwner, resourceImageSources, withHostedImages } from '../contracts/image-mapping';
import { CONTENT_TRANSLATION_LANGS } from '../contracts/languages';
import { stringifyMarkdown } from '../contracts/markdown';
import { ResourceProcessingTargetSchema, type ResourceProcessingTarget } from '../contracts/processing-target';
import { MONITOR_QUALITY_MIN } from '../contracts/quality';
import { creatorName, type ResourceKind } from '../contracts/resource-kinds';
import { blobKey } from '../contracts/storage-keys';
import { stageBoilerplate } from '../judge/boilerplate';
import { stageLanguage } from '../judge/language';
import { stageQuality } from '../judge/quality';
import { deleteOwnedImages, pruneOwnedImages, stageResourceImages } from '../services/image-rehosting';
import { errorMessage, namedErrorMessage } from '../services/response';
import { STORAGE_STEP, timedStep } from '../services/workflow-step';
import { withCoreDb } from '../store/db';
import { failRequests, judgeMonitorRequests } from '../store/requests';
import {
	claimAcquisitionFence,
	claimImageOwner,
	loadShownImages,
	loadReacquisitionSource,
	persistResolvedResource,
	type ResourcePersistenceTarget,
} from '../store/resources';
import { loadTranslationCandidate } from '../store/translations';
import { enqueueMonitorDrafts } from './admission';
import { deriveResource } from './derivation';
import { stagePaperPage } from './paper-page';
import { stageResourceReferences } from './references';
import { admitRequests } from './requests';
import { admitTranslation } from './translation';

/** The row a run already knows it writes: the Resource it reacquires, or the file Resource of an upload it could not identify. */
function existingResource(target: ResourceProcessingTarget, kind: ResourceKind): { existingId?: string } {
	if (target.kind === 'reacquire') return { existingId: target.resourceId };
	return target.kind === 'storedBlob' && kind !== 'paper' ? { existingId: target.objectId } : {};
}

/** A cold PDF container, then one render; it is tried twice, and the paper stays a text card if both fail. */
const PAPER_PAGE_STEP = { retries: { limit: 1, delay: '30 seconds', backoff: 'constant' }, timeout: '5 minutes' } as const;

/** The published Resource, or a run a newer attempt replaced. */
type ResourceProcessingOutput =
	| { outcome: 'ready'; resourceId: string; textHash: string }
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
};

/**
 * Where this run executed and how far that is from the database: the colo Cloudflare reports for an outbound request,
 * and one query's round trip on an open connection. Each is null when it cannot be read; the log line never waits long.
 */
async function measurePlacement(env: CoreEnv): Promise<{ colo: string | null; db_rtt_ms: number | null }> {
	const [colo, rtt] = await Promise.allSettled([
		fetch('https://www.cloudflare.com/cdn-cgi/trace', { signal: AbortSignal.timeout(2_000) })
			.then((response) => response.text())
			.then((text) => /^colo=(\w+)$/m.exec(text)?.[1] ?? null),
		withCoreDb(env, async (db) => {
			// The first query opens the connection; the second is one round trip.
			await db.execute(sql`SELECT 1`);
			const startedAt = performance.now();
			await db.execute(sql`SELECT 1`);
			return Math.round(performance.now() - startedAt);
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
				const placement = await measurePlacement(this.env);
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
		const input = await this.loadInput(target, instanceId, step);
		if (!input) return { outcome: 'superseded' };
		// An uploaded PDF identified as a paper publishes that paper, read from the upload.
		const cleaned = await stageBoilerplate(this.env, step, await stageResourceAcquisition(this.env, step, input, instanceId), instanceId);
		// What a site adds to an article's page is gone before anything reads the article: its language, quality, images, links and cards.
		const acquired = cleaned.resource;
		// Images are kept for the Resource they belong to, so its id is settled before any is hosted.
		const hostImages = async () => {
			const owner = await step.do('claim-image-owner-v1', STORAGE_STEP, () =>
				withCoreDb(this.env, (db) => claimImageOwner(db, existingResource(target, acquired.kind), acquired)),
			);
			// A site's default card is no page's own picture: it is not hosted.
			const pictured = owner.siteDefaultPreview ? { ...acquired, previewImageUrl: null } : acquired;
			const images = await stageResourceImages(this.env, step, instanceId, resourceImageSources(pictured, owner.resourceId));
			return { ...owner, images };
		};
		// A monitor's entry is judged before its images are hosted, so a rejected one stores none. Whoever else asked chose it
		// already: its images are hosted while its language is identified.
		const [originalLang, earlyImages] = await Promise.all([
			stageLanguage(this.env, step, acquired, instanceId),
			target.requester === 'monitor' ? null : hostImages(),
		]);
		const resource = { ...acquired, originalLang };
		const quality = target.requester === 'monitor' ? await stageQuality(this.env, step, resource, instanceId) : null;
		Object.assign(run, {
			resourceKind: resource.kind,
			resourcePlatform: resource.resourcePlatform,
			contentSource: resource.contentSource,
			chars: stringifyMarkdown(resource.tree).length,
			quality,
			boilerplateAsked: cleaned.asked,
			boilerplateRemoved: cleaned.removed,
		});
		if (quality !== null && (await this.rejectForMonitors(target, step, resource.subjectUrl, quality)))
			return { outcome: 'rejected', quality };
		const owned = earlyImages ?? (await hostImages());
		const persistenceTarget = await this.persistenceTarget(target, step, resource.kind, owned.resourceId);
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
		const persistence = await step.do('persist-resolved-resource-v10', STORAGE_STEP, async () => ({
			...(await withCoreDb(this.env, (db) =>
				persistResolvedResource(
					db,
					hosted,
					persistenceTarget,
					target.requestId,
					instanceId,
					async (contentHash) => (await this.env.R2.head(blobKey(contentHash))) !== null,
				),
			)),
			// Read in the step, so a replayed run reports when the write landed rather than when it replayed.
			writtenAt: Date.now(),
		}));
		if (persistence.outcome === 'superseded') return { outcome: 'superseded' };
		// Another run wrote this Resource under its own id first, and this one's original was kept out: the images it
		// hosted under the id it chose belong to no row.
		if (owned.fresh && persistence.id !== owned.resourceId && persistence.outcome === 'kept')
			await step.do('drop-unowned-images-v1', async () => ({ deleted: await deleteOwnedImages(this.env.IMAGES, owned.resourceId) }));
		run.writtenAt = persistence.writtenAt;
		await this.followUp(step, instanceId, hosted, persistence);
		console.info({ tag: 'WORKFLOW', msg: 'Completed', resource_id: persistence.id, target_kind: target.kind });
		return { outcome: 'ready', resourceId: persistence.id, textHash: persistence.textHash };
	}

	/**
	 * What this run acquires; null when a newer attempt of the same upload replaced it. The stored side of a reacquisition
	 * is read here, so adapters never touch the database; Web describes the upload.
	 */
	private async loadInput(target: ResourceProcessingTarget, instanceId: string, step: WorkflowStep): Promise<AcquisitionInput | null> {
		switch (target.kind) {
			case 'draft':
				return { kind: 'url', url: target.url, ...(target.sourceHints ? { sourceHints: target.sourceHints } : {}) };
			case 'reacquire': {
				return step.do('load-resource-reacquisition-source-v4', STORAGE_STEP, async () =>
					withCoreDb(this.env, (db) => loadReacquisitionSource(db, target.resourceId)),
				);
			}
			case 'storedBlob': {
				// Web owns the upload: it confirms this attempt and describes the bytes. Core only rechecks, when it commits, that the object is still ready.
				const upload = await step.do('start-owned-pdf-attempt-v2', async () => {
					const verified = await this.env.APP.verifyStoredBlobProcessing(target.objectId, instanceId);
					return verified && { contentHash: verified.contentHash, fileName: verified.fileName };
				});
				if (upload) return { kind: 'storedPdf', objectId: target.objectId, pdf: upload };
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
	private async persistenceTarget(
		target: ResourceProcessingTarget,
		step: WorkflowStep,
		kind: ResourceKind,
		newId: string,
	): Promise<ResourcePersistenceTarget> {
		switch (target.kind) {
			case 'draft':
				return { kind: 'draft', id: newId };
			case 'reacquire':
				return {
					kind: 'existing',
					resourceId: target.resourceId,
					fence: await step.do('claim-acquisition-fence-v1', STORAGE_STEP, async () =>
						withCoreDb(this.env, (db) => claimAcquisitionFence(db, target.resourceId)),
					),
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
		const { id: resourceId, subjectResourceId, textHash, carriers, imports } = persistence;
		const written = persistence.outcome === 'written';
		const derivations = persistence.derivations.map((derivation) => ({
			derivation,
			done: deriveResource(
				this.env,
				step,
				resourceId,
				textHash,
				{
					...hosted,
					content: stringifyMarkdown(hosted.tree),
					description: hosted.summary,
					byline: hosted.creators.map(creatorName),
				},
				derivation,
				instanceId,
			),
		}));
		const summary = (lang?: string) =>
			Promise.all(
				derivations.flatMap(({ derivation, done }) => (derivation.kind === 'summary' && (!lang || derivation.lang === lang) ? [done] : [])),
			);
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
			// Each waits for its language's card, whose title and summary it reads for the names to keep.
			...CONTENT_TRANSLATION_LANGS.map((lang) => ({
				name: `translation-${lang}`,
				when: true,
				run: async () => {
					await summary(lang);
					await step.do(`start-resource-translation-${lang.toLowerCase()}-v1`, STORAGE_STEP, () =>
						withCoreDb(this.env, async (db) => {
							const candidate = await loadTranslationCandidate(db, resourceId, lang);
							return candidate && (candidate.automatic || candidate.inputHash === candidate.textHash)
								? admitTranslation(db, resourceId, candidate.textHash, lang)
								: false;
						}),
					);
				},
			})),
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
									parentTextHash: textHash,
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
				// An acquisition that replaced a preview, a picture or an avatar leaves the old one with its owner.
				name: 'prune-images',
				when: written,
				run: () =>
					step.do('prune-replaced-images-v1', STORAGE_STEP, async () => {
						const { shown, accounts } = await withCoreDb(this.env, (db) => loadShownImages(db, resourceId));
						const owners = [
							{ creator: resourceImageOwner(resourceId).creator, shown },
							...accounts.map(({ scheme, value, avatar }) => ({
								creator: keyImageOwner(scheme, value).creator,
								shown: avatar ? [avatar] : [],
							})),
						];
						let deleted = 0;
						for (const owner of owners) deleted += await pruneOwnedImages(this.env.IMAGES, owner.creator, new Set(owner.shown));
						return { deleted };
					}),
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
