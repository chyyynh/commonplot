import { type SQL, sql } from 'drizzle-orm';
import { drizzle, type NodePgDatabase, nodePgRawTextTypes } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { type ResourceKindRule, resourceKindsWhere } from '../contracts/resource-kinds';

/**
 * One short-lived pool per unit of work, ended even when the work throws. A pool, not one client: concurrent work
 * would otherwise interleave its transactions on a single session, and Drizzle gives each transaction its own
 * connection only from a pool. Hyperdrive pools the origin connections behind it.
 */
export async function withCoreDb<T>(env: CoreEnv, work: (db: NodePgDatabase) => Promise<T>): Promise<T> {
	const pool = new Pool({
		connectionString: env.HYPERDRIVE.connectionString,
		// A raw `execute` reads timestamps, dates and intervals as PostgreSQL text, as Drizzle's own queries do; pg
		// alone would make them `Date`s and drop the microseconds.
		types: nodePgRawTextTypes,
		// A Worker invocation has at most six connections waiting at once; keep one free for its fetches.
		max: 5,
		connectionTimeoutMillis: 5_000,
	});
	// An idle client whose socket closed is dropped from the pool and the next query opens another; a query's own
	// failure reaches its caller. The listener only keeps the drop from being an unhandled error.
	pool.on('error', () => undefined);
	try {
		return await work(drizzle({ client: pool }));
	} finally {
		await pool.end().catch(() => undefined);
	}
}

/** Advisory lock namespace shared by every request admission and settlement on a target key. */
export const REQUEST_LOCK = 'commonplot:request:';

/** Takes the transaction's advisory locks on `prefix`-namespaced keys, deduplicated and sorted so every caller locks in one order. */
export async function lockKeys(tx: NodePgDatabase, prefix: string, keys: readonly string[]) {
	if (!keys.length) return;
	await tx.execute(sql`
		SELECT pg_advisory_xact_lock(hashtextextended(${prefix}::text || key, 0))
		FROM unnest(${sql.param([...new Set(keys)].sort())}::text[]) WITH ORDINALITY AS locks(key, ordinal)
		ORDER BY ordinal
	`);
}

/** Takes the lock on the key the request `requestId` leads, so settling never races a joiner; returns the key. */
export async function lockLeadKey(tx: NodePgDatabase, requestId: string): Promise<string | null> {
	const { rows } = await tx.execute<{ key: string }>(sql`
		SELECT target_key AS key, pg_advisory_xact_lock(hashtextextended(${REQUEST_LOCK}::text || target_key, 0))
		FROM resource_requests WHERE id = ${requestId}::uuid
	`);
	return rows[0]?.key ?? null;
}

/** A `RESOURCE_KINDS` rule as SQL: `column IN (…)` over the kinds it selects, written as literals. */
export function kindWhere(column: SQL, rule: ResourceKindRule, value = true): SQL {
	const kinds = resourceKindsWhere(rule, value);
	return kinds.length ? sql`${column} IN (${sql.raw(kinds.map((kind) => `'${kind}'`).join(', '))})` : sql`false`;
}

/** Whether a Resource has a readable original, over the `resource` alias. An untitled kind needs no title. */
export const READABLE_ORIGINAL_SQL = sql`COALESCE((${kindWhere(sql`resource.kind`, 'titled', false)} OR BTRIM(resource.title) <> '')
	AND EXISTS (SELECT 1 FROM resource_content body WHERE body.resource_id = resource.id), false)`;

/** Resource IDs matching a JSON object `{ normalizedUrl, identifiers }` by URL or identifier key. */
export const MATCHING_KEY_IDS_SQL = (entry: SQL) => sql`
	SELECT resource_id AS id FROM resource_keys WHERE scheme = 'url' AND value = ${entry}->>'normalizedUrl'
	UNION SELECT stored.resource_id AS id
	FROM jsonb_to_recordset(${entry}->'identifiers') AS incoming(scheme text, value text)
	JOIN resource_keys stored USING (scheme, value)
`;
