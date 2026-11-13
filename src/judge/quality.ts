import type { WorkflowStep } from 'cloudflare:workers';
import { stringifyMarkdown } from '../contracts/markdown';
import type { NormalizedResource } from '../contracts/normalize-resource';
import { QUALITY_QUESTION, qualityState } from '../contracts/quality';
import { askJev } from '../services/jev';
import { errorMessage } from '../services/response';
import { JUDGE_STEP } from './step';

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
				{
					save: QUALITY_QUESTION,
				},
			);
			const save = answers.save;
			return save && 'noul' in save ? save.noul : null;
		})
		.catch((error: unknown) => {
			console.error({ tag: 'IDENTIFY', event: 'quality_failed', processing_id: processingId, error: errorMessage(error) });
			return null;
		});
}
