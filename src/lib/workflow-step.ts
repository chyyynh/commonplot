import type { WorkflowSleepDuration, WorkflowStep, WorkflowStepConfig, WorkflowStepContext } from 'cloudflare:workers';

/** Step retries for provider fetches; each step sets its own timeout. */
export const FETCH_STEP_RETRIES = { limit: 3, delay: '10 seconds', backoff: 'exponential' } as const;

/** Database reads and writes, queue sends. */
export const STORAGE_STEP = { retries: { limit: 3, delay: '5 seconds', backoff: 'exponential' }, timeout: '30 seconds' } as const;

/** A step whose JSON result can exceed the step result limit: the checkpoint holds it as a stream. */
export async function stepJson<T>(
	step: WorkflowStep,
	name: string,
	config: WorkflowStepConfig,
	callback: (ctx: WorkflowStepContext) => Promise<T>,
): Promise<T> {
	const body = await step.do(name, config, async (ctx) => Response.json(await callback(ctx)).body!);
	return new Response(body).json<T>();
}

/**
 * The same step, also adding to `timings` the wall time (retries and their waits included) during which at least one
 * `do` of a name was running, keyed by the name without its version or index suffix: six pictures hosted at once count
 * once, not six times. A step replayed from its checkpoint after a restart adds about nothing.
 */
export function timedStep(step: WorkflowStep, timings: Record<string, number>): WorkflowStep {
	const running = new Map<string, { count: number; since: number }>();
	// The step is an RPC stub: its methods are only ever called on it, never bound or read off it.
	const timed = {
		do: async (name: string, ...rest: unknown[]) => {
			const key = name.replace(/-v\d+(-.*)?$/, '');
			const open = running.get(key) ?? { count: 0, since: Date.now() };
			open.count += 1;
			running.set(key, open);
			try {
				return await (step.do as (...args: unknown[]) => Promise<unknown>)(name, ...rest);
			} finally {
				open.count -= 1;
				if (open.count === 0) {
					running.delete(key);
					timings[key] = (timings[key] ?? 0) + Date.now() - open.since;
				}
			}
		},
		sleep: (name: string, duration: WorkflowSleepDuration) => step.sleep(name, duration),
		sleepUntil: (name: string, timestamp: Date | number) => step.sleepUntil(name, timestamp),
		waitForEvent: (name: string, options: Parameters<WorkflowStep['waitForEvent']>[1]) => step.waitForEvent(name, options),
	};
	return timed as unknown as WorkflowStep;
}
