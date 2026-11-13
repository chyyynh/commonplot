import type { WorkflowStep } from 'cloudflare:workers';
import type { Root } from 'mdast';
import { stringifyMarkdown } from '../contracts/markdown';
import { DETECTED_LANGUAGES } from '../contracts/resource-language';
import { askJev, mostLikely } from '../services/jev';
import { errorMessage } from '../services/response';
import { stepJson } from '../services/workflow-step';
import { JEV_TEXT_CHARS, JUDGE_STEP } from './step';

/**
 * The language an original is written in, as Jev reads its title and text: a detected language, `und` for any other
 * one or when Jev fails, `zxx` for no prose. Its top answer is taken however sure: on 400 stored originals it was right
 * wherever it disagreed with the stored language, and its unsure answers split a language with no prose. What a source
 * declares is not asked: X tags Chinese posts `ja`, and pages often keep a template's `en`.
 */
export async function stageLanguage(
	env: CoreEnv,
	step: WorkflowStep,
	resource: Readonly<{ title: string | null; tree: Root }>,
	processingId: string,
): Promise<string> {
	const text = `${resource.title ?? ''}\n\n${stringifyMarkdown(resource.tree)}`.trim();
	if (!/\p{L}/u.test(text)) return 'zxx';
	const answer = await stepJson(step, 'identify-language-v1', JUDGE_STEP, async () => {
		const { answers } = await askJev(env, { feature: 'resource-language', processing_id: processingId }, text.slice(0, JEV_TEXT_CHARS), {
			language: {
				type: 'choice',
				instructions: 'What language is the document mainly written in (its prose, not names, code or quoted terms)?',
				criteria: { ...DETECTED_LANGUAGES, other: 'Another language', none: 'No prose: code, data, numbers or an empty page' },
			},
		});
		const language = answers.language;
		return language && 'probabilities' in language ? language.probabilities : {};
	}).catch((error: unknown) => {
		console.error({ tag: 'IDENTIFY', event: 'language_failed', processing_id: processingId, error: errorMessage(error) });
		return {};
	});
	const [picked = 'other'] = mostLikely(answer) ?? [];
	return picked === 'other' ? 'und' : picked === 'none' ? 'zxx' : picked;
}
