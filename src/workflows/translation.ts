// A Resource's content translation into one language: admission (automatic ones at write time, reader requests, the
// derivation sweep) and the run that loads, translates and stores it, inside the derivation Workflow. Titles are not
// translated here: each summary language's card carries its own. The translating itself is services/translation, which
// knows nothing of Resources.
import type { WorkflowStep } from 'cloudflare:workers';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { ContentTranslationLang } from '../contracts/languages';
import { coreExports, createInstances } from '../exports.ts';
import { errorMessage } from '../services/response';
import { failureReason, translateContent } from '../services/translation';
import { STORAGE_STEP, stepJson } from '../services/workflow-step';
import { withCoreDb } from '../store/db';
import { failDerivation, settleDerivation } from '../store/derivations';
import {
	claimPendingTranslations,
	claimTranslation,
	loadResourceTranslationInput,
	loadTranslationCandidate,
	persistMachineTranslation,
} from '../store/translations';
import { derivationInstance } from './derivation';

// Admission: a translation's row is the job, and whoever claims it starts its next attempt. Write time, a reader and
// the sweep all claim the same row, so a translation runs once however many ask.

/** Claims and starts the translation; true when this call started it, false when it is done or already on its way. */
export async function admitTranslation(db: NodePgDatabase, resourceId: string, textHash: string, lang: ContentTranslationLang) {
	const started = performance.now();
	const runId = await claimTranslation(db, resourceId, textHash, lang);
	const claimed = performance.now();
	if (runId === null) return false;
	// Failing here leaves the run named but not started; the sweep finds it absent and starts it.
	await createInstances(coreExports.ResourceDerivationWorkflow, [
		derivationInstance({ resourceId, inputHash: textHash, kind: 'translation', lang, runId }),
	]);
	console.info({
		tag: 'RESOURCE_TRANSLATION',
		event: 'translation_admitted',
		resource_id: resourceId,
		claim_ms: Math.round(claimed - started),
		create_ms: Math.round(performance.now() - claimed),
	});
	return true;
}

/** Claims and starts every due content translation for `resourceId` in one query and one Workflow batch. */
export async function admitPendingTranslations(db: NodePgDatabase, resourceId: string, automaticLangs: readonly ContentTranslationLang[]) {
	const claimed = await claimPendingTranslations(db, resourceId, automaticLangs);
	if (!claimed.length) return 0;
	await createInstances(
		coreExports.ResourceDerivationWorkflow,
		claimed.map(({ lang, inputHash, runId }) => derivationInstance({ resourceId, inputHash, kind: 'translation', lang, runId })),
	);
	return claimed.length;
}

/**
 * A reader's request for a stored Resource's content in `lang`; the app Worker bills it when `admitted`. */
export async function requestContentTranslation(env: CoreEnv, resourceId: string, lang: ContentTranslationLang) {
	const started = performance.now();
	return withCoreDb(env, async (db) => {
		const candidate = await loadTranslationCandidate(db, resourceId, lang);
		// The first query also opens the connection.
		console.info({
			tag: 'RESOURCE_TRANSLATION',
			event: 'translation_request_read',
			resource_id: resourceId,
			candidate_ms: Math.round(performance.now() - started),
		});
		if (!candidate || candidate.state === 'none') return { status: 'unavailable' as const };
		if (candidate.state === 'ready') return { status: 'complete' as const };
		return { status: 'running' as const, admitted: await admitTranslation(db, resourceId, candidate.textHash, lang) };
	});
}

// The run

/**
 * Run `runId` translates the text `inputHash` names into `lang` and stores it; true when it wrote a translation. A
 * failure is recorded on its row, whose next run the sweep starts.
 */
export async function translateResource(
	env: CoreEnv,
	step: WorkflowStep,
	resourceId: string,
	inputHash: string,
	lang: ContentTranslationLang,
	runId: string,
) {
	// Every run that publishes nothing ends here.
	const end = (outcome: 'skipped' | 'superseded', reason: string) => {
		console.info({ tag: 'RESOURCE_TRANSLATION', event: 'translation_outcome', outcome, reason, resource_id: resourceId, lang });
		return false;
	};
	const settle = (outcome: 'skipped', reason: string) =>
		step
			.do(`settle-open-translation-${lang.toLowerCase()}-v3`, STORAGE_STEP, () =>
				withCoreDb(env, (db) => settleDerivation(db, resourceId, { kind: 'translation', lang }, runId)),
			)
			.then(() => end(outcome, reason));
	try {
		const resource = await stepJson(step, `load-resource-translation-input-${lang}-v8`, STORAGE_STEP, () =>
			withCoreDb(env, (db) => loadResourceTranslationInput(db, resourceId, inputHash, lang)),
		);
		// Deleted, replaced by another text, or no longer translatable.
		if (!resource) return end('superseded', 'superseded');
		if (!resource.tree?.children.length) return await settle('skipped', 'unneeded');
		const translation = await translateContent({ ...resource, tree: resource.tree }, lang, env, step);
		if (!translation) return await settle('skipped', 'empty');
		const persisted = await step.do(`persist-${lang.toLowerCase()}-translation-v4`, STORAGE_STEP, async () =>
			withCoreDb(env, (db) => persistMachineTranslation(db, resourceId, lang, runId, translation)),
		);
		if (!persisted) return end('superseded', 'persist-superseded');
		console.info({
			tag: 'RESOURCE_TRANSLATION',
			event: 'translation_outcome',
			outcome: 'persisted',
			resource_id: resourceId,
			lang,
		});
		// The translation is published, so a lost index handoff is logged rather than failing it.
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
			withCoreDb(env, (db) => failDerivation(db, resourceId, { kind: 'translation', lang }, runId, failureReason(error))),
		);
		return false;
	}
}
