// Unified single-call Jev judgement during ingest: document kind (for plain web pages), article boilerplate blocks,
// and monitor save-worthiness all share one prefill over the Resource's text.
import type { WorkflowStep } from 'cloudflare:workers';
import type { Root } from 'mdast';
import { stringifyMarkdown } from '../contracts/markdown';
import type { ResourceKind } from '../contracts/resource-kinds';
import { askJev, JEV_TEXT_CHARS, JUDGE_STEP, type JevQuestion } from '../lib/jev';
import { errorMessage } from '../lib/response';
import { stepJson } from '../lib/workflow-step';
import { BOILERPLATE_STATE_CHARS, boilerplateCandidates, boilerplateQuestions, removedBlockIndexes, withoutBlocks } from './boilerplate';
import { KIND_QUESTION, parseKindAnswer } from './identify';
import { QUALITY_QUESTION, QUALITY_TEXT_CHARS } from './quality-criteria';

type Judgeable = Readonly<{ kind: ResourceKind; title: string | null; url: string | null; tree: Root }>;
type JudgeOptions = Readonly<{ identify?: boolean; quality?: boolean }>;

/**
 * Asks Jev every closed question needed for an acquired Resource in a single call and step: document kind (when
 * `identify` is set for an unidentified HTML page), boilerplate candidates (for `blog` articles),
 * and save quality (when `quality` is set, for a monitor's entries). A Jev failure falls back safely without blocking ingest;
 * an `error` or `blocked` page throws `NonRetryableError`.
 */
export async function stageJudge<T extends Judgeable>(
	env: CoreEnv,
	step: WorkflowStep,
	resource: T,
	options: JudgeOptions,
	processingId: string,
): Promise<{
	resource: T;
	quality: number | null;
	boilerplateAsked: number;
	boilerplateRemoved: number;
}> {
	const markdown = stringifyMarkdown(resource.tree);
	const candidates = resource.kind === 'blog' ? boilerplateCandidates(resource.tree) : [];
	const questions: Record<string, JevQuestion> = {
		...(options.identify ? { kind: KIND_QUESTION } : {}),
		...(options.quality ? { save: QUALITY_QUESTION } : {}),
		...boilerplateQuestions(candidates),
	};
	const unjudged = { resource, quality: null, boilerplateAsked: 0, boilerplateRemoved: 0 };
	if (!Object.keys(questions).length) return unjudged;

	const limit = options.quality ? QUALITY_TEXT_CHARS : candidates.length ? BOILERPLATE_STATE_CHARS : JEV_TEXT_CHARS;
	const state = [resource.title && `Title: ${resource.title}`, options.identify && resource.url && `URL: ${resource.url}`, markdown]
		.filter(Boolean)
		.join('\n\n')
		.slice(0, limit);

	const result = await stepJson(step, 'judge-resource-v2', JUDGE_STEP, async () => {
		const { answers, model } = await askJev(env, { feature: 'resource-judge', processing_id: processingId }, state, questions);
		return {
			model: model ?? null,
			kind: answers.kind && 'probabilities' in answers.kind ? answers.kind.probabilities : null,
			quality: answers.save && 'noul' in answers.save ? answers.save.noul : null,
			removed: removedBlockIndexes(candidates, answers),
		};
	}).catch((error: unknown) => {
		console.error({ tag: 'IDENTIFY', event: 'judge_failed', processing_id: processingId, error: errorMessage(error) });
		return null;
	});
	if (!result) return unjudged;

	const kind: ResourceKind = options.identify && result.kind ? parseKindAnswer(result.kind, resource.url) : resource.kind;
	const cleanedTree = kind === 'blog' ? withoutBlocks(resource.tree, result.removed) : null;
	const boilerplateAsked = kind === 'blog' ? candidates.length : 0;
	const boilerplateRemoved = cleanedTree ? result.removed.length : 0;

	return {
		resource: { ...resource, kind, tree: cleanedTree ?? resource.tree },
		quality: result.quality,
		boilerplateAsked,
		boilerplateRemoved,
	};
}
