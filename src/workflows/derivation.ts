// Derivations of a written original — its card in each summary language, its entities and its content translations.
// Each is a row in resource_derivations, so a failure leaves the Resource published and a later run derives it again.
// The row names the run that holds it: the acquisition that wrote the original, or an instance of the Workflow here.
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import pLimit from 'p-limit';
import { z } from 'zod';
import { type ContentTranslationLang, LANGUAGES, SCRIPT_NAMES, type SummaryLang } from '../contracts/languages';
import { RESOURCE_KINDS } from '../contracts/resource-kinds';
import { foreignWords, isTitleIn, isWrittenIn, isWrittenInOriginal } from '../contracts/resource-language';
import { coreExports, createInstances, runState } from '../exports.ts';
import { AI_STEP, CORE_TEXT_MODEL, CORE_TEXT_REASONING, generateObject } from '../services/ai-model';
import { errorMessage, namedErrorMessage } from '../services/response';
import { failureReason, translateContent } from '../services/translation';
import { STORAGE_STEP, stepJson } from '../services/workflow-step';
import { withCoreDb } from '../store/db';
import {
	claimDueDerivations,
	claimEntities,
	claimHeldDerivations,
	claimTranslations,
	completeEntities,
	completeSummary,
	completeTranslation,
	DERIVATION_RUN_PREFIX,
	type Derivation,
	type DerivationRun,
	type DerivationSource,
	type SummaryCard,
	failDerivation,
	loadDerivationSource,
	loadResourceTranslationInput,
	loadTranslationCandidate,
} from '../store/derivations';
import { extractResourceEntities } from './entities';

/** What this Workflow derives itself; translations run in their own. */
type DirectDerivation = Exclude<Derivation, { kind: 'translation' }>;

/**
 * Run `runId`, which holds the derivation, derives it from the text `inputHash` names; true when it wrote something. A
 * failure is recorded, not thrown.
 */
export async function deriveResource(
	env: CoreEnv,
	step: WorkflowStep,
	resourceId: string,
	inputHash: string,
	source: DerivationSource,
	derivation: DirectDerivation,
	runId: string,
): Promise<boolean> {
	const { kind, lang } = derivation;
	try {
		if (kind === 'summary') {
			const card = await step.do(`derive-summary-${lang}-v3`, AI_STEP, () => localizeResource(source, lang, env, runId));
			return await step.do(`persist-derived-summary-${lang}-v3`, STORAGE_STEP, () =>
				withCoreDb(env, (db) => completeSummary(db, resourceId, inputHash, runId, lang, card)),
			);
		}
		const entities = await step.do('derive-entities-v1', AI_STEP, () => extractResourceEntities(source, env, runId));
		return await step.do('persist-derived-entities-v1', STORAGE_STEP, () =>
			withCoreDb(env, (db) => completeEntities(db, resourceId, inputHash, runId, entities)),
		);
	} catch (error) {
		const message = namedErrorMessage(error);
		console.error({
			tag: 'DERIVATION',
			msg: 'Derivation failed',
			kind,
			lang,
			resource_id: resourceId,
			run_id: runId,
			error: message,
		});
		await step.do(`record-failed-${kind}${lang && `-${lang}`}-v1`, STORAGE_STEP, () =>
			withCoreDb(env, (db) => failDerivation(db, resourceId, derivation, runId, message)),
		);
		return false;
	}
}

type ResourceDerivationPayload = Derivation & { resourceId: string; inputHash: string };

/** The instance of a derivation run; its id is the run's, so a run started twice is the same instance. */
export function derivationInstance({ runId, resourceId, inputHash, ...derivation }: DerivationRun) {
	return {
		id: runId,
		params: { resourceId, inputHash, ...(derivation as Derivation) } satisfies ResourceDerivationPayload,
	};
}

