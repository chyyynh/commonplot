// The admission ledger's side effects: each request's lead starts the one workflow its key needs, and a sweep restarts
// or settles leads whose workflow went missing.
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { SourceResourceDraftSchema, type SourceResourceDraft } from '../contracts/processing-target';
import { resolveResourceUrl } from '../contracts/resource-url';
import { coreExports, createInstances, runState } from '../exports.ts';
import {
	claimStaleLeads,
	failRequests,
	promoteOrphanRequests,
	recordFulfilledMonitorRequests,
	recordRequests,
	reviveFailedMonitorRequests,
	settledMonitorRequestKeys,
	type RequestLead,
	type ResourceRequest,
} from '../store/requests';
import { findResourcesByUrls } from '../store/resources';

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
 * Crosses the discovery -> Resource boundary for every monitor. A monitor asks for each URL once: a URL it already asked
 * for is skipped, even one that redirects to a stored Resource under another URL, and a failed one is asked again only
 * after its wait.
 */
export async function enqueueMonitorDrafts(db: NodePgDatabase, monitorId: string, drafts: SourceResourceDraft[]) {
	const seen = new Set<string>();
	let skipped = 0;
	const targets = drafts.flatMap((draft, index) => {
		const parsed = SourceResourceDraftSchema.safeParse(draft);
		if (parsed.success) {
			// Invalid drafts must not claim an identity and hide a valid duplicate.
			const url = resolveResourceUrl(parsed.data.url)!;
			const key = `url:${url.normalizedUrl}`;
			if (seen.has(key)) return [];
			seen.add(key);
			return [{ url, key, target: { ...parsed.data, kind: 'draft' as const } }];
		}
		skipped++;
		console.warn({
			tag: 'MONITOR',
			msg: 'Invalid monitor draft skipped',
			monitor_id: monitorId,
			item_index: index,
			error: parsed.error.message,
		});
		return [];
	});
	const asked = await settledMonitorRequestKeys(
		db,
		monitorId,
		targets.map(({ key }) => key),
	);
	const fresh = targets.filter(({ key }) => !asked.has(key));
	const known = await findResourcesByUrls(
		db,
		fresh.map(({ url }) => url),
	);
	// A readable original only needs its discovery recorded.
	await recordFulfilledMonitorRequests(
		db,
		monitorId,
		fresh.flatMap(({ key, url }, index) => {
			const { resourceId } = known[index]!;
			return resourceId ? [{ key, url: url.url, resourceId }] : [];
		}),
	);
	const leads = await admitRequests(
		db,
		fresh.flatMap(({ target }, index) => (known[index]!.resourceId ? [] : [{ requester: 'monitor' as const, monitorId, target }])),
	);
	const requested = fresh.length - known.filter(({ resourceId }) => resourceId).length;
	return { created: leads.length, deduplicated: drafts.length - skipped - requested, skipped };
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
