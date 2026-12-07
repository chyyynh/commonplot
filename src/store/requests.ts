import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { LIST_ONCE_MONITOR_KINDS } from '../contracts/monitors';
import type { RequestTarget, ResourceProcessingTarget } from '../contracts/processing-target';
import { resolveResourceUrl } from '../contracts/resource-url';
import { lockKeys, READABLE_ORIGINAL_SQL } from './db';

/**
 * Who asked for a Resource. A monitor and a subject carrier ask once per URL; a user's import names its own request
 * id and records who asked. Where it is filed and what the inbox shows are Web's own record of the import, which reads
 * its progress from this row.
 */
type Requester =
	| Readonly<{ requester: 'monitor'; monitorId: string }>
	| Readonly<{ requester: 'subject'; parentResourceId: string; parentRevision: number }>
	| Readonly<{ requester: 'user'; id: string; userId: string }>
	| Readonly<{ requester: 'resync' }>;

export type ResourceRequest = Requester & Readonly<{ target: RequestTarget }>;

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

export type RequestLead = Readonly<{ id: string; workflowId: string; params: ResourceProcessingTarget | null }>;

/** Failed monitor requests wait this long, doubling per failure up to 30 days, before they are asked for again. */
const MONITOR_RETRY = sql`interval '1 day'`;
/** A monitor's entry that failed this often is left failed; a monitor listing it again still revives it. */
const MONITOR_RETRY_ATTEMPTS = 4;
/** A lead quiet this long is failed as timed out; a waiting request this long without a lead takes over. */
const STALE_REQUEST = sql`interval '10 minutes'`;

const REQUEST_COLUMNS = sql`id::text, target_key AS "targetKey", requester, url, stored_object_id::text AS "storedObjectId",
	resource_id::text AS "resourceId", hints, workflow_id AS "workflowId", status`;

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
 * Records the request and claims lead in one statement when no acquisition is already in flight for its key.
 * Run under the key's lock; returns the row only when it leads a pending acquisition.
 */