/** A run of one derivation: a translation, or a card or entities the acquisition that wrote the original did not settle. */
export class ResourceDerivationWorkflow extends WorkflowEntrypoint<CoreEnv, ResourceDerivationPayload> {
	async run(event: WorkflowEvent<ResourceDerivationPayload>, step: WorkflowStep) {
		const { resourceId, inputHash, ...derivation } = event.payload;
		const runId = event.instanceId;
		if (derivation.kind === 'translation')
			return {
				status: (await translateResource(this.env, step, resourceId, inputHash, derivation.lang, runId)) ? 'written' : 'unchanged',
			};
		// A failed load is recorded too: this run would never load again, and the sweep starts the next.
		const source = await step
			.do('load-derivation-source-v2', STORAGE_STEP, () => withCoreDb(this.env, (db) => loadDerivationSource(db, resourceId, inputHash)))
			.catch(async (error: unknown) => {
				const message = namedErrorMessage(error);
				await step.do('record-failed-load-v1', STORAGE_STEP, () =>
					withCoreDb(this.env, (db) => failDerivation(db, resourceId, derivation, runId, message)),
				);
				return undefined;
			});
		if (source === undefined) return { status: 'unchanged' as const };
		if (!source) return { status: 'superseded' as const };
		if (!(await deriveResource(this.env, step, resourceId, inputHash, source, derivation, runId))) return { status: 'unchanged' as const };
		// Search documents lead with the summary.
		if (derivation.kind === 'summary') {
			await step.do('enqueue-summary-search-sync-v1', STORAGE_STEP, async () => {
				await this.env.RESOURCE_SEARCH_SYNC_QUEUE.send({ resourceId });
			});
		}
		return { status: 'written' as const };
	}
}

/** Starts a run that derives a Resource's entities again from its stored text; its id, or null when one already runs. */
export async function rederiveEntities(env: CoreEnv, resourceId: string) {
	const run = await withCoreDb(env, (db) => claimEntities(db, resourceId));
	if (!run) return null;
	await createInstances(coreExports.ResourceDerivationWorkflow, [derivationInstance(run)]);
	return run.runId;
}

// Sized to regenerate every titled Resource's summaries within a day of a summary prompt change.
const DERIVATION_SWEEP_BATCH = 300;
/** How many held runs the sweep asks Workflows about at once. */
const RUN_CHECK_CONCURRENCY = 10;

/**
 * Cron sweep. Asks about each run that has held its derivation a while: one still running keeps it however long it
 * takes, a derivation run that never started is started, and a run that ended without settling (or an acquisition that
 * is gone) is recorded as failed. Then gives each derivation that waits to a new run and starts it.
 */
export async function sweepDerivations(db: NodePgDatabase): Promise<void> {
	const held = await claimHeldDerivations(db, DERIVATION_SWEEP_BATCH);
	const limit = pLimit(RUN_CHECK_CONCURRENCY);
	const restarts: DerivationRun[] = [];
	let failed = 0;
	await Promise.all(
		held.map((run) =>
			limit(async () => {
				const { resourceId, runId, ...derivation } = run;
				const ownRun = runId.startsWith(DERIVATION_RUN_PREFIX);
				try {
					const state = await (ownRun
						? runState(coreExports.ResourceDerivationWorkflow, runId)
						: runState(coreExports.ResourceProcessingV2Workflow, runId));
					if (state === 'absent' && ownRun) restarts.push(run);
					else if (state !== 'live') {
						await failDerivation(db, resourceId, derivation as Derivation, runId, `Run ${state} without settling its derivation`);
						failed++;
					}
				} catch (error) {
					// Unanswered: the run is asked about again on a later sweep.
					console.warn({ tag: 'DERIVATION', msg: 'Run check failed', run_id: runId, error: String(error) });
				}
			}),
		),
	);
	const due = await claimDueDerivations(db, DERIVATION_SWEEP_BATCH);
	await createInstances(coreExports.ResourceDerivationWorkflow, [...restarts, ...due].map(derivationInstance));
	if (held.length || due.length)
		console.info({
			tag: 'DERIVATION',
			msg: 'Derivation sweep',
			checked: held.length,
			restarted: restarts.length,
			failed,
			started: due.length,
		});
}

