// The admission ledger and its side effects: each request's lead starts the one workflow its key needs, and a sweep
// settles timed-out leads and promotes orphaned waiters. A failed request is final: a run's own steps already retried.
import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import {
	type RequestTarget,
	type ResourceProcessingTarget,
	SourceResourceDraftSchema,
	type SourceResourceDraft,
} from '../contracts/processing-target';
import { resolveResourceUrl } from '../contracts/resource-url';
import { PDF_MIME } from '../contracts/storage-keys';
import { coreExports, createInstances } from '../exports.ts';
import { lockKeys, lockLeadKey, REQUEST_LOCK } from '../store/db';
import { findResourcesByUrls } from '../store/resources';

/**
 * Who asked for a Resource. A monitor asks once per URL; a user's import names its own request
 * id and records who asked. Where it is filed and what the inbox shows are Web's own record of the import, which reads
 * its progress from this row.
 */
type Requester =
	| Readonly<{ requester: 'monitor'; monitorId: string }>
	| Readonly<{ requester: 'user'; id: string; userId: string }>
	| Readonly<{ requester: 'resync' }>;

type ResourceRequest = Requester & Readonly<{ target: RequestTarget }>;

/** Waiting for an acquisition another request leads is joining it; a request that leads one runs it. */
type RequestRow = Readonly<{
	id: string;
	targetKey: string;
	requester: Requester['requester'];
	url: string | null;
	storedObjectId: string | null;
	resourceId: string | null;
	hints: Record<string, unknown> | null;
	workflowId: string | null;
	status: 'pending' | 'fulfilled' | 'failed' | 'rejected';
}>;

type RequestLead = Readonly<{ id: string; workflowId: string; params: ResourceProcessingTarget | null }>;

/** Leads quiet this long are checked against Workflows before timing out; past the hard cap they fail regardless. */
const STALE_REQUEST = sql`interval '10 minutes'`;
const HARD_STALE_REQUEST = sql`interval '60 minutes'`;
/** Waiting requests without a lead take over once this quiet. */
const STALE_ORPHAN = sql`interval '1 minute'`;
const LIVE_WORKFLOW_STATUSES = new Set<InstanceStatus['status']>(['queued', 'running', 'waiting', 'waitingForPause', 'paused']);
const REQUEST_COLUMNS = sql`id::text, target_key AS "targetKey", requester, url, stored_object_id::text AS "storedObjectId",
	resource_id::text AS "resourceId", hints, workflow_id AS "workflowId", status`;

const SWEEP_BATCH = 20;

/** What every request for the same thing shares: a draft's normalized URL, an upload's object, a resync's Resource. */
function requestKey(target: RequestTarget): string | null {
	switch (target.kind) {
		case 'draft': {
			const url = resolveResourceUrl(target.url);
			return url && `url:${url.normalizedUrl}`;
		}
		case 'storedBlob':
			return `object:${target.objectId}`;
		case 'reacquire':
			return `resource:${target.resourceId}`;
	}
}

/**
 * Records a batch of requests in one statement under their keys' locks, electing one lead per key that has no active
 * lead. Returns the rows that lead a pending acquisition.
 */