async function recordRequest(tx: NodePgDatabase, request: ResourceRequest & { key: string }) {
	const { target } = request;
	const id = request.requester === 'user' ? request.id : crypto.randomUUID();
	const objectId = target.kind === 'storedBlob' ? target.objectId : null;
	const hints =
		target.kind === 'draft'
			? (target.sourceHints ?? null)
			: target.kind === 'reacquire' && (target.force || target.rederive)
				? { ...(target.force ? { force: true } : {}), ...(target.rederive ? { rederive: true } : {}) }
				: null;
	const columns = {
		url: target.kind === 'draft' ? target.url : null,
		hints: hints === null ? null : JSON.stringify(hints),
		monitorId: request.requester === 'monitor' ? request.monitorId : null,
		parentResourceId: request.requester === 'subject' ? request.parentResourceId : null,
		parentRevision: request.requester === 'subject' ? request.parentRevision : null,
		resourceId: target.kind === 'reacquire' ? target.resourceId : null,
		userId: request.requester === 'user' ? request.userId : null,
	};
	const { rows } = await tx.execute<RequestRow>(sql`
		WITH active_lead AS (
			SELECT 1 FROM resource_requests
			WHERE target_key = ${request.key} AND status = 'pending' AND workflow_id IS NOT NULL
		)
		INSERT INTO resource_requests
			(id, target_key, url, stored_object_id, hints, requester, monitor_id, parent_resource_id, parent_revision, resource_id,
			 user_id, workflow_id)
		VALUES (
			${id}::uuid, ${request.key}, ${columns.url}, ${objectId}::uuid, ${columns.hints}::jsonb,
			${request.requester}, ${columns.monitorId}::uuid, ${columns.parentResourceId}::uuid, ${columns.parentRevision}::integer,
			${columns.resourceId}::uuid, ${columns.userId},
			CASE WHEN NOT EXISTS (SELECT 1 FROM active_lead) THEN 'rq-' || ${id} || '-a0' END
		)
		${
			request.requester === 'monitor'
				? sql`ON CONFLICT (monitor_id, target_key) WHERE requester = 'monitor' DO UPDATE SET
					(status, url, hints, error, retry_after, quality_score, updated_at) = ('pending', EXCLUDED.url, EXCLUDED.hints, NULL, NULL, NULL, NOW()),
					workflow_id = CASE WHEN NOT EXISTS (SELECT 1 FROM active_lead) THEN 'rq-' || resource_requests.id::text || '-a' || resource_requests.attempts END
					WHERE resource_requests.status = 'failed'`
				: request.requester === 'subject'
					? sql`ON CONFLICT (parent_resource_id, target_key) WHERE requester = 'subject' DO UPDATE SET
						(status, parent_revision, url, hints, resource_id, error, retry_after, updated_at) =
						('pending', EXCLUDED.parent_revision, EXCLUDED.url, EXCLUDED.hints, NULL, NULL, NULL, NOW()),
						workflow_id = CASE WHEN NOT EXISTS (SELECT 1 FROM active_lead) THEN 'rq-' || resource_requests.id::text || '-a' || resource_requests.attempts END
						WHERE resource_requests.status <> 'pending'`
					: sql`ON CONFLICT (id) DO UPDATE SET
						workflow_id = COALESCE(resource_requests.workflow_id, EXCLUDED.workflow_id)
						WHERE resource_requests.status = 'pending'`
		}
		RETURNING ${REQUEST_COLUMNS}
	`);
	const row = rows[0];
	return row?.status === 'pending' && row.workflowId ? row : null;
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
			'commonplot:request:',
			keyed.map(({ key }) => key),
		);
		const leads: RequestLead[] = [];
		for (const request of keyed) {
			const lead = await recordRequest(tx, request);
			if (lead) leads.push(toLead(lead));
		}
		return leads;
	});
}

/** Monitor requests a monitor listing the URL again must not repeat: done, in flight, or failed and still waiting. */
export async function settledMonitorRequestKeys(db: NodePgDatabase, monitorId: string, keys: readonly string[]) {
	if (!keys.length) return new Set<string>();
	const { rows } = await db.execute<{ key: string }>(sql`
		SELECT target_key AS key FROM resource_requests
		WHERE requester = 'monitor' AND monitor_id = ${monitorId}::uuid AND target_key = ANY(${sql.param([...keys])}::text[])
		  AND (status <> 'failed' OR retry_after IS NULL OR retry_after > NOW())
	`);
	return new Set(rows.map(({ key }) => key));
}

/**
 * Asks again for the entries of list-once monitors whose wait after a failure is over. A feed lists an entry on every
 * check, which revives it; an X window only moves forward, so a tweet whose acquisition failed is never listed again and
 * waits for this sweep. Returns the leads to start.
 */
