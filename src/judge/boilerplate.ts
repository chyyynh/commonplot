import type { WorkflowStep } from 'cloudflare:workers';
import type { Root } from 'mdast';
import { BOILERPLATE_MAX_OWN, boilerplateCandidates, boilerplateQuestion, boilerplateState, withoutBlocks } from '../contracts/boilerplate';
import { stringifyMarkdown } from '../contracts/markdown';
import type { ResourceKind } from '../contracts/resource-kinds';
import { askJev } from '../services/jev';
import { errorMessage } from '../services/response';
import { JUDGE_STEP } from './step';

/** What one cleaning asked and found: the blocks Jev was asked about, and the indexes of those it is sure the site added. */
export type Boilerplate = Readonly<{ asked: number; removed: number[] }>;

/** Asks Jev about an article's suspect blocks, each its own question. */
export async function findBoilerplate(env: CoreEnv, title: string | null, tree: Root, processingId: string): Promise<Boilerplate> {
	const candidates = boilerplateCandidates(tree);
	if (!candidates.length) return { asked: 0, removed: [] };
	const { answers, model } = await askJev(
		env,
		{ feature: 'resource-boilerplate', processing_id: processingId },
		boilerplateState(title, tree),
		Object.fromEntries(candidates.map(({ text }, position) => [`b${position}`, boilerplateQuestion(text)])),
	);
	const removed = candidates.flatMap(({ index }, position) => {
		const answer = answers[`b${position}`];
		return answer && 'noul' in answer && answer.noul < BOILERPLATE_MAX_OWN ? [index] : [];
	});
	console.info({
		tag: 'IDENTIFY',
		event: 'boilerplate_judged',
		processing_id: processingId,
		model: model ?? null,
		asked: candidates.length,
		removed: removed.length,
	});
	return { asked: candidates.length, removed };
}

/** Only an article carries a site's furniture: a post, a paper, a video or a file is its own text. */
export const hasBoilerplate = (resource: { kind: ResourceKind }) => resource.kind === 'blog';

/**
 * An acquired article without what its site added to the page, and what was asked and removed. A failed judgement
 * leaves the article whole: cleaning never keeps one out.
 */
export async function stageBoilerplate<T extends { kind: ResourceKind; title: string | null; tree: Root; content: string }>(
	env: CoreEnv,
	step: WorkflowStep,
	resource: T,
	processingId: string,
): Promise<{ resource: T; asked: number; removed: number }> {
	if (!hasBoilerplate(resource)) return { resource, asked: 0, removed: 0 };
	// The step returns indexes, not the tree, so its checkpoint stays small.
	const found = await step
		.do('remove-boilerplate-v1', JUDGE_STEP, () => findBoilerplate(env, resource.title, resource.tree, processingId))
		.catch((error: unknown) => {
			console.error({ tag: 'IDENTIFY', event: 'boilerplate_failed', processing_id: processingId, error: errorMessage(error) });
			return { asked: 0, removed: [] } satisfies Boilerplate;
		});
	const tree = withoutBlocks(resource.tree, found.removed);
	if (!tree) return { resource, asked: found.asked, removed: 0 };
	return { resource: { ...resource, tree, content: stringifyMarkdown(tree) }, asked: found.asked, removed: found.removed.length };
}
