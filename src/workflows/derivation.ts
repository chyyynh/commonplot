// Derivations of a written original — its card in each summary language, its entities and its content translations.
// Each is a row in resource_derivations, so a failure leaves the Resource published and a later run derives it again.
// The row names the run that holds it: the acquisition that wrote the original, or an instance of the Workflow here.
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import pLimit from 'p-limit';
import { z } from 'zod';
import { LANGUAGES, SCRIPT_NAMES, type SummaryLang } from '../contracts/languages';
import { RESOURCE_KINDS } from '../contracts/resource-kinds';
import { foreignWords, isTitleIn, isWrittenIn, isWrittenInOriginal } from '../contracts/resource-language';
import { coreExports, createInstances, runState } from '../exports.ts';
import { AI_STEP, CORE_TEXT_REASONING, generateObject } from '../services/ai-model';
import { extractResourceEntities } from '../services/entities';
import { namedErrorMessage } from '../services/response';
import { STORAGE_STEP } from '../services/workflow-step';
import { withCoreDb } from '../store/db';
import {
	claimDueDerivations,
	claimHeldDerivations,
	completeEntities,
	completeSummary,
	DERIVATION_RUN_PREFIX,
	type Derivation,
	type DerivationRun,
	type DerivationSource,
	type SummaryCard,
	failDerivation,
	loadDerivationSource,
} from '../store/derivations';
import { translateResource } from './translation';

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
	return { id: runId, params: { resourceId, inputHash, ...(derivation as Derivation) } satisfies ResourceDerivationPayload };
}

/** A run of one derivation: a translation, or a card or entities the acquisition that wrote the original did not settle. */
export class ResourceDerivationWorkflow extends WorkflowEntrypoint<CoreEnv, ResourceDerivationPayload> {
	async run(event: WorkflowEvent<ResourceDerivationPayload>, step: WorkflowStep) {
		const { resourceId, inputHash, ...derivation } = event.payload;
		const runId = event.instanceId;
		if (derivation.kind === 'translation')
			return { status: (await translateResource(this.env, step, resourceId, inputHash, derivation.lang, runId)) ? 'written' : 'unchanged' };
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

// The summary

const ANALYSIS_CONTENT_MAX_LENGTH = 10_000;
// A card reads up to 10k characters and writes a few sentences, so input price dominates; this snapshot's is the lowest.
const ANALYSIS_MODEL = 'deepseek/deepseek-v4.1-flash-1017';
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
 * script foreign to `lang` is corrected once; output still not in `lang` is rejected so the step retries.
 */
async function localizeResource(resource: DerivationSource, lang: SummaryLang, env: CoreEnv, processingId: string) {
	const startedAt = performance.now();
	const { name, style } = LANGUAGES[lang];
	const scripts = writtenScripts(lang);
	const titled =
		RESOURCE_KINDS[resource.kind].titled && Boolean(resource.title?.trim()) && !isWrittenInOriginal(resource.originalLang, lang);
	const schema: z.ZodType<SummaryCard> = titled ? TitledCardSchema : CardSchema;
	const metadata = { feature: 'resource-summary', processing_id: processingId, target_lang: lang };
	const generated = await generateObject(env, ANALYSIS_MODEL, metadata, {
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
	let card = generated.output;
	let outputTokens = generated.outputTokens;
	const foreign = foreignWords(`${card.title ?? ''}\n${card.summary}`, lang);
	if (foreign.length > 0) {
		// The model mostly leaves a name or term in the original's script; pointed at those words, it rewrites them.
		const corrected = await generateObject(
			env,
			ANALYSIS_MODEL,
			{ ...metadata, feature: 'resource-summary-correction' },
			{
				prompt: `${JSON.stringify(card)}\n\nNot in ${scripts}: ${foreign.join(', ')}`,
				system: `You correct a ${name} title and summary. Rewrite only the words listed, each in its established ${name} form or, with none, its usual English or romanized form in Latin letters; keep everything else exactly. Every word ends up in ${scripts}.`,
				output: { name: 'resource_summary', schema },
				maxTokens: 1000,
				temperature: 0,
				reasoning: CORE_TEXT_REASONING,
			},
		);
		card = corrected.output;
		outputTokens = (outputTokens ?? 0) + (corrected.outputTokens ?? 0);
	}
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
		model: ANALYSIS_MODEL,
		target_lang: lang,
		titled,
		corrected: foreign,
		latency_ms: Math.round(performance.now() - startedAt),
		output_tokens: outputTokens,
	});
	return card;
}