export async function reviveFailedMonitorRequests(db: NodePgDatabase, limit: number): Promise<RequestLead[]> {
	const { rows: due } = await db.execute<{ targetKey: string }>(sql`
		SELECT target_key AS "targetKey" FROM resource_requests
		WHERE requester = 'monitor' AND status = 'failed' AND retry_after <= NOW() AND attempts < ${MONITOR_RETRY_ATTEMPTS}
		  AND monitor_id IN (SELECT id FROM monitors WHERE kind = ANY(${sql.param([...LIST_ONCE_MONITOR_KINDS])}::text[]))
		ORDER BY retry_after LIMIT ${limit}
	`);
	if (!due.length) return [];
	return db.transaction(async (tx) => {
		const keys = [...new Set(due.map(({ targetKey }) => targetKey))];
		await lockKeys(tx, 'commonplot:request:', keys);
		// Under the keys' locks: revive due failed rows and elect one lead per key that has no active lead.
		const { rows } = await tx.execute<RequestRow>(sql`
			WITH candidates AS (
				SELECT id, target_key, attempts,
				       row_number() OVER (PARTITION BY target_key ORDER BY created_at) AS rn,
				       EXISTS (
				           SELECT 1 FROM resource_requests lead
				           WHERE lead.target_key = resource_requests.target_key AND lead.status = 'pending' AND lead.workflow_id IS NOT NULL
				       ) AS has_lead
				FROM resource_requests
				WHERE requester = 'monitor' AND status = 'failed' AND retry_after <= NOW() AND attempts < ${MONITOR_RETRY_ATTEMPTS}
				  AND monitor_id IN (SELECT id FROM monitors WHERE kind = ANY(${sql.param([...LIST_ONCE_MONITOR_KINDS])}::text[]))
				  AND target_key = ANY(${sql.param(keys)}::text[])
			)
			UPDATE resource_requests req SET
				(status, error, retry_after, quality_score, updated_at) = ('pending', NULL, NULL, NULL, NOW()),
				workflow_id = CASE WHEN candidates.rn = 1 AND NOT candidates.has_lead THEN 'rq-' || candidates.id::text || '-a' || candidates.attempts END
			FROM candidates
			WHERE req.id = candidates.id
			RETURNING req.id::text, req.target_key AS "targetKey", req.requester, req.url, req.stored_object_id::text AS "storedObjectId",
			          req.resource_id::text AS "resourceId", req.hints, req.workflow_id AS "workflowId", req.status
		`);
		return rows.filter((row) => row.workflowId).map(toLead);
	});
}

/** A monitor listed a URL Core already has: its request is fulfilled without an acquisition. */
export async function recordFulfilledMonitorRequests(
	db: NodePgDatabase,
	monitorId: string,
	fulfilled: readonly Readonly<{ key: string; url: string; resourceId: string }>[],
) {
	if (!fulfilled.length) return;
	await db.execute(sql`
		INSERT INTO resource_requests AS current (target_key, url, requester, monitor_id, resource_id, status)
		SELECT incoming.key, incoming.url, 'monitor', ${monitorId}::uuid, incoming.resource_id, 'fulfilled'
		FROM jsonb_to_recordset(${JSON.stringify(fulfilled.map(({ key, url, resourceId }) => ({ key, url, resource_id: resourceId })))}::jsonb)
			AS incoming(key text, url text, resource_id uuid)
		ON CONFLICT (monitor_id, target_key) WHERE requester = 'monitor' DO UPDATE SET
			(status, resource_id, error, retry_after, updated_at) = ('fulfilled', EXCLUDED.resource_id, NULL, NULL, NOW())
		WHERE current.status = 'failed'
	`);
}

/**
 * Settling takes the lead's key lock, as joining does: a request recorded meanwhile either sees the lead pending and is
 * settled with it here, or sees it settled and leads its own acquisition. Without it a joiner could commit after this
 * settle read the waiting rows, and wait with no lead. Returns the locked key so the next statement reads a fresh snapshot.
 */
async function lockLeadKey(tx: NodePgDatabase, requestId: string): Promise<string | null> {
	const { rows } = await tx.execute<{ key: string }>(sql`
		SELECT target_key AS key, pg_advisory_xact_lock(hashtextextended('commonplot:request:' || target_key, 0))
		FROM resource_requests WHERE id = ${requestId}::uuid
	`);
	return rows[0]?.key ?? null;
}

/**
 * In the transaction that wrote or kept the Resource: settles every request waiting on the lead's key; a fulfilled monitor
 * request records where the Resource was discovered. A carrier whose revision is unchanged gains it as its subject. Returns
 * the carriers that gained the subject, and the user imports Web saves next.
 */
