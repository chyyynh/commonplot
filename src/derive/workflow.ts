// Derivations of a written original — its entities and its content translations (with translated title and excerpt).
// Each is a row in resource_derivations, so a failure leaves the Resource published and a later run derives it again.
// Pending rows carry a `retry_at` lease; if a run dies without settling, the sweep re-claims it once the lease expires.
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { ContentTranslationLang } from '../contracts/languages';
import { excerptOf } from '../contracts/markdown';
import { coreExports, createInstances } from '../exports.ts';
import { AI_STEP } from '../lib/ai-model';
import { errorMessage, namedErrorMessage } from '../lib/response';
import { STORAGE_STEP, stepJson } from '../lib/workflow-step';
import { withCoreDb } from '../store/db';
import {
	claimDueDerivations,
	claimEntities,
	claimPendingTranslations,
	claimTranslation,
	completeEntities,
	completeTranslation,
	type Derivation,
	type DerivationRun,
	type DerivationSource,
	failDerivation,
	loadDerivationSource,
	loadResourceTranslationInput,
} from '../store/derivations';
import { extractResourceEntities } from './entities';
import { failureReason, translateContent } from './translation';

/** What this Workflow derives itself; translations run in their own. */
type DirectDerivation = Exclude<Derivation, { kind: 'translation' }>;

/**
 * Derives entities for `revision`; true when it wrote something. A failure is recorded, not thrown.
 */
export async function deriveResource(
	env: CoreEnv,
	step: WorkflowStep,
	resourceId: string,
	revision: number,
	source: DerivationSource,
	derivation: DirectDerivation,
	processingId: string,
): Promise<boolean> {
	const { kind, lang } = derivation;
	try {
		const entities = await step.do('derive-entities-v1', AI_STEP, () => extractResourceEntities(source, env, processingId));
		return await step.do('persist-derived-entities-v1', STORAGE_STEP, () =>
			withCoreDb(env, (db) => completeEntities(db, resourceId, revision, entities)),
		);
	} catch (error) {
		const message = namedErrorMessage(error);
		console.error({
			tag: 'DERIVATION',
			msg: 'Derivation failed',
			kind,
			lang,
			resource_id: resourceId,
			run_id: processingId,
			error: message,
		});
		await step.do(`record-failed-${kind}${lang && `-${lang}`}-v1`, STORAGE_STEP, () =>
			withCoreDb(env, (db) => failDerivation(db, resourceId, derivation, revision, message)),
		);
		return false;
	}
}

type ResourceDerivationPayload = Derivation & { resourceId: string; revision: number };

/** Deterministic Workflow instance for a claimed attempt, so starting the same claim twice is a no-op. */
function derivationInstance({ resourceId, revision, attempts, ...derivation }: DerivationRun) {
	return {
		id: `rd-${resourceId}-${derivation.kind}${derivation.lang ? `-${derivation.lang}` : ''}-r${revision}-a${attempts}`,
		params: { resourceId, revision, ...(derivation as Derivation) } satisfies ResourceDerivationPayload,
	};
}

/** A run of one derivation: a translation, or entities the acquisition that wrote the original did not settle. */
export class ResourceDerivationWorkflow extends WorkflowEntrypoint<CoreEnv, ResourceDerivationPayload> {
	async run(event: WorkflowEvent<ResourceDerivationPayload>, step: WorkflowStep) {
		const { resourceId, revision, ...derivation } = event.payload;
		const runId = event.instanceId;
		if (derivation.kind === 'translation')
			return {
				status: (await translateResource(this.env, step, resourceId, revision, derivation.lang)) ? 'written' : 'unchanged',
			};
		// A failed load is recorded too: this run would never load again, and the sweep starts the next.
		const source = await step
			.do('load-derivation-source-v2', STORAGE_STEP, () => withCoreDb(this.env, (db) => loadDerivationSource(db, resourceId, revision)))
			.catch(async (error: unknown) => {
				const message = namedErrorMessage(error);
				await step.do('record-failed-load-v1', STORAGE_STEP, () =>
					withCoreDb(this.env, (db) => failDerivation(db, resourceId, derivation, revision, message)),
				);
				return undefined;
			});
		if (source === undefined) return { status: 'unchanged' as const };
		if (!source) return { status: 'superseded' as const };
		if (!(await deriveResource(this.env, step, resourceId, revision, source, derivation, runId))) return { status: 'unchanged' as const };
		return { status: 'written' as const };
	}
}

/** Starts a run that derives a Resource's entities again from its stored text; its id, or null when one already runs. */
export async function rederiveEntities(env: CoreEnv, resourceId: string) {
	const run = await withCoreDb(env, (db) => claimEntities(db, resourceId));
	if (!run) return null;
	const instance = derivationInstance(run);
	await createInstances(coreExports.ResourceDerivationWorkflow, [instance]);
	return instance.id;
}

