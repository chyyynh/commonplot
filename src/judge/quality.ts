import type { WorkflowStep } from 'cloudflare:workers';
import type { NormalizedResource } from '../acquire/normalize';
import { stringifyMarkdown } from '../contracts/markdown';
import { askJev, JUDGE_STEP } from '../lib/jev';
import { errorMessage } from '../lib/response';
import { QUALITY_QUESTION, qualityState } from './quality-criteria';

/** How likely a thoughtful reader is to save the Resource, judged on its full text up to Jev's limit: null when Jev fails, so a failure never keeps an entry out. */
export async function stageQuality(
	env: CoreEnv,
	step: WorkflowStep,
	resource: NormalizedResource,
	processingId: string,
): Promise<number | null> {
	return step
		.do('judge-quality-v1', JUDGE_STEP, async () => {
			const { answers } = await askJev(
				env,
				{ feature: 'resource-quality', processing_id: processingId },
				qualityState(resource.title, stringifyMarkdown(resource.tree)),
				{ save: QUALITY_QUESTION },
			);
			return answers.save?.noul ?? null;
		})
		.catch((error: unknown) => {
			console.error({ tag: 'IDENTIFY', event: 'quality_failed', processing_id: processingId, error: errorMessage(error) });
			return null;
		});
}
