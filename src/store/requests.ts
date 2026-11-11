import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { LIST_ONCE_MONITOR_KINDS } from '../contracts/monitors';
import { IMPORT_WORKFLOW_PREFIX, type RequestTarget, type ResourceProcessingTarget } from '../contracts/processing-target';
import { resolveResourceUrl } from '../contracts/resource-url';
import { lockKeys } from './db';
import { READABLE_ORIGINAL_SQL } from './kind-sql';

/**
 * Who asked for a Resource. A monitor and a subject carrier ask once per URL; a user's import names its own request
 * id, which is the UUID in Web's handle for it, and records who asked. Where it is filed and what the inbox shows are
 * Web's own record of the import, which reads its progress from this row.
 */
type Requester =
	| Readonly<{ requester: 'monitor'; monitorId: string }>
	| Readonly<{ requester: 'subject'; parentResourceId: string; parentTextHash: string }>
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
/** A lead whose workflow is quiet this long is checked; a waiting request this long without a lead takes over. */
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

/** Records the request, or returns it again when already recorded; null when it is not waiting for an acquisition. */
async function recordRequest(tx: NodePgDatabase, request: ResourceRequest & { key: string }) {
	const { target } = request;
	const objectId = target.kind === 'storedBlob' ? target.objectId : null;
	const hints =
		target.kind === 'draft'
			? (target.sourceHints ?? null)
			: target.kind === 'reacquire' && (target.force || target.rederive)
				? { ...(target.force ? { force: true } : {}), ...(target.rederive ? { rederive: true } : {}) }
				: null;
	const columns = {
		id: request.requester === 'user' ? request.id : null,
		url: target.kind === 'draft' ? target.url : null,
		hints: hints === null ? null : JSON.stringify(hints),
		monitorId: request.requester === 'monitor' ? request.monitorId : null,
		parentResourceId: request.requester === 'subject' ? request.parentResourceId : null,
		parentTextHash: request.requester === 'subject' ? request.parentTextHash : null,
		resourceId: target.kind === 'reacquire' ? target.resourceId : null,
		userId: request.requester === 'user' ? request.userId : null,
	};
	// A monitor and a carrier ask for a URL once: asking again revives only a failed or settled request. Web redispatching
	// an import finds the request it already recorded.
	// A revived request waits again: its old workflow is settled, and claimLead gives it a fresh one.
	const { rows } = await tx.execute<RequestRow>(sql`
		INSERT INTO resource_requests
			(id, target_key, url, stored_object_id, hints, requester, monitor_id, parent_resource_id, parent_text_hash, resource_id,
			 user_id)
		VALUES (
			COALESCE(${columns.id}::uuid, gen_random_uuid()), ${request.key}, ${columns.url}, ${objectId}::uuid, ${columns.hints}::jsonb,
			${request.requester}, ${columns.monitorId}::uuid, ${columns.parentResourceId}::uuid, ${columns.parentTextHash},
			${columns.resourceId}::uuid, ${columns.userId}
		)
		${
			request.requester === 'monitor'
				? sql`ON CONFLICT (monitor_id, target_key) WHERE requester = 'monitor' DO UPDATE SET
					(status, workflow_id, url, hints, error, retry_after, quality_score, updated_at) = ('pending', NULL, EXCLUDED.url, EXCLUDED.hints, NULL, NULL, NULL, NOW())
					WHERE resource_requests.status = 'failed'`
				: request.requester === 'subject'
					? sql`ON CONFLICT (parent_resource_id, target_key) WHERE requester = 'subject' DO UPDATE SET
						(status, workflow_id, parent_text_hash, url, hints, resource_id, error, retry_after, updated_at) =
						('pending', NULL, EXCLUDED.parent_text_hash, EXCLUDED.url, EXCLUDED.hints, NULL, NULL, NULL, NOW())
						WHERE resource_requests.status <> 'pending'`
					: sql`ON CONFLICT (id) DO UPDATE SET id = EXCLUDED.id`
		}
		RETURNING ${REQUEST_COLUMNS}
	`);
	const row = rows[0];
	return row?.status === 'pending' ? row : null;
}

