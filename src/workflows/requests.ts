// The admission ledger's side effects: each request's lead starts the one workflow its key needs, and a sweep restarts
// or settles leads whose workflow went missing.
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { coreExports, createInstances, runState } from '../exports.ts';
import {
	claimStaleLeads,
	failRequests,
	promoteOrphanRequests,
	reviveFailedMonitorRequests,
	recordRequests,
	type RequestLead,
	type ResourceRequest,
} from '../store/requests';

const WORKFLOW_RETENTION = { successRetention: '1 day', errorRetention: '7 days' } as const;
const SWEEP_BATCH = 20;

/** Starts each lead's workflow; one already started is left alone. */
async function startLeads(db: NodePgDatabase, leads: readonly RequestLead[]) {
	const instances = leads.flatMap(({ workflowId, params }) => (params ? [{ id: workflowId, params, retention: WORKFLOW_RETENTION }] : []));
	await Promise.all(leads.filter(({ params }) => !params).map(({ id }) => failRequests(db, id, 'The Resource to reacquire was deleted')));
	await createInstances(coreExports.ResourceProcessingV2Workflow, instances);
}

/** Records requests and starts the acquisitions they lead; returns the leads. */
export async function admitRequests(db: NodePgDatabase, requests: readonly ResourceRequest[]) {
	const leads = await recordRequests(db, requests);
	await startLeads(db, leads);
	return leads;
}

/**
 * Cron sweep: a lead whose workflow never started is started, one that ended without settling its requests fails them,
 * waiting requests a settled lead left behind take over, and a monitor's failed entries are asked for again once their
 * wait is over.
 */
export async function reconcileRequests(db: NodePgDatabase) {
	const stale = await claimStaleLeads(db, SWEEP_BATCH);
	const restarts: RequestLead[] = [];
	await Promise.all(
		stale.map(async (lead) => {
			try {
				const state = await runState(coreExports.ResourceProcessingV2Workflow, lead.workflowId);
				if (state === 'absent') restarts.push(lead);
				else if (state === 'ended') await failRequests(db, lead.id, 'Workflow ended without settling its request');
			} catch (error) {
				// Unanswered: the lead is checked again on a later sweep.
				console.warn({ tag: 'REQUEST', msg: 'Lead check failed', workflow_id: lead.workflowId, error: String(error) });
			}
		}),
	);
	const promoted = await promoteOrphanRequests(db, SWEEP_BATCH);
	const revived = await reviveFailedMonitorRequests(db, SWEEP_BATCH);
	await startLeads(db, [...restarts, ...promoted, ...revived]);
	if (stale.length || promoted.length || revived.length)
		console.info({
			tag: 'REQUEST',
			msg: 'Request sweep',
			checked: stale.length,
			restarted: restarts.length,
			promoted: promoted.length,
			revived: revived.length,
		});
}
