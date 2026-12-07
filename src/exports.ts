import { exports } from 'cloudflare:workers';

/** Typed from Core's own config, so the Web program that type-checks Core's RPC sees Core's classes, not its own. */
export const coreExports = exports as unknown as CoreExports;

/**
 * Creates the instances in batches of 100, the most createBatch takes. One that cannot be created, as when its id
 * already runs, is reported back rather than thrown and is left alone: starting an instance again is harmless.
 */
export async function createInstances<P>(workflow: Workflow<P>, instances: readonly WorkflowInstanceCreateOptions<P>[]) {
	for (let offset = 0; offset < instances.length; offset += 100)
		await workflow.createBatch({ instances: instances.slice(offset, offset + 100) });
}
