import { type SQL, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { entityKey, type ResourceEntity } from '../contracts/resource';
import type { EntityIdentitySource, EntityType } from '../contracts/resource-kinds';

/** An entity waiting to be matched against the others: one an account became, or one Resources name. */
export type UnmatchedEntity = Readonly<{
	id: string;
	name: string;
	type: EntityType;
	/** The account it is, if it is one. */
	scheme: EntityIdentitySource | null;
	value: string | null;
	handle: string | null;
	/** Some of the names it has been written by. */
	names: string[];
	/** How many Resources name it. */
	uses: number;
	/** Titles of the account's latest Resources, or of the Resources most about the entity. */
	titles: string[];
}>;

/** A claimed entity is not claimed again this long, so a match that died with its Worker runs again after it. */
const MATCH_LEASE = sql`interval '10 minutes'`;
/** A failed match waits this long, so an entity that keeps failing is not matched at every sweep. */
const MATCH_RETRY = sql`interval '1 day'`;

/** Takes the most named entities due to be matched, leased so overlapping sweeps take each once. */
export async function claimUnmatchedEntities(db: NodePgDatabase, limit: number): Promise<UnmatchedEntity[]> {
	const { rows } = await db.execute<UnmatchedEntity>(sql`
		WITH claimed AS (
			UPDATE entities SET match_due_at = NOW() + ${MATCH_LEASE}
			WHERE id IN (
				SELECT id FROM entities e WHERE match_due_at <= NOW()
				ORDER BY (SELECT count(*) FROM resource_entities used WHERE used.entity_id = e.id) DESC, created_at
				LIMIT ${limit} FOR UPDATE SKIP LOCKED
			)
			RETURNING id, name, type
		)
		SELECT claimed.id::text, claimed.name, claimed.type, account.source AS scheme, account.external_id AS value, account.profile ->> 'handle' AS handle,
		       ARRAY(SELECT known.written FROM entity_aliases known WHERE known.entity_id = claimed.id ORDER BY known.written LIMIT 5) AS names,
		       (SELECT count(*)::int FROM resource_entities used WHERE used.entity_id = claimed.id) AS uses,
		       CASE WHEN account.source IS NULL THEN ARRAY(
		         SELECT r.title FROM resource_entities used JOIN resources r ON r.id = used.resource_id
		         WHERE used.entity_id = claimed.id AND r.title IS NOT NULL
		         ORDER BY used.subject DESC LIMIT 3
		       ) ELSE array_remove(ARRAY(
		         -- An untitled Resource, such as a post, shows its summary instead.
		         SELECT COALESCE(r.title, (SELECT left(card.summary, 120) FROM resource_derivations card
		         WHERE card.resource_id = r.id AND card.kind = 'summary' AND card.status = 'done'
		         ORDER BY card.lang = 'en' DESC LIMIT 1))
		         FROM resource_creators creator
		         JOIN resources r ON r.id = creator.resource_id
		         WHERE creator.account_scheme = account.source AND creator.account_value = account.external_id
		         ORDER BY r.published_date DESC NULLS LAST LIMIT 3
		       ), NULL) END AS titles
		FROM claimed
		LEFT JOIN LATERAL (SELECT * FROM entity_identities k WHERE k.entity_id = claimed.id ORDER BY k.source LIMIT 1) account ON true
	`);
	return rows;
}

/** Products this product's name starts with, as Claude Opus 4.5 starts with Claude, the shortest first. */
export async function listProductLines(db: NodePgDatabase, id: string, name: string) {
	// Dashes are compared as one, since GPT‑4.1 is written with a non-breaking hyphen.
	const dashed = (value: SQL) => sql`translate(lower(${value}), '‐‑‒–—', '-----')`;
	const { rows } = await db.execute<{ id: string; key: string; name: string }>(sql`
		SELECT line.id::text, line.key, line.name FROM entities line
		WHERE line.type = 'product' AND line.id <> ${id}::uuid
			AND (starts_with(${dashed(sql`${name}`)}, ${dashed(sql`line.name`)} || ' ') OR starts_with(${dashed(sql`${name}`)}, ${dashed(sql`line.name`)} || '-'))
		ORDER BY length(line.name) LIMIT 3
	`);
	return rows;
}

/** People named at least this often whose full name a one-word name is the first or last word of. */
const FULL_NAME_MIN_USES = 3;

/** People with a full name this one-word name begins or ends, as Joe Biden for Biden, the most named first. */
export async function listFullNames(db: NodePgDatabase, id: string, name: string) {
	const { rows } = await db.execute<{ id: string; key: string; name: string; uses: number }>(sql`
		SELECT * FROM (
			SELECT person.id::text, person.key, person.name,
			       (SELECT count(*)::int FROM resource_entities used WHERE used.entity_id = person.id) AS uses
			FROM entities person
			WHERE person.type = 'person' AND person.id <> ${id}::uuid AND person.name ~ ' '
				AND (lower(split_part(person.name, ' ', 1)) = lower(${name}) OR lower(regexp_replace(person.name, '^.* ', '')) = lower(${name}))
		) full_name
		WHERE uses >= ${FULL_NAME_MIN_USES}
		ORDER BY uses DESC LIMIT 10
	`);
	return rows;
}

/** Records an entity as matched; one merged away meanwhile is gone already. */
export async function finishEntityMatch(db: NodePgDatabase, id: string) {
	await db.execute(sql`UPDATE entities SET match_due_at = NULL WHERE id = ${id}::uuid`);
}

/** Records what an entity is, once more is known than when it was made. */
export async function setEntityType(db: NodePgDatabase, id: string, type: EntityType) {
	await db.execute(sql`UPDATE entities SET type = ${type} WHERE id = ${id}::uuid`);
}

/** Puts an entity back for a later sweep, after matching it failed. */
export async function deferEntityMatch(db: NodePgDatabase, id: string) {
	await db.execute(sql`UPDATE entities SET match_due_at = NOW() + ${MATCH_RETRY} WHERE id = ${id}::uuid`);
}

/** Entities removed in one sweep. */
const ORPHAN_BATCH = 500;

/**
 * Removes entities nothing holds any more: no Resource names them, they are no account's and nobody's topic. A
 * Resource read again, or removed, leaves behind those only it named. One a day old or less is left alone, and one a
 * writer holds is skipped: a writer that finds its entity gone makes it again.
 */
export async function removeOrphanEntities(db: NodePgDatabase) {
	const { rowCount } = await db.execute(sql`
		DELETE FROM entities WHERE id IN (
			SELECT e.id FROM entities e
			WHERE e.created_at < NOW() - interval '1 day'
				AND NOT EXISTS (SELECT 1 FROM resource_entities used WHERE used.entity_id = e.id)
				AND NOT EXISTS (SELECT 1 FROM entity_identities account WHERE account.entity_id = e.id)
				AND NOT EXISTS (SELECT 1 FROM entity_follows follow WHERE follow.entity_id = e.id AND follow.removed_at IS NULL)
			LIMIT ${ORPHAN_BATCH} FOR UPDATE SKIP LOCKED
		)
	`);
	return rowCount ?? 0;
}

/**
 * Merges `loserId` into `winnerId`: its links (a subject of either stays one), accounts, names and followers move to the
 * winner, its URL and those that led to it now lead to the winner, and it is deleted with what stayed on it. False
 * when either is gone, merged by another sweep meanwhile.
 */
export async function mergeEntities(db: NodePgDatabase, loserId: string, winnerId: string) {
	const loser = sql`${loserId}::uuid`;
	const winner = sql`${winnerId}::uuid`;
	return db.transaction(async (tx) => {
		const { rows } = await tx.execute(sql`SELECT id FROM entities WHERE id IN (${loser}, ${winner}) ORDER BY id FOR UPDATE`);
		if (rows.length < 2) return false;
		await tx.execute(sql`
			INSERT INTO resource_entities AS link (resource_id, entity_id, subject)
			SELECT resource_id, ${winner}, subject FROM resource_entities WHERE entity_id = ${loser}
			ON CONFLICT (resource_id, entity_id) DO UPDATE SET subject = link.subject OR EXCLUDED.subject
		`);
		await tx.execute(sql`UPDATE entity_identities SET entity_id = ${winner} WHERE entity_id = ${loser}`);
		await tx.execute(sql`
			INSERT INTO entity_aliases (normalized, entity_id, written)
			SELECT normalized, ${winner}, written FROM entity_aliases WHERE entity_id = ${loser}
			ON CONFLICT (normalized, entity_id) DO NOTHING
		`);
		// A follower of both keeps following the winner.
		await tx.execute(sql`
			UPDATE entity_follows follow SET entity_id = ${winner}
			WHERE follow.entity_id = ${loser} AND (follow.removed_at IS NOT NULL OR NOT EXISTS (
				SELECT 1 FROM entity_follows kept WHERE kept.user_id = follow.user_id AND kept.entity_id = ${winner} AND kept.removed_at IS NULL
			))
		`);
		await tx.execute(sql`UPDATE entity_redirects SET entity_id = ${winner} WHERE entity_id = ${loser}`);
		await tx.execute(sql`INSERT INTO entity_redirects (short_id, entity_id) SELECT short_id, ${winner} FROM entities WHERE id = ${loser}`);
		await tx.execute(sql`DELETE FROM entities WHERE id = ${loser}`);
		return true;
	});
}

/**
 * Replaces what a Resource is about, and records each name the text used for each entity. Run inside the caller's transaction.
 */
export async function replaceResourceEntities(db: NodePgDatabase, resourceId: string, entities: readonly ResourceEntity[]) {
	await db.execute(sql`DELETE FROM resource_entities WHERE resource_id = ${resourceId}::uuid`);
	if (!entities.length) return;
	// Sorted keys lock entity rows in one order across concurrent writers.
	const rows = entities
		.map(({ names, ...entity }) => ({
			...entity,
			key: entity.key ?? entityKey(entity.name),
			names: names.map((name) => ({ key: entityKey(name), name: name.toLowerCase() })).filter(({ key }) => key),
		}))
		.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
	await db.execute(sql`
		WITH incoming AS (
			SELECT * FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
			AS incoming(key text, name text, type text, subject boolean, names jsonb)
		), stored AS (
			INSERT INTO entities (key, name, type)
			SELECT DISTINCT ON (key) key, name, type FROM incoming ORDER BY key, subject DESC
			ON CONFLICT (key) DO UPDATE SET key = EXCLUDED.key
			RETURNING id, key
		), linked AS (
			INSERT INTO resource_entities (resource_id, entity_id, subject)
			SELECT DISTINCT ON (stored.id) ${resourceId}::uuid, stored.id, incoming.subject
			FROM incoming JOIN stored USING (key)
			ORDER BY stored.id, incoming.subject DESC
		)
		INSERT INTO entity_aliases (normalized, entity_id, written)
		SELECT DISTINCT ON (written.key, stored.id) written.key, stored.id, written.name
		FROM incoming JOIN stored USING (key)
		CROSS JOIN jsonb_to_recordset(incoming.names) AS written(key text, name text)
		ORDER BY written.key, stored.id
		ON CONFLICT (normalized, entity_id) DO NOTHING
	`);
}

/** The entities of the X accounts with these lowercase handles. */
export async function listHandleEntities(db: NodePgDatabase, handles: readonly string[]) {
	if (!handles.length) return [];
	const result = await db.execute<{ handle: string; key: string; name: string; type: EntityType }>(sql`
		SELECT lower(account.profile ->> 'handle') AS handle, entity.key, entity.name, entity.type
		FROM entity_identities account JOIN entities entity ON entity.id = account.entity_id
		WHERE account.source = 'twitter' AND lower(account.profile ->> 'handle') = ANY(${sql.param([...handles])}::text[])
	`);
	return result.rows;
}

export type EntityCandidate = Readonly<{
	/** The name key or the name it was found by. */
	query: string;
	id: string;
	key: string;
	name: string;
	type: EntityType;
	/** How alike the name it was found by is to one of its names: 1 when the keys are the same. */
	score: number;
	/** How many Resources name it. */
	uses: number;
	/** The Resource most about it, so a reader can tell same-named entities apart. */
	example: string | null;
}>;

/** How many stored names one name may find by trigrams, before the candidates are weighed. */
const SIMILAR_NAMES = 30;

/**
 * Stored entities that may be the names: those written with one of the keys, and those with a name sharing enough
 * trigrams with one of the lowercase names (`%`, pg_trgm's similarity of at least 0.3).
 */
export async function listEntityCandidates(
	db: NodePgDatabase,
	keys: readonly string[],
	names: readonly string[],
): Promise<EntityCandidate[]> {
	if (!keys.length && !names.length) return [];
	const result = await db.execute<EntityCandidate>(sql`
		WITH found AS (
			SELECT normalized AS query, entity_id, 1::real AS score FROM entity_aliases WHERE normalized = ANY(${sql.param([...keys])}::text[])
			UNION ALL
			SELECT query.name, alike.entity_id, alike.score
			FROM unnest(${sql.param([...names])}::text[]) AS query(name)
			CROSS JOIN LATERAL (
				SELECT entity_id, similarity(written, query.name) AS score FROM entity_aliases
				WHERE written % query.name ORDER BY score DESC LIMIT ${SIMILAR_NAMES}
			) alike
		)
		SELECT DISTINCT ON (found.query, e.id) found.query, e.id::text, e.key, e.name, e.type, found.score,
		       (SELECT count(*)::int FROM resource_entities used WHERE used.entity_id = e.id) AS uses,
		       -- An untitled Resource, such as a post, shows its summary instead.
		       (SELECT left(COALESCE(r.title, (SELECT card.summary FROM resource_derivations card
		         WHERE card.resource_id = r.id AND card.kind = 'summary' AND card.status = 'done'
		         ORDER BY card.lang = 'en' DESC LIMIT 1)), 120)
		        FROM resources r
		        -- One link is picked before its Resource is read: ordering by the Resources read every one an entity has.
		        WHERE r.id = (SELECT top.resource_id FROM resource_entities top WHERE top.entity_id = e.id ORDER BY top.subject DESC LIMIT 1)) AS example
		FROM found JOIN entities e ON e.id = found.entity_id
		ORDER BY found.query, e.id, found.score DESC
	`);
	return result.rows;
}
