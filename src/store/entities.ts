import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { EntityIdentitySource, EntityType } from '../contracts/resource-kinds';
import { lockKeys } from './db';

/**
 * Case, width, spacing, dashes and punctuation never tell two entities apart. A parenthetical qualifier,
 * the maker, does only for a single bare word ("Pi (Inflection AI)"); a longer or versioned name is
 * already specific, so "GPT-6 Astra (OpenAI)" is "GPT-6 Astra".
 */
export function normalizeEntityName(name: string): string {
	const normalized = name.normalize('NFKC').toLowerCase().trim();
	const bare = normalized.replace(/\s*\([^)]*\)\s*$/u, '');
	const specific = bare !== normalized && (/\s/u.test(bare) || /\d/u.test(bare));
	return (specific ? bare : normalized).replace(/[\s\p{Pd}_.·・'’"]+/gu, '');
}

/** `subject`: the Resource is mainly about the entity, rather than naming it in passing. */
export type ResourceEntity = Readonly<{
	name: string;
	type: EntityType;
	subject: boolean;
	/** The stored entity it is, when the text's name was settled as one. */
	id?: string;
	/** For a name that is no stored entity, the stored ones written alike that were judged different: it never becomes one of them. */
	rejected?: readonly string[];
	/** The names the text wrote it with, which find it again in later texts. */
	names: readonly string[];
}>;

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

/** First 120 chars of plain text from an untitled Resource's body, used as its example when `r.title` is null. */
const UNTITLED_EXCERPT_SQL = sql`(
	SELECT NULLIF(BTRIM(left(array_to_string(ARRAY(SELECT jsonb_path_query(body.tree, 'strict $.**.value') #>> '{}'), ' '), 120)), '')
	FROM resource_content body WHERE body.resource_id = r.id
)`;

/** Takes the most named entities due to be matched, leased so overlapping sweeps take each once. */
export async function claimUnmatchedEntities(db: NodePgDatabase, limit: number): Promise<UnmatchedEntity[]> {
	const { rows } = await db.execute<UnmatchedEntity>(sql`
		WITH claimed AS (
			UPDATE entities SET match_due_at = NOW() + ${MATCH_LEASE}
			WHERE id IN (
				SELECT id FROM entities e WHERE match_due_at <= NOW()
				ORDER BY (SELECT count(*) FROM resource_entities used WHERE used.entity_id = e.id AND used.mentioned) DESC, created_at
				LIMIT ${limit} FOR UPDATE SKIP LOCKED
			)
			RETURNING id, name, type
		)
		SELECT claimed.id::text, claimed.name, claimed.type, account.source AS scheme, account.external_id AS value, account.profile ->> 'handle' AS handle,
		       ARRAY(SELECT known.written FROM entity_aliases known WHERE known.entity_id = claimed.id ORDER BY known.written LIMIT 5) AS names,
		       (SELECT count(*)::int FROM resource_entities used WHERE used.entity_id = claimed.id AND used.mentioned) AS uses,
		       CASE WHEN account.source IS NULL THEN ARRAY(
		         SELECT r.title FROM resource_entities used JOIN resources r ON r.id = used.resource_id
		         WHERE used.entity_id = claimed.id AND used.mentioned AND r.title IS NOT NULL
		         ORDER BY used.subject DESC LIMIT 3
		       ) ELSE array_remove(ARRAY(
		         -- An untitled Resource, such as a post, shows the opening of its text instead.
		         SELECT COALESCE(r.title, ${UNTITLED_EXCERPT_SQL})
		         FROM resource_entities used
		         JOIN resources r ON r.id = used.resource_id
		         WHERE used.entity_id = claimed.id AND used.authored
		         ORDER BY r.published_date DESC NULLS LAST LIMIT 3
		       ), NULL) END AS titles
		FROM claimed
		LEFT JOIN LATERAL (SELECT * FROM entity_identities k WHERE k.entity_id = claimed.id ORDER BY k.source LIMIT 1) account ON true
	`);
	return rows;
}

/** People named at least this often whose full name a one-word name is the first or last word of. */
const FULL_NAME_MIN_USES = 3;

/** People with a full name this one-word name begins or ends, as Joe Biden for Biden, the most named first. */
export async function listFullNames(db: NodePgDatabase, id: string, name: string) {
	const { rows } = await db.execute<{ id: string; name: string; uses: number }>(sql`
		SELECT * FROM (
			SELECT person.id::text, person.name,
			       (SELECT count(*)::int FROM resource_entities used WHERE used.entity_id = person.id AND used.mentioned) AS uses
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
 * Removes entities nothing holds any more: no Resource is mainly about them and they are no account's, which is what an
 * entity is made for. A Resource read again, or removed, leaves behind those only it was about, with what merely
 * mentions them. One a day old or less is left alone, and one a
 * writer holds is skipped: a writer that finds its entity gone makes it again.
 */
export async function removeOrphanEntities(db: NodePgDatabase) {
	const { rowCount } = await db.execute(sql`
		DELETE FROM entities WHERE id IN (
			SELECT e.id FROM entities e
			WHERE e.created_at < NOW() - interval '1 day'
				AND NOT EXISTS (SELECT 1 FROM resource_entities used WHERE used.entity_id = e.id AND (used.subject OR used.authored))
				AND NOT EXISTS (SELECT 1 FROM entity_identities account WHERE account.entity_id = e.id)
			LIMIT ${ORPHAN_BATCH} FOR UPDATE SKIP LOCKED
		)
	`);
	return rowCount ?? 0;
}

/**
 * Merges `loserId` into `winnerId`: its links (a subject of either stays one), accounts and names move to the
 * winner, its URL and those that led to it now lead to the winner, and it is deleted with what stayed on it. False
 * when either is gone, merged by another sweep meanwhile.
 */
export async function mergeEntities(db: NodePgDatabase, loserId: string, winnerId: string) {
	const loser = sql`${loserId}::uuid`;
	const winner = sql`${winnerId}::uuid`;
	return db.transaction(async (tx) => {
		const { rows } = await tx.execute(sql`SELECT id FROM entities WHERE id IN (${loser}, ${winner}) ORDER BY id FOR UPDATE`);
		if (rows.length < 2) return false;
		// Move every child reference in one CTE before deleting `loser` in its own statement so `ON DELETE CASCADE` sees
		// only the remaining unmoved duplicates on `loser`.
		await tx.execute(sql`
			WITH moved_links AS (
				INSERT INTO resource_entities AS link (resource_id, entity_id, subject, mentioned, authored, author_position)
				SELECT resource_id, ${winner}, subject, mentioned, authored, author_position FROM resource_entities WHERE entity_id = ${loser}
				ON CONFLICT (resource_id, entity_id) DO UPDATE SET
					subject = link.subject OR EXCLUDED.subject,
					mentioned = link.mentioned OR EXCLUDED.mentioned,
					authored = link.authored OR EXCLUDED.authored,
					author_position = COALESCE(link.author_position, EXCLUDED.author_position)
			), moved_identities AS (
				UPDATE entity_identities SET entity_id = ${winner} WHERE entity_id = ${loser}
			), moved_aliases AS (
				INSERT INTO entity_aliases (normalized, entity_id, written)
				SELECT normalized, ${winner}, written FROM entity_aliases WHERE entity_id = ${loser}
				ON CONFLICT (normalized, entity_id) DO NOTHING
			), moved_redirects AS (
				UPDATE entity_redirects SET entity_id = ${winner} WHERE entity_id = ${loser}
			)
			INSERT INTO entity_redirects (short_id, entity_id)
			SELECT short_id, ${winner} FROM entities WHERE id = ${loser}
		`);
		await tx.execute(sql`DELETE FROM entities WHERE id = ${loser}`);
		return true;
	});
}

/** The lock namespace a new entity's name is made under, with its type: `<type>:<normalized name>`. */
const ENTITY_NAME_LOCK = 'entity-name:';

/**
 * Replaces what a Resource is about, and records each name the text used for each entity. Run inside the caller's
 * transaction. A settled entity keeps its id. A new name becomes a stored entity of its type written alike that it was
 * not judged different from, else a new one: made under a lock on its name and type, so writers making the same name
 * at once make one entity. A settled entity merged away meanwhile is found the same way, by the names it moved with.
 */
export async function replaceResourceEntities(db: NodePgDatabase, resourceId: string, entities: readonly ResourceEntity[]) {
	if (!entities.length) return;
	const rows = entities.map(({ names, ...entity }) => ({
		id: entity.id ?? null,
		name: entity.name,
		type: entity.type,
		subject: entity.subject,
		normalized: normalizeEntityName(entity.name),
		rejected: entity.rejected ?? [],
		names: names.map((name) => ({ key: normalizeEntityName(name), name: name.toLowerCase() })).filter(({ key }) => key),
	}));
	await lockKeys(
		db,
		ENTITY_NAME_LOCK,
		rows.map(({ type, normalized }) => `${type}:${normalized}`),
	);
	await db.execute(sql`
		WITH incoming AS MATERIALIZED (
			SELECT incoming.*, gen_random_uuid() AS fresh FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
			AS incoming(id uuid, name text, type text, subject boolean, normalized text, rejected jsonb, names jsonb)
		), resolved AS MATERIALIZED (
			SELECT incoming.*, COALESCE(
				(SELECT settled.id FROM entities settled WHERE settled.id = incoming.id),
				(SELECT alike.id FROM entity_aliases written JOIN entities alike ON alike.id = written.entity_id
				 WHERE written.normalized = incoming.normalized AND alike.type = incoming.type AND NOT (incoming.rejected ? alike.id::text)
				 ORDER BY (SELECT count(*) FROM resource_entities used WHERE used.entity_id = alike.id AND used.mentioned) DESC, alike.created_at
				 LIMIT 1),
				incoming.fresh
			) AS entity_id
			FROM incoming
		), created AS (
			INSERT INTO entities (id, name, type)
			SELECT entity_id, name, type FROM resolved WHERE entity_id = fresh
		), linked AS (
			INSERT INTO resource_entities AS link (resource_id, entity_id, subject, mentioned)
			SELECT DISTINCT ON (entity_id) ${resourceId}::uuid, entity_id, subject, true
			FROM resolved
			ORDER BY entity_id, subject DESC
			ON CONFLICT (resource_id, entity_id) DO UPDATE SET
				subject = EXCLUDED.subject,
				mentioned = true
		)
		INSERT INTO entity_aliases (normalized, entity_id, written)
		SELECT DISTINCT ON (written.key, resolved.entity_id) written.key, resolved.entity_id, written.name
		FROM resolved CROSS JOIN jsonb_to_recordset(resolved.names) AS written(key text, name text)
		ORDER BY written.key, resolved.entity_id
		ON CONFLICT (normalized, entity_id) DO NOTHING
	`);
}

/** The entities of the X accounts with these lowercase handles. */
export async function listHandleEntities(db: NodePgDatabase, handles: readonly string[]) {
	if (!handles.length) return [];
	const result = await db.execute<{ handle: string; id: string; name: string; type: EntityType }>(sql`
		SELECT lower(account.profile ->> 'handle') AS handle, entity.id::text, entity.name, entity.type
		FROM entity_identities account JOIN entities entity ON entity.id = account.entity_id
		WHERE account.source = 'twitter' AND lower(account.profile ->> 'handle') = ANY(${sql.param([...handles])}::text[])
	`);
	return result.rows;
}

export type EntityCandidate = Readonly<{
	/** The normalized name or the name it was found by. */
	query: string;
	id: string;
	name: string;
	type: EntityType;
	/** The platform of the account it is, if it is one's. */
	account: EntityIdentitySource | null;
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
		SELECT DISTINCT ON (found.query, e.id) found.query, e.id::text, e.name, e.type, found.score,
		       (SELECT account.source FROM entity_identities account WHERE account.entity_id = e.id ORDER BY account.source LIMIT 1) AS account,
		       (SELECT count(*)::int FROM resource_entities used WHERE used.entity_id = e.id AND used.mentioned) AS uses,
		       -- An untitled Resource, such as a post, shows the opening of its text instead.
		       (SELECT left(COALESCE(r.title, ${UNTITLED_EXCERPT_SQL}), 120)
		        FROM resources r
		        -- One link is picked before its Resource is read: ordering by the Resources read every one an entity has.
		        WHERE r.id = (SELECT top.resource_id FROM resource_entities top WHERE top.entity_id = e.id ORDER BY top.subject DESC, top.mentioned DESC LIMIT 1)) AS example
		FROM found JOIN entities e ON e.id = found.entity_id
		ORDER BY found.query, e.id, found.score DESC
	`);
	return result.rows;
}