const DERIVATION_SWEEP_BATCH = 300;

/** Cron sweep: leases each due derivation (failed, queued, or whose previous lease expired) and starts its run. */
export async function sweepDerivations(db: NodePgDatabase): Promise<void> {
	const due = await claimDueDerivations(db, DERIVATION_SWEEP_BATCH);
	if (!due.length) return;
	await createInstances(coreExports.ResourceDerivationWorkflow, due.map(derivationInstance));
	console.info({ tag: 'DERIVATION', msg: 'Derivation sweep', started: due.length });
}

/** Leases and starts every due content translation for `resourceId` in one query and one Workflow batch. */
export async function admitPendingTranslations(db: NodePgDatabase, resourceId: string, automaticLangs: readonly ContentTranslationLang[]) {
	const claimed = await claimPendingTranslations(db, resourceId, automaticLangs);
	if (!claimed.length) return 0;
	await createInstances(coreExports.ResourceDerivationWorkflow, claimed.map(derivationInstance));
	return claimed.length;
}

/** A reader's request for a stored Resource's content in `lang`; the app Worker bills it when `admitted`. */
export async function requestContentTranslation(env: CoreEnv, resourceId: string, lang: ContentTranslationLang) {
	const started = performance.now();
	return withCoreDb(env, async (db) => {
		const result = await claimTranslation(db, resourceId, lang);
		if (result.status !== 'running' || !result.admitted) return result;
		const claimedAt = performance.now();
		await createInstances(coreExports.ResourceDerivationWorkflow, [derivationInstance(result.run)]);
		console.info({
			tag: 'RESOURCE_TRANSLATION',
			event: 'translation_admitted',
			resource_id: resourceId,
			claim_ms: Math.round(claimedAt - started),
			create_ms: Math.round(performance.now() - claimedAt),
		});
		return { status: 'running' as const, admitted: true };
	});
}

/** Translates `revision` (title and body) into `lang` and stores it; true when it wrote a translation. */
async function translateResource(env: CoreEnv, step: WorkflowStep, resourceId: string, revision: number, lang: ContentTranslationLang) {
	const end = (outcome: 'skipped' | 'superseded', reason: string) => {
		console.info({ tag: 'RESOURCE_TRANSLATION', event: 'translation_outcome', outcome, reason, resource_id: resourceId, lang });
		return false;
	};
	const settle = (outcome: 'skipped', reason: string) =>
		step
			.do(`settle-open-translation-${lang.toLowerCase()}-v3`, STORAGE_STEP, () =>
				withCoreDb(env, (db) => completeTranslation(db, resourceId, revision, lang)),
			)
			.then(() => end(outcome, reason));
	try {
		const resource = await stepJson(step, `load-resource-translation-input-${lang}-v9`, STORAGE_STEP, () =>
			withCoreDb(env, (db) => loadResourceTranslationInput(db, resourceId, revision, lang)),
		);
		if (!resource) return end('superseded', 'superseded');
		if (!resource.tree?.children.length) return await settle('skipped', 'unneeded');
		const translation = await translateContent({ ...resource, tree: resource.tree }, lang, env, step);
		if (!translation) return await settle('skipped', 'empty');
		const persisted = await step.do(`persist-${lang.toLowerCase()}-translation-v5`, STORAGE_STEP, async () =>
			withCoreDb(env, (db) =>
				completeTranslation(db, resourceId, revision, lang, { ...translation, excerpt: excerptOf(translation.tree) }),
			),
		);
		if (!persisted) return end('superseded', 'persist-superseded');
		console.info({
			tag: 'RESOURCE_TRANSLATION',
			event: 'translation_outcome',
			outcome: 'persisted',
			resource_id: resourceId,
			lang,
		});
		await step
			.do('enqueue-translated-ai-search-sync-v1', STORAGE_STEP, async () => {
				await env.RESOURCE_SEARCH_SYNC_QUEUE.send({ resourceId });
			})
			.catch((error: unknown) => {
				console.error({ tag: 'RESOURCE_TRANSLATION', event: 'followup_dispatch_failed', error, resource_id: resourceId });
			});
		return true;
	} catch (error) {
		console.error({
			tag: 'RESOURCE_TRANSLATION',
			event: 'translation_outcome',
			outcome: 'failed',
			reason: failureReason(error),
			error: errorMessage(error),
			resource_id: resourceId,
			lang,
		});
		await step.do(`fail-open-translation-${lang.toLowerCase()}-v2`, STORAGE_STEP, () =>
			withCoreDb(env, (db) => failDerivation(db, resourceId, { kind: 'translation', lang }, revision, failureReason(error))),
		);
		return false;
	}
}