async function insertRequests(
	tx: NodePgDatabase,
	requests: readonly (ResourceRequest & { key: string })[],
	monitor: boolean,
): Promise<RequestRow[]> {
	if (!requests.length) return [];
	const rows = requests.map((request, ord) => {
		const { target } = request;
		const hints =
			target.kind === 'draft'
				? (target.sourceHints ?? null)
				: target.kind === 'reacquire' && (target.force || target.rederive)
					? { ...(target.force ? { force: true } : {}), ...(target.rederive ? { rederive: true } : {}) }
					: null;
		return {
			ord,
			id: request.requester === 'user' ? request.id : crypto.randomUUID(),
			target_key: request.key,
			url: target.kind === 'draft' ? target.url : null,
			stored_object_id: target.kind === 'storedBlob' ? target.objectId : null,
			hints,
			requester: request.requester,
			monitor_id: request.requester === 'monitor' ? request.monitorId : null,
			resource_id: target.kind === 'reacquire' ? target.resourceId : null,
			user_id: request.requester === 'user' ? request.userId : null,
		};
	});
	const keys = [...new Set(rows.map(({ target_key }) => target_key))];
	const { rows: written } = await tx.execute<RequestRow>(sql`
		WITH incoming AS (
			SELECT row.*, row_number() OVER (PARTITION BY row.target_key ORDER BY row.ord) AS rn
			FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS row(
				ord int, id uuid, target_key text, url text, stored_object_id uuid, hints jsonb,
				requester text, monitor_id uuid, resource_id uuid, user_id text
			)
		), active AS (
			SELECT DISTINCT target_key FROM resource_requests
			WHERE target_key = ANY(${sql.param(keys)}::text[]) AND status = 'pending' AND workflow_id IS NOT NULL
		)
		INSERT INTO resource_requests
			(id, target_key, url, stored_object_id, hints, requester, monitor_id, resource_id, user_id, workflow_id)
		SELECT
			incoming.id, incoming.target_key, incoming.url, incoming.stored_object_id, incoming.hints,
			incoming.requester, incoming.monitor_id, incoming.resource_id, incoming.user_id,
			CASE WHEN incoming.rn = 1 AND incoming.target_key NOT IN (SELECT target_key FROM active)
				THEN 'rq-' || incoming.id::text || '-a0' END
		FROM incoming
		${
			monitor
				? sql`ON CONFLICT (monitor_id, target_key) WHERE requester = 'monitor' DO NOTHING`
				: sql`ON CONFLICT (id) DO UPDATE SET
						workflow_id = COALESCE(resource_requests.workflow_id, EXCLUDED.workflow_id)
						WHERE resource_requests.status = 'pending'`
		}
		RETURNING ${REQUEST_COLUMNS}
	`);
	return written.filter((row) => row.status === 'pending' && row.workflowId);
}

/** A lead and what its workflow acquires; no params when a resync's Resource was deleted meanwhile. */
function toLead(row: RequestRow): RequestLead {
	const { id, requester, storedObjectId, resourceId, hints } = row;
	const params: ResourceProcessingTarget | null = storedObjectId
		? { kind: 'storedBlob', objectId: storedObjectId, requestId: id, requester }
		: requester !== 'resync'
			? { kind: 'draft', url: row.url!, ...(hints ? { sourceHints: hints } : {}), requestId: id, requester }
			: resourceId
				? {
						kind: 'reacquire',
						resourceId,
						...(hints?.force ? { force: true } : {}),
						...(hints?.rederive ? { rederive: true } : {}),
						requestId: id,
						requester,
					}
				: null;
	return { id, workflowId: row.workflowId!, params };
}

/**
 * Records requests, each joining the acquisition already in flight for its key or leading a new one. Returns the leads,
 * whose workflows the caller starts; starting one again is harmless.
 */
export async function recordRequests(db: NodePgDatabase, requests: readonly ResourceRequest[]): Promise<RequestLead[]> {
	const keyed = requests.flatMap((request) => {
		const key = requestKey(request.target);
		return key ? [{ ...request, key }] : [];
	});
	if (!keyed.length) return [];
	return db.transaction(async (tx) => {
		await lockKeys(
			tx,
			REQUEST_LOCK,
			keyed.map(({ key }) => key),
		);
		const monitor = keyed.filter(({ requester }) => requester === 'monitor');
		const direct = keyed.filter(({ requester }) => requester !== 'monitor');
		const leads = [...(await insertRequests(tx, direct, false)), ...(await insertRequests(tx, monitor, true))];
		return leads.map(toLead);
	});
}

/**
 * Fails the lead and every request waiting on its key, or only the lead when `alone`. A request whose Resource is
 * already written is fulfilled instead. A lead that already settled changes nothing.
 */
/**
 * The uploaded PDF request `requestId` reads, while it is still its uploader's latest pending attempt at that upload;
 * null once a newer attempt took over.
 */
export async function loadUploadAttempt(db: NodePgDatabase, objectId: string, requestId: string) {
	const { rows } = await db.execute<{ contentHash: string; fileName: string | null }>(sql`
		SELECT object.content_hash AS "contentHash", object.file_name AS "fileName"
		FROM stored_objects object
		JOIN LATERAL (
			SELECT id, status FROM resource_requests
			WHERE user_id = object.user_id AND stored_object_id = object.id
			ORDER BY created_at DESC LIMIT 1
		) latest ON true
		WHERE object.id = ${objectId}::uuid AND object.status = 'ready' AND object.origin = 'upload' AND object.media_type = ${PDF_MIME}
		  AND latest.id = ${requestId}::uuid AND latest.status = 'pending'
	`);
	return rows[0] ?? null;
}

