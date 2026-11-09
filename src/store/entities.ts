import { type SQL, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { EntityKeyScheme, EntityType } from '../contracts/resource-kinds';

/** An entity waiting to be matched against the others: one an account became, or one Resources name. */
export type UnmatchedEntity = Readonly<{
	id: string;
	name: string;
	type: EntityType;
	/** The account it is, if it is one. */
	scheme: EntityKeyScheme | null;
	value: string | null;
	handle: string | null;
	/** Its most used names. */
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
		SELECT claimed.id::text, claimed.name, claimed.type, account.scheme, account.value, account.profile ->> 'handle' AS handle,
		       ARRAY(SELECT known.name FROM entity_names known WHERE known.entity_id = claimed.id ORDER BY known.uses DESC LIMIT 5) AS names,
		       (SELECT count(*)::int FROM resource_entities used WHERE used.entity_id = claimed.id) AS uses,
		       CASE WHEN account.scheme IS NULL THEN ARRAY(
		         SELECT r.title FROM resource_entities used JOIN resources r ON r.id = used.resource_id
		         WHERE used.entity_id = claimed.id AND r.title IS NOT NULL
		         ORDER BY used.weight DESC LIMIT 3
		       ) ELSE array_remove(ARRAY(
		         -- An untitled Resource, such as a post, shows its summary instead.
		         SELECT COALESCE(r.title, (SELECT left(card.summary, 120) FROM resource_derivations card
		         WHERE card.resource_id = r.id AND card.kind = 'summary' AND card.status = 'done'
		         ORDER BY card.lang = 'en' DESC LIMIT 1))
		         FROM resource_creators creator
		         JOIN resources r ON r.id = creator.resource_id
		         WHERE creator.account_scheme = account.scheme AND creator.account_value = account.value
		         ORDER BY r.published_date DESC NULLS LAST LIMIT 3
		       ), NULL) END AS titles
		FROM claimed
		LEFT JOIN LATERAL (SELECT * FROM entity_keys k WHERE k.entity_id = claimed.id ORDER BY k.scheme LIMIT 1) account ON true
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

/** Puts an entity back for a later sweep, after matching it failed. */
export async function deferEntityMatch(db: NodePgDatabase, id: string) {
	await db.execute(sql`UPDATE entities SET match_due_at = NOW() + ${MATCH_RETRY} WHERE id = ${id}::uuid`);
}

/** Entities already judged the same as or different from this one. */
export async function listJudgedEntities(db: NodePgDatabase, id: string) {
	const { rows } = await db.execute<{ id: string }>(sql`
		SELECT CASE WHEN entity_id = ${id}::uuid THEN other_id ELSE entity_id END::text AS id
		FROM entity_judgements WHERE entity_id = ${id}::uuid OR other_id = ${id}::uuid
	`);
	return new Set(rows.map((row) => row.id));
}

/** Records that an entity is none of these. */
export async function recordDistinct(db: NodePgDatabase, id: string, others: readonly string[]) {
	if (!others.length) return;
	await db.execute(sql`
		INSERT INTO entity_judgements (entity_id, other_id, same, by)
		SELECT LEAST(${id}::uuid, other), GREATEST(${id}::uuid, other), false, 'jev'
		FROM unnest(${sql.param([...others])}::uuid[]) AS other
		ON CONFLICT (entity_id, other_id) DO UPDATE SET same = false, by = 'jev', created_at = NOW()
	`);
}

/**
 * Merges `loserId` into `winnerId`: its links (keeping the higher weight), accounts, names and followers move to the
 * winner, and it is deleted with what stayed on it. False when either is gone, merged by another sweep meanwhile.
 */
export async function mergeEntities(db: NodePgDatabase, loserId: string, winnerId: string) {
	const loser = sql`${loserId}::uuid`;
	const winner = sql`${winnerId}::uuid`;
	return db.transaction(async (tx) => {
		const { rows } = await tx.execute(sql`SELECT id FROM entities WHERE id IN (${loser}, ${winner}) ORDER BY id FOR UPDATE`);
		if (rows.length < 2) return false;
		await tx.execute(sql`
			INSERT INTO resource_entities AS link (resource_id, entity_id, weight)
			SELECT resource_id, ${winner}, weight FROM resource_entities WHERE entity_id = ${loser}
			ON CONFLICT (resource_id, entity_id) DO UPDATE SET weight = GREATEST(link.weight, EXCLUDED.weight)
		`);
		await tx.execute(sql`UPDATE entity_keys SET entity_id = ${winner} WHERE entity_id = ${loser}`);
		await tx.execute(sql`
			INSERT INTO entity_names AS known (key, entity_id, name, uses)
			SELECT key, ${winner}, name, uses FROM entity_names WHERE entity_id = ${loser}
			ON CONFLICT (key, entity_id) DO UPDATE SET uses = known.uses + EXCLUDED.uses
		`);
		// A follower of both keeps following the winner.
		await tx.execute(sql`
			UPDATE user_topics topic SET entity_id = ${winner}
			WHERE topic.entity_id = ${loser} AND (topic.removed_at IS NOT NULL OR NOT EXISTS (
				SELECT 1 FROM user_topics kept WHERE kept.user_id = topic.user_id AND kept.entity_id = ${winner} AND kept.removed_at IS NULL
			))
		`);
		await tx.execute(sql`DELETE FROM entities WHERE id = ${loser}`);
		return true;
	});
}
