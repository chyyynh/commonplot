// Unified single-call Jev judgement during ingest: document kind (for plain web pages), primary language,
// article boilerplate blocks, and monitor save-worthiness all share one prefill over the Resource's text.
import type { WorkflowStep } from 'cloudflare:workers';
import type { Root } from 'mdast';
import { stringifyMarkdown } from '../contracts/markdown';
import type { ResourceKind } from '../contracts/resource-kinds';
import { DETECTED_LANGUAGES } from '../contracts/resource-language';
import { askJev, JEV_TEXT_CHARS, JUDGE_STEP, type JevQuestion, mostLikely } from '../lib/jev';
import { errorMessage } from '../lib/response';
import { stepJson } from '../lib/workflow-step';
import { BOILERPLATE_STATE_CHARS, boilerplateCandidates, boilerplateQuestions, removedBlockIndexes, withoutBlocks } from './boilerplate';
import { KIND_QUESTION, parseKindAnswer } from './identify';
import { QUALITY_QUESTION, QUALITY_TEXT_CHARS } from './quality-criteria';

const LANGUAGE_QUESTION = {
	type: 'choice',
	instructions: 'What language is the document mainly written in (its prose, not names, code or quoted terms)?',
	criteria: { ...DETECTED_LANGUAGES, other: 'Another language', none: 'No prose: code, data, numbers or an empty page' },
} as const;

type Judgeable = Readonly<{ kind: ResourceKind; title: string | null; url: string | null; tree: Root }>;
type JudgeOptions = Readonly<{ identify?: boolean; quality?: boolean }>;

/**
 * Asks Jev every closed question needed for an acquired Resource in a single call and step: document kind (when
 * `identify` is set for an unidentified HTML page), primary language, boilerplate candidates (for `blog` articles),
 * and save quality (when `quality` is set, for a monitor's entries and what they point at). A Jev failure falls back safely without blocking ingest;
 * an `error` or `blocked` page throws `NonRetryableError`.
 */
export async function stageJudge<T extends Judgeable>(
	env: CoreEnv,
	step: WorkflowStep,
	resource: T,
	options: JudgeOptions,
	processingId: string,
): Promise<{
	resource: T & { originalLang: string };
	quality: number | null;
	boilerplateAsked: number;
	boilerplateRemoved: number;
}> {
	const markdown = stringifyMarkdown(resource.tree);
	const hasProse = /\p{L}/u.test(`${resource.title ?? ''}\n\n${markdown}`);
	const candidates = resource.kind === 'blog' ? boilerplateCandidates(resource.tree) : [];
	const questions: Record<string, JevQuestion> = {
		...(options.identify ? { kind: KIND_QUESTION } : {}),
		...(hasProse ? { language: LANGUAGE_QUESTION } : {}),
		...(options.quality ? { save: QUALITY_QUESTION } : {}),
		...boilerplateQuestions(candidates),
	};
	const fallback = (originalLang: string) => ({
		resource: { ...resource, originalLang },
		quality: null,
		boilerplateAsked: 0,
		boilerplateRemoved: 0,
	});
	if (!Object.keys(questions).length) return fallback('zxx');

	const limit = options.quality ? QUALITY_TEXT_CHARS : candidates.length ? BOILERPLATE_STATE_CHARS : JEV_TEXT_CHARS;
	const state = [resource.title && `Title: ${resource.title}`, options.identify && resource.url && `URL: ${resource.url}`, markdown]
		.filter(Boolean)
		.join('\n\n')
		.slice(0, limit);

	const result = await stepJson(step, 'judge-resource-v1', JUDGE_STEP, async () => {
		const { answers, model } = await askJev(env, { feature: 'resource-judge', processing_id: processingId }, state, questions);
		return {
			model: model ?? null,
			kind: answers.kind && 'probabilities' in answers.kind ? answers.kind.probabilities : null,
			language: answers.language && 'probabilities' in answers.language ? answers.language.probabilities : null,
			quality: answers.save && 'noul' in answers.save ? answers.save.noul : null,
			removed: removedBlockIndexes(candidates, answers),
		};
	}).catch((error: unknown) => {
		console.error({ tag: 'IDENTIFY', event: 'judge_failed', processing_id: processingId, error: errorMessage(error) });
		return null;
	});
	if (!result) return fallback(hasProse ? 'und' : 'zxx');

	const kind: ResourceKind = options.identify && result.kind ? parseKindAnswer(result.kind, resource.url) : resource.kind;
	const [pickedLang = 'other'] = result.language ? (mostLikely(result.language) ?? []) : [];
	const originalLang = !hasProse ? 'zxx' : pickedLang === 'other' ? 'und' : pickedLang === 'none' ? 'zxx' : pickedLang;
	const cleanedTree = kind === 'blog' ? withoutBlocks(resource.tree, result.removed) : null;
	const boilerplateAsked = kind === 'blog' ? candidates.length : 0;
	const boilerplateRemoved = cleanedTree ? result.removed.length : 0;

	console.info({
		tag: 'IDENTIFY',
		event: 'resource_judged',
		processing_id: processingId,
		model: result.model,
		kind,
		original_lang: originalLang,
		quality: result.quality,
		boilerplate_asked: boilerplateAsked,
		boilerplate_removed: boilerplateRemoved,
	});

	return {
		resource: { ...resource, kind, tree: cleanedTree ?? resource.tree, originalLang },
		quality: result.quality,
		boilerplateAsked,
		boilerplateRemoved,
	};
}