/** Claims and starts every due content translation for `resourceId` in one query and one Workflow batch. */
export async function admitPendingTranslations(db: NodePgDatabase, resourceId: string, automaticLangs: readonly ContentTranslationLang[]) {
	const claimed = await claimTranslations(db, resourceId, { automaticLangs });
	if (!claimed.length) return 0;
	await createInstances(
		coreExports.ResourceDerivationWorkflow,
		claimed.map(({ lang, inputHash, runId }) => derivationInstance({ resourceId, inputHash, kind: 'translation', lang, runId })),
	);
	return claimed.length;
}

/** A reader's request for a stored Resource's content in `lang`; the app Worker bills it when `admitted`. */
export async function requestContentTranslation(env: CoreEnv, resourceId: string, lang: ContentTranslationLang) {
	const started = performance.now();
	return withCoreDb(env, async (db) => {
		const candidate = await loadTranslationCandidate(db, resourceId, lang);
		console.info({
			tag: 'RESOURCE_TRANSLATION',
			event: 'translation_request_read',
			resource_id: resourceId,
			candidate_ms: Math.round(performance.now() - started),
		});
		if (!candidate || candidate.state === 'none') return { status: 'unavailable' as const };
		if (candidate.state === 'ready') return { status: 'complete' as const };
		const claimStarted = performance.now();
		const [claimed] = await claimTranslations(db, resourceId, { lang, textHash: candidate.textHash });
		if (!claimed) return { status: 'running' as const, admitted: false };
		const claimedAt = performance.now();
		await createInstances(coreExports.ResourceDerivationWorkflow, [
			derivationInstance({ resourceId, inputHash: claimed.inputHash, kind: 'translation', lang, runId: claimed.runId }),
		]);
		console.info({
			tag: 'RESOURCE_TRANSLATION',
			event: 'translation_admitted',
			resource_id: resourceId,
			claim_ms: Math.round(claimedAt - claimStarted),
			create_ms: Math.round(performance.now() - claimedAt),
		});
		return { status: 'running' as const, admitted: true };
	});
}

/** Run `runId` translates the text `inputHash` names into `lang` and stores it; true when it wrote a translation. */
async function translateResource(
	env: CoreEnv,
	step: WorkflowStep,
	resourceId: string,
	inputHash: string,
	lang: ContentTranslationLang,
	runId: string,
) {
	const end = (outcome: 'skipped' | 'superseded', reason: string) => {
		console.info({ tag: 'RESOURCE_TRANSLATION', event: 'translation_outcome', outcome, reason, resource_id: resourceId, lang });
		return false;
	};
	const settle = (outcome: 'skipped', reason: string) =>
		step
			.do(`settle-open-translation-${lang.toLowerCase()}-v3`, STORAGE_STEP, () =>
				withCoreDb(env, (db) => completeTranslation(db, resourceId, lang, runId)),
			)
			.then(() => end(outcome, reason));
	try {
		const resource = await stepJson(step, `load-resource-translation-input-${lang}-v8`, STORAGE_STEP, () =>
			withCoreDb(env, (db) => loadResourceTranslationInput(db, resourceId, inputHash, lang)),
		);
		if (!resource) return end('superseded', 'superseded');
		if (!resource.tree?.children.length) return await settle('skipped', 'unneeded');
		const translation = await translateContent({ ...resource, tree: resource.tree }, lang, env, step);
		if (!translation) return await settle('skipped', 'empty');
		const persisted = await step.do(`persist-${lang.toLowerCase()}-translation-v4`, STORAGE_STEP, async () =>
			withCoreDb(env, (db) => completeTranslation(db, resourceId, lang, runId, translation)),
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
			withCoreDb(env, (db) => failDerivation(db, resourceId, { kind: 'translation', lang }, runId, failureReason(error))),
		);
		return false;
	}
}

// The summary

const ANALYSIS_CONTENT_MAX_LENGTH = 10_000;
const DESCRIPTION_MAX_LENGTH = 1_500;