/** Makes a waiting request the lead of its key's acquisition, unless one is already in flight. Run under the key's lock. */
async function claimLead(tx: NodePgDatabase, row: RequestRow) {
	// Web's handle for an import is fixed by Web; Core's own requests get a fresh workflow per attempt.
	const workflowId = row.requester === 'user' ? `${IMPORT_WORKFLOW_PREFIX}${row.id}` : `rq-v1-${row.id}-${crypto.randomUUID().slice(0, 8)}`;
	const { rows } = await tx.execute<RequestRow>(sql`
		UPDATE resource_requests SET workflow_id = ${workflowId}, updated_at = NOW()
		WHERE id = ${row.id}::uuid AND status = 'pending' AND workflow_id IS NULL
		  AND NOT EXISTS (
			SELECT 1 FROM resource_requests lead
			WHERE lead.target_key = ${row.targetKey} AND lead.status = 'pending' AND lead.workflow_id IS NOT NULL
		  )
		RETURNING ${REQUEST_COLUMNS}
	`);
	return rows[0] ?? null;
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
 * whose workflows the caller starts; starting one again is harmless, and a lead whose workflow never started is restarted
 * by `reconcileRequests`.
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
			const row = await recordRequest(tx, request);
			const lead = row && (row.workflowId ? row : await claimLead(tx, row));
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
		// Under the keys' locks: a request a monitor revived meanwhile is no longer failed and stays as it is.
		const { rows } = await tx.execute<RequestRow>(sql`
			UPDATE resource_requests SET
				(status, workflow_id, error, retry_after, quality_score, updated_at) = ('pending', NULL, NULL, NULL, NULL, NOW())
			WHERE requester = 'monitor' AND status = 'failed' AND retry_after <= NOW() AND attempts < ${MONITOR_RETRY_ATTEMPTS}
			  AND monitor_id IN (SELECT id FROM monitors WHERE kind = ANY(${sql.param([...LIST_ONCE_MONITOR_KINDS])}::text[])) AND target_key = ANY(${sql.param(keys)}::text[])
			RETURNING ${REQUEST_COLUMNS}
		`);
		const leads: RequestLead[] = [];
		for (const row of rows) {
			const lead = await claimLead(tx, row);
			if (lead) leads.push(toLead(lead));
		}
		return leads;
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
 * settle read the waiting rows, and wait with no lead.
 */
async function lockLeadKey(tx: NodePgDatabase, requestId: string) {
	const { rows } = await tx.execute<{ key: string }>(sql`SELECT target_key AS key FROM resource_requests WHERE id = ${requestId}::uuid`);
	await lockKeys(
		tx,
		'commonplot:request:',
		rows.map(({ key }) => key),
	);
}

/**
 * In the transaction that wrote or kept the Resource: settles every request waiting on the lead's key; a fulfilled monitor
 * request records where the Resource was discovered. A carrier whose text is unchanged gains it as its subject. Returns
 * the carriers that gained the subject, and the user imports Web saves next.
 */
export async function fulfillRequests(tx: NodePgDatabase, requestId: string, resourceId: string) {
	await lockLeadKey(tx, requestId);
	const { rows } = await tx.execute<{
		id: string;
		requester: Requester['requester'];
		parentResourceId: string | null;
		parentTextHash: string | null;
	}>(sql`
		SELECT waiting.id::text, waiting.requester,
		       waiting.parent_resource_id::text AS "parentResourceId", waiting.parent_text_hash AS "parentTextHash"
		FROM resource_requests lead
		JOIN resource_requests waiting ON waiting.target_key = lead.target_key AND waiting.status = 'pending'
		WHERE lead.id = ${requestId}::uuid
		ORDER BY waiting.created_at
		FOR UPDATE OF waiting
	`);
	// The URL asked for finds this Resource next time, even when it redirected to another one.
	await tx.execute(sql`
		INSERT INTO resource_keys (resource_id, scheme, value, preferred)
		SELECT resource.id, 'url', substr(lead.target_key, 5), false
		FROM resource_requests lead JOIN resources resource ON resource.id = ${resourceId}::uuid
		WHERE lead.id = ${requestId}::uuid AND lead.target_key LIKE 'url:%'
		ON CONFLICT (scheme, value) DO NOTHING
	`);
	if (!rows.length) return { carriers: [], imports: [] };
	const subjects = rows.filter(({ requester }) => requester === 'subject');
	const carriers = subjects.length
		? (
				await tx.execute<{ id: string }>(sql`
					UPDATE resources resource SET subject_resource_id = ${resourceId}::uuid, updated_at = NOW()
					FROM jsonb_to_recordset(${JSON.stringify(subjects.map(({ parentResourceId, parentTextHash }) => ({ id: parentResourceId, hash: parentTextHash })))}::jsonb)
					     AS parent(id uuid, hash text)
					WHERE resource.id = parent.id AND resource.text_hash = parent.hash
					  AND ${READABLE_ORIGINAL_SQL}
					  AND resource.id <> ${resourceId}::uuid
					RETURNING resource.id::text
				`)
			).rows.map(({ id }) => id)
		: [];
	await tx.execute(sql`
		UPDATE resource_requests SET
			resource_id = ${resourceId}::uuid, updated_at = NOW(),
			status = CASE WHEN requester = 'subject' AND NOT (parent_resource_id = ANY(${sql.param(carriers)}::uuid[])) THEN 'failed'
			              ELSE 'fulfilled' END,
			error = CASE WHEN requester = 'subject' AND NOT (parent_resource_id = ANY(${sql.param(carriers)}::uuid[]))
			             THEN 'Subject carrier was reacquired or is no longer eligible' END
		WHERE id = ANY(${sql.param(rows.map(({ id }) => id))}::uuid[])
	`);
	return { carriers, imports: rows.flatMap(({ id, requester }) => (requester === 'user' ? [id] : [])) };
}

/**
 * Fails the lead and every request waiting on its key, or only the lead when `alone`. A request whose Resource is
 * already written is fulfilled instead. A monitor request retries after a doubling wait; any other gives up. A lead that
 * already settled changes nothing: the requests pending on its key by then wait on another acquisition.
 */
export async function failRequests(db: NodePgDatabase, requestId: string, error: string, alone = false) {
	await db.transaction(async (tx) => {
		await lockLeadKey(tx, requestId);
		await tx.execute(sql`
		UPDATE resource_requests SET
			status = CASE WHEN resource_id IS NULL OR requester = 'resync' THEN 'failed' ELSE 'fulfilled' END,
			attempts = attempts + 1, error = LEFT(${error}, 500), updated_at = NOW(),
			retry_after = CASE WHEN requester = 'monitor' THEN NOW() + ${MONITOR_RETRY} * LEAST(power(2, attempts), 30) END
		WHERE status = 'pending'
		  AND (id = ${requestId}::uuid OR (${!alone} AND target_key = (
			SELECT target_key FROM resource_requests WHERE id = ${requestId}::uuid AND status = 'pending'
		  )))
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
		const { rows } = await tx.execute<{ key: string }>(sql`SELECT target_key AS key FROM resource_requests WHERE id = ${requestId}::uuid`);
		const key = rows[0]?.key;
		if (!key) return [];
		await lockKeys(tx, 'commonplot:request:', [key]);
		const { rows: waiting } = await tx.execute<{ id: string; requester: Requester['requester']; monitorId: string | null }>(sql`
			SELECT id::text, requester, monitor_id::text AS "monitorId" FROM resource_requests
			WHERE target_key = ${key} AND status = 'pending' FOR UPDATE
		`);
		const rejected = quality < min && waiting.length > 0 && waiting.every(({ requester }) => requester === 'monitor');
		await tx.execute(sql`
			UPDATE resource_requests SET quality_score = ${quality}, updated_at = NOW(),
				status = CASE WHEN ${rejected} THEN 'rejected' ELSE status END,
				attempts = attempts + CASE WHEN ${rejected} THEN 1 ELSE 0 END
			WHERE id = ANY(${sql.param(waiting.map(({ id }) => id))}::uuid[])
		`);
		return rejected ? waiting.map(({ monitorId }) => monitorId!) : [];
	});
}

/** Leads whose workflow has been quiet a while, touched so the next sweep checks others first. */
export async function claimStaleLeads(db: NodePgDatabase, limit: number) {
	const { rows } = await db.execute<RequestRow>(sql`
		UPDATE resource_requests SET updated_at = NOW()
		WHERE id IN (
			SELECT id FROM resource_requests
			WHERE status = 'pending' AND workflow_id IS NOT NULL AND updated_at < NOW() - ${STALE_REQUEST}
			ORDER BY updated_at LIMIT ${limit}
			FOR UPDATE SKIP LOCKED
		)
		RETURNING ${REQUEST_COLUMNS}
	`);
	return rows.map(toLead);
}

/** Requests still waiting after their lead settled without them, such as behind a superseded upload; one per key takes over. */
export async function promoteOrphanRequests(db: NodePgDatabase, limit: number) {
	const { rows } = await db.execute<RequestRow>(sql`
		SELECT DISTINCT ON (target_key) ${REQUEST_COLUMNS} FROM resource_requests waiting
		WHERE status = 'pending' AND workflow_id IS NULL AND resource_id IS NULL AND updated_at < NOW() - ${STALE_REQUEST}
		  AND NOT EXISTS (
			SELECT 1 FROM resource_requests lead
			WHERE lead.target_key = waiting.target_key AND lead.status = 'pending' AND lead.workflow_id IS NOT NULL
		  )
		ORDER BY target_key, created_at LIMIT ${limit}
	`);
	if (!rows.length) return [];
	return db.transaction(async (tx) => {
		await lockKeys(
			tx,
			'commonplot:request:',
			rows.map(({ targetKey }) => targetKey),
		);
		const leads: RequestLead[] = [];
		for (const row of rows) {
			const lead = await claimLead(tx, row);
			if (lead) leads.push(toLead(lead));
		}
		return leads;
	});
}