export async function failRequests(db: NodePgDatabase, requestId: string, error: string, alone = false) {
	await db.transaction(async (tx) => {
		const key = await lockLeadKey(tx, requestId);
		if (!key) return;
		await tx.execute(sql`
		UPDATE resource_requests SET
			status = CASE WHEN resource_id IS NULL OR requester = 'resync' THEN 'failed' ELSE 'fulfilled' END,
			error = LEFT(${error}, 500), updated_at = NOW()
		WHERE status = 'pending'
		  AND (id = ${requestId}::uuid OR (
			${!alone}::boolean AND target_key = ${key}
			AND EXISTS (SELECT 1 FROM resource_requests lead WHERE lead.id = ${requestId}::uuid AND lead.status = 'pending')
		  ))
		`);
	});
}

/**
 * Rejects the entry the lead asked for, under its key's lock so none joins meanwhile, when only monitors wait for it: a
 * monitor never asks for a rejected URL again. A user or a resync waiting too keeps it. Returns whether it is rejected,
 * also when an earlier try of the same step already did.
 */
export async function rejectMonitorRequests(db: NodePgDatabase, requestId: string, quality: number): Promise<boolean> {
	return db.transaction(async (tx) => {
		const key = await lockLeadKey(tx, requestId);
		if (!key) return false;
		const { rows } = await tx.execute<{ rejected: boolean }>(sql`
			WITH rejected AS (
				UPDATE resource_requests SET
					status = 'rejected', quality_score = ${quality}::real, updated_at = NOW()
				WHERE target_key = ${key} AND status = 'pending'
				  AND NOT EXISTS (
					SELECT 1 FROM resource_requests other
					WHERE other.target_key = ${key} AND other.status = 'pending' AND other.requester <> 'monitor'
				  )
				RETURNING 1
			)
			SELECT EXISTS (SELECT 1 FROM rejected)
			    OR EXISTS (SELECT 1 FROM resource_requests WHERE id = ${requestId}::uuid AND status = 'rejected') AS rejected
		`);
		return rows[0]!.rejected;
	});
}

/** Whether a lead's Workflow is still running or queued; transient status-lookup errors leave it alive until the hard cap. */
async function isWorkflowAlive(workflowId: string): Promise<boolean> {
	try {
		const instance = await coreExports.ResourceProcessingV2Workflow.get(workflowId);
		const { status } = await instance.status();
		return LIVE_WORKFLOW_STATUSES.has(status);
	} catch (error) {
		return !/not found/i.test(error instanceof Error ? error.message : String(error));
	}
}

/** Fails leads quiet past `STALE_REQUEST` whose Workflow is no longer live (or past `HARD_STALE_REQUEST`), with their waiters. */
async function failStaleLeads(db: NodePgDatabase, limit: number): Promise<number> {
	const { rows: stale } = await db.execute<{ targetKey: string; workflowId: string; hardExpired: boolean }>(sql`
		SELECT target_key AS "targetKey", workflow_id AS "workflowId",
		       updated_at < NOW() - ${HARD_STALE_REQUEST} AS "hardExpired"
		FROM resource_requests
		WHERE status = 'pending' AND workflow_id IS NOT NULL AND updated_at < NOW() - ${STALE_REQUEST}
		ORDER BY updated_at LIMIT ${limit}
	`);
	if (!stale.length) return 0;
	const checked = await Promise.all(
		stale.map(async (lead) => ({ ...lead, dead: lead.hardExpired || !(await isWorkflowAlive(lead.workflowId)) })),
	);
	const dead = checked.filter((lead) => lead.dead);
	if (!dead.length) return 0;
	return db.transaction(async (tx) => {
		const keys = [...new Set(dead.map(({ targetKey }) => targetKey))];
		const workflowIds = [...new Set(dead.map(({ workflowId }) => workflowId))];
		await lockKeys(tx, REQUEST_LOCK, keys);
		const { rows } = await tx.execute<{ id: string }>(sql`
			WITH timed_out AS (
				SELECT target_key FROM resource_requests
				WHERE target_key = ANY(${sql.param(keys)}::text[])
				  AND workflow_id = ANY(${sql.param(workflowIds)}::text[])
				  AND status = 'pending' AND updated_at < NOW() - ${STALE_REQUEST}
			)
			UPDATE resource_requests SET
				status = CASE WHEN resource_id IS NULL OR requester = 'resync' THEN 'failed' ELSE 'fulfilled' END,
				error = 'Acquisition timed out',
				updated_at = NOW()
			WHERE status = 'pending' AND target_key IN (SELECT target_key FROM timed_out)
			RETURNING id::text
		`);
		return rows.length;
	});
}