function analysisPrompt(resource: DerivationSource) {
	const description = resource.description?.trim().substring(0, DESCRIPTION_MAX_LENGTH);
	return `${resource.title ? `Title: ${resource.title}\n` : ''}Source: ${resource.source.trim()}
Kind: ${resource.kind}
Platform: ${resource.resourcePlatform ?? 'none'}
${description ? `Source's own description (may be boilerplate or link lists; use only what the content supports): ${description}\n` : ''}Content:
${resource.content.trim().substring(0, ANALYSIS_CONTENT_MAX_LENGTH)}`;
}

const CardSchema = z.object({ summary: z.string().trim().min(1) });
const TitledCardSchema = CardSchema.extend({ title: z.string().trim().min(1) });

/** The scripts a card in `lang` may use, as a prompt names them: the language's own, and Latin, which spells names anywhere. */
function writtenScripts(lang: SummaryLang) {
	const scripts = [...new Set([...LANGUAGES[lang].scripts, 'Latin' as const])].map((script) => SCRIPT_NAMES[script]);
	return new Intl.ListFormat('en', { type: 'conjunction' }).format(scripts);
}

/**
 * A Resource's card in `lang`: its summary, written directly in `lang`, and its title translated with the content in
 * view, so the two name things alike. A title already in `lang` stays the original's. A card with words left in a
 * script foreign to `lang`, or otherwise not in `lang`, is rejected so the step retries.
 */
async function localizeResource(resource: DerivationSource, lang: SummaryLang, env: CoreEnv, processingId: string) {
	const startedAt = performance.now();
	const { name, style } = LANGUAGES[lang];
	const scripts = writtenScripts(lang);
	const titled =
		RESOURCE_KINDS[resource.kind].titled && Boolean(resource.title?.trim()) && !isWrittenInOriginal(resource.originalLang, lang);
	const schema: z.ZodType<SummaryCard> = titled ? TitledCardSchema : CardSchema;
	const metadata = { feature: 'resource-summary', processing_id: processingId, target_lang: lang };
	const generated = await generateObject(env, CORE_TEXT_MODEL, metadata, {
		// The language comes last too: a model summarizing a Japanese original otherwise drifts into Japanese.
		prompt: `${analysisPrompt(resource)}\n\n${titled ? 'Translate the title and write the summary' : 'Write the summary'} in ${name}. Every word is in ${scripts}.`,
		system: `${titled ? `Translate the title into ${name} and write` : 'Write'} a 1–2 sentence summary in ${name}, whatever the original language.
Write only in ${scripts}. A name or term from another language takes its established ${name} form; with none, it takes its usual English or romanized form in Latin letters. Never leave a word in the original's script.${style ? `\n${style}` : ''}
${titled ? 'The title is a faithful translation of the original title: keep its meaning, claims and tone, neither shortening nor adding to it, and use the content only to choose the right sense of a word and the established form of a name.\n' : ''}Keep it to the main point in at most 50 words, or 100 characters in Chinese or Japanese; leave out figures and names the point does not need. Say what the content says; never restate the title.
Preserve attribution, tone, limitations and uncertainty; add nothing the content does not say.
A discussion thread's summary describes the discussion; a short post's summary is proportionate to it.
Plain text only: no Markdown, LaTeX or other markup.`,
		output: { name: 'resource_summary', schema },
		maxTokens: 1000,
		temperature: 0.3,
		reasoning: CORE_TEXT_REASONING,
	});
	const card = generated.output;
	// A name or term left in the original's script fails the card, so the step writes it again.
	const foreign = foreignWords(`${card.title ?? ''}\n${card.summary}`, lang);
	if (foreign.length > 0) throw new Error(`Card leaves words outside ${scripts}: ${foreign.join(', ')}`);
	if (!isWrittenIn(card.summary, lang)) throw new Error(`Summary is not written in ${lang}: ${card.summary.slice(0, 200)}`);
	// The model now and then answers with the title reworded; no summary is shorter than the title it summarizes.
	const title = card.title ?? resource.title;
	if (title && card.summary.length <= title.trim().length) throw new Error(`Summary only restates the title: ${card.summary}`);
	if (card.title !== undefined && !isTitleIn(card.title, lang))
		throw new Error(`Title is not written in ${lang}: ${card.title.slice(0, 200)}`);
	console.info({
		tag: 'AI',
		event: 'summary_completed',
		processing_id: processingId,
		model: CORE_TEXT_MODEL,
		target_lang: lang,
		titled,
		latency_ms: Math.round(performance.now() - startedAt),
		output_tokens: generated.outputTokens,
	});
	return card;
}
