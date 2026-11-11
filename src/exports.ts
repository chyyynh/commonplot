import { exports } from 'cloudflare:workers';

/** Typed from Core's own config, so the Web program that type-checks Core's RPC sees Core's classes, not its own. */
export const coreExports = exports as unknown as CoreExports;

/** Workflow states in which a run has ended, settled or not. */
const ENDED_STATES: ReadonlySet<InstanceStatus['status']> = new Set(['errored', 'terminated', 'complete']);

/**
 * Whether a run still runs (`live`), ended (`ended`), or was never started or is past its retention (`absent`). Any
 * other failure to ask, such as the control plane being unavailable, is thrown: a caller acts only on an answer.
 */
export async function runState<P>(workflow: Workflow<P>, id: string): Promise<'live' | 'ended' | 'absent'> {
	try {
		const { status } = await (await workflow.get(id)).status();
		return ENDED_STATES.has(status) ? 'ended' : 'live';
	} catch (error) {
		if (
			error instanceof Error &&
			(error.message.includes('instance.not_found') || ('code' in error && error.code === 'instance.not_found'))
		)
			return 'absent';
		throw error;
	}
}

/**
 * Creates the instances in batches of 100, the most createBatch takes. One that cannot be created, as when its id
 * already runs, is reported back rather than thrown and is left alone: starting an instance again is harmless.
 */
export async function createInstances<P>(workflow: Workflow<P>, instances: readonly WorkflowInstanceCreateOptions<P>[]) {
	for (let offset = 0; offset < instances.length; offset += 100)
		await workflow.createBatch({ instances: instances.slice(offset, offset + 100) });
}