/** Requests still waiting after their lead settled without them, such as behind a superseded upload; one per key takes over. */
async function promoteOrphanRequests(db: NodePgDatabase, limit: number): Promise<RequestLead[]> {
	const { rows: orphans } = await db.execute<{ id: string; targetKey: string }>(sql`
		SELECT DISTINCT ON (target_key) id::text, target_key AS "targetKey" FROM resource_requests waiting
		WHERE status = 'pending' AND workflow_id IS NULL AND resource_id IS NULL AND updated_at < NOW() - ${STALE_ORPHAN}
		  AND NOT EXISTS (
			SELECT 1 FROM resource_requests lead
			WHERE lead.target_key = waiting.target_key AND lead.status = 'pending' AND lead.workflow_id IS NOT NULL
		  )
		ORDER BY target_key, created_at LIMIT ${limit}
	`);
	if (!orphans.length) return [];
	return db.transaction(async (tx) => {
		await lockKeys(
			tx,
			REQUEST_LOCK,
			orphans.map(({ targetKey }) => targetKey),
		);
		const { rows } = await tx.execute<RequestRow>(sql`
			UPDATE resource_requests req SET
				workflow_id = 'rq-' || req.id::text || '-a0',
				updated_at = NOW()
			WHERE req.id = ANY(${sql.param(orphans.map(({ id }) => id))}::uuid[])
			  AND req.status = 'pending' AND req.workflow_id IS NULL
			  AND NOT EXISTS (
				SELECT 1 FROM resource_requests lead
				WHERE lead.target_key = req.target_key AND lead.status = 'pending' AND lead.workflow_id IS NOT NULL
			  )
			RETURNING ${REQUEST_COLUMNS}
		`);
		return rows.map(toLead);
	});
}

/** Starts each lead's workflow; one already started is left alone. */
async function startLeads(db: NodePgDatabase, leads: readonly RequestLead[]) {
	const instances = leads.flatMap(({ workflowId, params }) => (params ? [{ id: workflowId, params }] : []));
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
 * Crosses the discovery -> Resource boundary for every monitor. A monitor asks for each URL once, whatever came of it.
 */
export async function enqueueMonitorDrafts(db: NodePgDatabase, monitorId: string, drafts: SourceResourceDraft[]) {
	const seen = new Set<string>();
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
		console.warn({
			tag: 'MONITOR',
			msg: 'Invalid monitor draft skipped',
			monitor_id: monitorId,
			item_index: index,
			error: parsed.error.message,
		});
		return [];
	});
	const keys = targets.map(({ key }) => key);
	const asked = keys.length
		? new Set(
				(
					await db.execute<{ key: string }>(sql`
						SELECT target_key AS key FROM resource_requests
						WHERE requester = 'monitor' AND monitor_id = ${monitorId}::uuid AND target_key = ANY(${sql.param(keys)}::text[])
					`)
				).rows.map(({ key }) => key),
			)
		: new Set<string>();
	const fresh = targets.filter(({ key }) => !asked.has(key));
	const known = await findResourcesByUrls(
		db,
		fresh.map(({ url }) => url),
	);
	// A readable original only needs its discovery recorded.
	const fulfilled = fresh.flatMap(({ key, url }, index) => {
		const { resourceId } = known[index]!;
		return resourceId ? [{ key, url: url.url, resource_id: resourceId }] : [];
	});
	if (fulfilled.length)
		await db.execute(sql`
			INSERT INTO resource_requests (target_key, url, requester, monitor_id, resource_id, status)
			SELECT incoming.key, incoming.url, 'monitor', ${monitorId}::uuid, incoming.resource_id, 'fulfilled'
			FROM jsonb_to_recordset(${JSON.stringify(fulfilled)}::jsonb)
				AS incoming(key text, url text, resource_id uuid)
			ON CONFLICT (monitor_id, target_key) WHERE requester = 'monitor' DO NOTHING
		`);
	await admitRequests(
		db,
		fresh.flatMap(({ target }, index) => (known[index]!.resourceId ? [] : [{ requester: 'monitor' as const, monitorId, target }])),
	);
}

/**
 * Cron sweep: fails leads silent past the timeout and promotes waiting requests left without a lead.
 */
export async function reconcileRequests(db: NodePgDatabase) {
	const timedOut = await failStaleLeads(db, SWEEP_BATCH);
	const promoted = await promoteOrphanRequests(db, SWEEP_BATCH);
	await startLeads(db, promoted);
	if (timedOut || promoted.length)
		console.info({
			tag: 'REQUEST',
			msg: 'Request sweep',
			timed_out: timedOut,
			promoted: promoted.length,
		});
}