export async function fulfillRequests(tx: NodePgDatabase, requestId: string, resourceId: string, qualityScore: number | null = null) {
	const key = await lockLeadKey(tx, requestId);
	if (!key) return { carriers: [], imports: [] };
	const { rows } = await tx.execute<{ carriers: string[]; imports: string[] }>(sql`
		WITH waiting AS MATERIALIZED (
			SELECT id, requester, parent_resource_id, parent_revision
			FROM resource_requests
			WHERE target_key = ${key} AND status = 'pending'
			ORDER BY created_at
			FOR UPDATE
		), alias_key AS (
			-- The URL asked for finds this Resource next time, even when it redirected to another one.
			INSERT INTO resource_keys (resource_id, scheme, value, preferred)
			SELECT ${resourceId}::uuid, 'url', substr(${key}::text, 5), false
			WHERE ${key}::text LIKE 'url:%'
			ON CONFLICT (scheme, value) DO NOTHING
		), carriers AS (
			UPDATE resources resource SET subject_resource_id = ${resourceId}::uuid, updated_at = NOW()
			FROM waiting
			WHERE waiting.requester = 'subject'
			  AND resource.id = waiting.parent_resource_id
			  AND resource.revision = waiting.parent_revision
			  AND ${READABLE_ORIGINAL_SQL}
			  AND resource.id <> ${resourceId}::uuid
			RETURNING resource.id
		), fulfilled AS (
			UPDATE resource_requests req SET
				resource_id = ${resourceId}::uuid,
				quality_score = COALESCE(${qualityScore}::real, req.quality_score),
				updated_at = NOW(),
				status = CASE WHEN req.requester = 'subject' AND NOT EXISTS (SELECT 1 FROM carriers c WHERE c.id = req.parent_resource_id)
				              THEN 'failed' ELSE 'fulfilled' END,
				error = CASE WHEN req.requester = 'subject' AND NOT EXISTS (SELECT 1 FROM carriers c WHERE c.id = req.parent_resource_id)
				             THEN 'Subject carrier was reacquired or is no longer eligible' END
			WHERE req.id IN (SELECT id FROM waiting)
			RETURNING req.id::text, req.requester
		)
		SELECT
			COALESCE((SELECT jsonb_agg(id::text) FROM carriers), '[]'::jsonb) AS carriers,
			COALESCE((SELECT jsonb_agg(id) FROM fulfilled WHERE requester = 'user'), '[]'::jsonb) AS imports
	`);
	return rows[0] ?? { carriers: [], imports: [] };
}

/**
 * Fails the lead and every request waiting on its key, or only the lead when `alone`. A request whose Resource is
 * already written is fulfilled instead. A monitor request retries after a doubling wait; any other gives up. A lead that
 * already settled changes nothing: the requests pending on its key by then wait on another acquisition.
 */
export async function failRequests(db: NodePgDatabase, requestId: string, error: string, alone = false) {
	await db.transaction(async (tx) => {
		const key = await lockLeadKey(tx, requestId);
		if (!key) return;
		await tx.execute(sql`
		UPDATE resource_requests SET
			status = CASE WHEN resource_id IS NULL OR requester = 'resync' THEN 'failed' ELSE 'fulfilled' END,
			attempts = attempts + 1, error = LEFT(${error}, 500), updated_at = NOW(),
			retry_after = CASE WHEN requester = 'monitor' THEN NOW() + ${MONITOR_RETRY} * LEAST(power(2, attempts), 30) END
		WHERE status = 'pending'
		  AND (id = ${requestId}::uuid OR (
			${!alone}::boolean AND target_key = ${key}
			AND EXISTS (SELECT 1 FROM resource_requests lead WHERE lead.id = ${requestId}::uuid AND lead.status = 'pending')
		  ))
		`);
	});
}

/**
 * Records a monitor's judged entry on every request waiting on its key, under the key's lock so none joins meanwhile, and
 * rejects them when the score is below `min` and only monitors wait: a monitor never asks for a rejected URL again. A
 * user, a carrier or a resync waiting too keeps it. Returns the monitors whose entry was rejected, none when it was kept.
 */
export async function judgeMonitorRequests(db: NodePgDatabase, requestId: string, quality: number, min: number) {
	return db.transaction(async (tx) => {
		const key = await lockLeadKey(tx, requestId);
		if (!key) return [];
		const { rows } = await tx.execute<{ monitorId: string }>(sql`
			WITH waiting AS MATERIALIZED (
				SELECT id, requester, monitor_id FROM resource_requests
				WHERE target_key = ${key} AND status = 'pending'
				FOR UPDATE
			), verdict AS (
				SELECT ${quality}::real < ${min}::real AND count(*) > 0 AND bool_and(requester = 'monitor') AS rejected FROM waiting
			), updated AS (
				UPDATE resource_requests req SET
					quality_score = ${quality}::real, updated_at = NOW(),
					status = CASE WHEN verdict.rejected THEN 'rejected' ELSE req.status END,
					attempts = req.attempts + CASE WHEN verdict.rejected THEN 1 ELSE 0 END
				FROM verdict
				WHERE req.id IN (SELECT id FROM waiting)
				RETURNING req.monitor_id::text AS "monitorId", verdict.rejected
			)
			SELECT "monitorId" FROM updated WHERE rejected AND "monitorId" IS NOT NULL
		`);
		return rows.map(({ monitorId }) => monitorId);
	});
}

/** Fails leads quiet past `STALE_REQUEST` along with every request waiting on their keys. */
export async function failStaleLeads(db: NodePgDatabase, limit: number): Promise<number> {
	const { rows: stale } = await db.execute<{ targetKey: string }>(sql`
		SELECT target_key AS "targetKey" FROM resource_requests
		WHERE status = 'pending' AND workflow_id IS NOT NULL AND updated_at < NOW() - ${STALE_REQUEST}
		ORDER BY updated_at LIMIT ${limit}
	`);
	if (!stale.length) return 0;
	return db.transaction(async (tx) => {
		const keys = [...new Set(stale.map(({ targetKey }) => targetKey))];
		await lockKeys(tx, 'commonplot:request:', keys);
		const { rows } = await tx.execute<{ id: string }>(sql`
			WITH timed_out AS (
				SELECT target_key FROM resource_requests
				WHERE target_key = ANY(${sql.param(keys)}::text[])
				  AND status = 'pending' AND workflow_id IS NOT NULL AND updated_at < NOW() - ${STALE_REQUEST}
			)
			UPDATE resource_requests SET
				status = CASE WHEN resource_id IS NULL OR requester = 'resync' THEN 'failed' ELSE 'fulfilled' END,
				attempts = attempts + 1,
				error = 'Acquisition timed out',
				updated_at = NOW(),
				retry_after = CASE WHEN requester = 'monitor' THEN NOW() + ${MONITOR_RETRY} * LEAST(power(2, attempts), 30) END
			WHERE status = 'pending' AND target_key IN (SELECT target_key FROM timed_out)
			RETURNING id::text
		`);
		return rows.length;
	});
}

/** Requests still waiting after their lead settled without them, such as behind a superseded upload; one per key takes over. */
export async function promoteOrphanRequests(db: NodePgDatabase, limit: number): Promise<RequestLead[]> {
	const { rows: orphans } = await db.execute<{ id: string; targetKey: string }>(sql`
		SELECT DISTINCT ON (target_key) id::text, target_key AS "targetKey" FROM resource_requests waiting
		WHERE status = 'pending' AND workflow_id IS NULL AND resource_id IS NULL AND updated_at < NOW() - ${STALE_REQUEST}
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
			'commonplot:request:',
			orphans.map(({ targetKey }) => targetKey),
		);
		const { rows } = await tx.execute<RequestRow>(sql`
			UPDATE resource_requests req SET
				workflow_id = 'rq-' || req.id::text || '-a' || req.attempts,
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
