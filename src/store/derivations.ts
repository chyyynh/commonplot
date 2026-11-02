import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import {
	AUTOMATIC_TRANSLATION_LANGS,
	CONTENT_TRANSLATION_LANGS,
	type ContentTranslationLang,
	type SummaryLang,
} from '../contracts/languages';
import { entityKey, type ResourceEntity } from '../contracts/resource';
import { type EntityType, RESOURCE_KINDS, type ResourceKind, type ResourcePlatform } from '../contracts/resource-kinds';
import { isWrittenInOriginal } from '../contracts/resource-language';
import { PDF_MIME } from '../contracts/storage-keys';

/**
 * What Core derives from an original after it is written; each lands, fails and retries on its own. A `summary` row is
 * the Resource's card in its language, `{ title?, summary }`: every titled Resource has one in each summary language,
 * and its title is there unless the original is already in that language. A `translation` row is the content alone,
 * written by its own Workflow where content translates automatically or a reader asked for it.
 */
export type Derivation = Readonly<
	{ kind: 'summary'; lang: SummaryLang } | { kind: 'entities'; lang: '' } | { kind: 'translation'; lang: ContentTranslationLang }
>;

/** A `summary` row's output. */
export type SummaryCard = Readonly<{ title?: string; summary: string }>;

/** A pending derivation belongs to the attempt that wrote its original this long before the sweep may take it. */
const DERIVATION_LEASE = sql`interval '15 minutes'`;
/**
 * After this many started attempts a derivation waits for the next acquisition of its original. `attempts` counts the
 * Workflows started for a derivation's text, so each is named by its number and none is ever started twice.
 */
const MAX_DERIVATION_ATTEMPTS = 5;

/**
 * In the transaction that writes an original: the derivations it needs wait for that text, and any other is dropped.
 * One already done for the same text stays done. Returns those now pending.
 */
export async function requireDerivations(tx: NodePgDatabase, resourceId: string, required: readonly Derivation[]) {
	const kinds = required.map(({ kind }) => kind);
	const langs = required.map(({ lang }) => lang);
	await tx.execute(sql`
		DELETE FROM resource_derivations
		WHERE resource_id = ${resourceId}::uuid
		  AND (kind, lang) NOT IN (SELECT * FROM unnest(${sql.param(kinds)}::text[], ${sql.param(langs)}::text[]))
	`);
	if (!required.length) return [];
	const { rows } = await tx.execute<Derivation>(sql`
		INSERT INTO resource_derivations AS current (resource_id, kind, lang, input_hash, status, attempts, retry_at, error, output, updated_at)
		-- The attempt writing the original derives its card and entities itself and holds their lease; a translation is
		-- started by whoever claims it first, so it is due at once.
		SELECT resource.id, required.kind, required.lang, resource.text_hash, 'pending', 0,
		       CASE WHEN required.kind = 'translation' THEN NOW() ELSE NOW() + ${DERIVATION_LEASE} END, NULL, NULL, NOW()
		FROM resources resource CROSS JOIN unnest(${sql.param(kinds)}::text[], ${sql.param(langs)}::text[]) AS required(kind, lang)
		WHERE resource.id = ${resourceId}::uuid
		ON CONFLICT (resource_id, kind, lang) DO UPDATE SET
			(input_hash, status, retry_at, error, updated_at) = (EXCLUDED.input_hash, 'pending', EXCLUDED.retry_at, NULL, NOW()),
			-- The same text keeps its count, so its next attempt has a name not used before.
			attempts = CASE WHEN current.input_hash = EXCLUDED.input_hash THEN current.attempts ELSE 0 END,
			-- A translation merges its parts onto the same text, so a new text starts from nothing.
			output = CASE WHEN current.input_hash = EXCLUDED.input_hash THEN current.output END
		WHERE current.input_hash <> EXCLUDED.input_hash OR current.status <> 'done'
		RETURNING kind, lang
	`);
	return rows;
}

/** Locks the Resource while its text is still the one a derivation read; null once it was replaced. */
async function lockDerivedText(tx: NodePgDatabase, resourceId: string, inputHash: string) {
	const { rows } = await tx.execute<{ scope: 'corpus' | 'private' }>(sql`
		SELECT scope FROM resources WHERE id = ${resourceId}::uuid AND text_hash = ${inputHash} FOR UPDATE
	`);
	return rows[0] ?? null;
}

/** Settles a derivation of the text `inputHash` names as done; without an `output` it keeps the one it has. */
export async function settleDerivation(
	tx: NodePgDatabase,
	resourceId: string,
	{ kind, lang }: Derivation,
	inputHash: string,
	output: unknown = null,
) {
	await tx.execute(sql`
		UPDATE resource_derivations SET status = 'done', output = COALESCE(${output === null ? null : JSON.stringify(output)}::jsonb, output),
			retry_at = NULL, error = NULL, updated_at = NOW()
		WHERE resource_id = ${resourceId}::uuid AND kind = ${kind} AND lang = ${lang} AND input_hash = ${inputHash}
	`);
}

/** Records a card of the text `inputHash` names; false when that text was replaced meanwhile. */
export async function completeSummary(db: NodePgDatabase, resourceId: string, inputHash: string, lang: SummaryLang, card: SummaryCard) {
	return db.transaction(async (tx) => {
		if (!(await lockDerivedText(tx, resourceId, inputHash))) return false;
		await settleDerivation(tx, resourceId, { kind: 'summary', lang }, inputHash, card);
		return true;
	});
}

/** Replaces what a corpus Resource is about; false when its text was replaced meanwhile. */
export async function completeEntities(db: NodePgDatabase, resourceId: string, inputHash: string, entities: readonly ResourceEntity[]) {
	return db.transaction(async (tx) => {
		const resource = await lockDerivedText(tx, resourceId, inputHash);
		if (resource?.scope !== 'corpus') return false;
		await replaceResourceEntities(tx, resourceId, entities);
		await settleDerivation(tx, resourceId, { kind: 'entities', lang: '' }, inputHash);
		return true;
	});
}

/**
 * Records a failed derivation; it runs again after a doubling wait, until its attempts are spent. Given its `attempt`,
 * a failure lands only while that attempt is the row's latest, so a stale one never undoes the attempt that followed it.
 */
export async function failDerivation(
	db: NodePgDatabase,
	resourceId: string,
	{ kind, lang }: Derivation,
	inputHash: string,
	error: string,
	attempt?: number,
) {
	await db.execute(sql`
		UPDATE resource_derivations SET
			status = 'failed', error = LEFT(${error}, 500), updated_at = NOW(),
			retry_at = CASE WHEN attempts >= ${MAX_DERIVATION_ATTEMPTS} THEN NULL
			                ELSE NOW() + interval '30 minutes' * power(2, attempts) END
		WHERE resource_id = ${resourceId}::uuid AND kind = ${kind} AND lang = ${lang} AND input_hash = ${inputHash}
		  -- A stale attempt failing late never undoes one that landed.
		  AND status <> 'done'
		  AND (${attempt ?? null}::int IS NULL OR attempts = ${attempt ?? null}::int)
	`);
}

type LeasedDerivation = Derivation & Readonly<{ resourceId: string; inputHash: string; attempts: number }>;

/** Started attempts whose lease ran out before they settled: each may have died, or may still be running. */
export async function loadExpiredLeases(db: NodePgDatabase, limit: number): Promise<LeasedDerivation[]> {
	const { rows } = await db.execute<LeasedDerivation>(sql`
		SELECT derivation.resource_id::text AS "resourceId", derivation.kind, derivation.lang,
		       derivation.input_hash AS "inputHash", derivation.attempts
		FROM resource_derivations derivation
		JOIN resources resource ON resource.id = derivation.resource_id AND resource.text_hash = derivation.input_hash
		WHERE derivation.status = 'pending' AND derivation.retry_at <= NOW() AND derivation.attempts >= 1
		ORDER BY derivation.retry_at
		LIMIT ${limit}
	`);
	return rows;
}

/** Leases an attempt that is still running again, unless another has started meanwhile. */
export async function extendLease(db: NodePgDatabase, { resourceId, kind, lang, inputHash, attempts }: LeasedDerivation) {
	await db.execute(sql`
		UPDATE resource_derivations SET retry_at = NOW() + ${DERIVATION_LEASE}
		WHERE resource_id = ${resourceId}::uuid AND kind = ${kind} AND lang = ${lang} AND input_hash = ${inputHash}
		  AND status = 'pending' AND attempts = ${attempts}
	`);
}

type DueDerivation = Derivation & Readonly<{ resourceId: string; inputHash: string; attempts: number }>;

/**
 * Takes derivations whose attempt never settled or whose wait is over, leasing them so the next sweep skips them.
 * `attempts` is the number of the attempt each now starts.
 */
export async function claimDueDerivations(db: NodePgDatabase, limit: number): Promise<DueDerivation[]> {
	const { rows } = await db.execute<DueDerivation>(sql`
		UPDATE resource_derivations derivation SET retry_at = NOW() + ${DERIVATION_LEASE}, attempts = derivation.attempts + 1
		FROM (
			SELECT due.resource_id, due.kind, due.lang
			FROM resource_derivations due
			JOIN resources resource ON resource.id = due.resource_id AND resource.text_hash = due.input_hash
			WHERE due.status <> 'done' AND due.retry_at <= NOW()
			ORDER BY due.retry_at
			LIMIT ${limit}
			FOR UPDATE OF due SKIP LOCKED
		) claimed
		WHERE derivation.resource_id = claimed.resource_id AND derivation.kind = claimed.kind AND derivation.lang = claimed.lang
		RETURNING derivation.resource_id::text AS "resourceId", derivation.kind, derivation.lang, derivation.input_hash AS "inputHash",
		          derivation.attempts
	`);
	return rows;
}

/** More than any derivation reads (a summary 10k, entities 20k), so a long original never bloats the step's checkpoint. */
const DERIVATION_SOURCE_MAX_CHARS = 20_000;

/** What a derivation reads from a stored original. */
export type DerivationSource = Readonly<{
	kind: ResourceKind;
	resourcePlatform: ResourcePlatform | null;
	originalLang: string;
	source: string;
	/** The byline's names in order. */
	byline: string[];
	title: string | null;
	/** What the source said about itself; a hint for a summary, never one. */
	description: string | null;
	content: string;
}>;

/** The stored original a derivation reads, while it is still the text that derivation was required for. */
export async function loadDerivationSource(db: NodePgDatabase, resourceId: string, inputHash: string) {
	const { rows } = await db.execute<DerivationSource>(sql`
		SELECT resource.kind, resource.resource_platform AS "resourcePlatform", resource.original_lang AS "originalLang",
		       COALESCE(resource.source_name, '') AS source,
		       ARRAY(SELECT creator.name FROM resource_creators creator WHERE creator.resource_id = resource.id ORDER BY creator.position) AS byline,
		       resource.title, resource.description, LEFT(COALESCE(body.markdown, ''), ${DERIVATION_SOURCE_MAX_CHARS}::integer) AS content
		FROM resources resource
		LEFT JOIN resource_content body ON body.resource_id = resource.id
		WHERE resource.id = ${resourceId}::uuid AND resource.text_hash = ${inputHash}
	`);
	return rows[0] ?? null;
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
			AS incoming(key text, name text, type text, weight real, names jsonb)
		), stored AS (
			INSERT INTO entities (key, name, type)
			SELECT DISTINCT ON (key) key, name, type FROM incoming ORDER BY key, weight DESC
			ON CONFLICT (key) DO UPDATE SET key = EXCLUDED.key
			RETURNING id, key
		), linked AS (
			INSERT INTO resource_entities (resource_id, entity_id, weight)
			SELECT DISTINCT ON (stored.id) ${resourceId}::uuid, stored.id, incoming.weight
			FROM incoming JOIN stored USING (key)
			ORDER BY stored.id, incoming.weight DESC
		)
		INSERT INTO entity_names AS known (key, entity_id, name, uses)
		SELECT DISTINCT ON (written.key, stored.id) written.key, stored.id, written.name, 1
		FROM incoming JOIN stored USING (key)
		CROSS JOIN jsonb_to_recordset(incoming.names) AS written(key text, name text)
		ORDER BY written.key, stored.id
		ON CONFLICT (key, entity_id) DO UPDATE SET uses = known.uses + 1
	`);
}

/** The entities of the X accounts with these lowercase handles. */
export async function listHandleEntities(db: NodePgDatabase, handles: readonly string[]) {
	if (!handles.length) return [];
	const result = await db.execute<{ handle: string; key: string; name: string; type: EntityType }>(sql`
		SELECT lower(account.profile ->> 'handle') AS handle, entity.key, entity.name, entity.type
		FROM entity_keys account JOIN entities entity ON entity.id = account.entity_id
		WHERE account.scheme = 'twitter' AND lower(account.profile ->> 'handle') = ANY(${sql.param([...handles])}::text[])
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
			SELECT key AS query, entity_id, 1::real AS score FROM entity_names WHERE key = ANY(${sql.param([...keys])}::text[])
			UNION ALL
			SELECT query.name, alike.entity_id, alike.score
			FROM unnest(${sql.param([...names])}::text[]) AS query(name)
			CROSS JOIN LATERAL (
				SELECT entity_id, similarity(name, query.name) AS score FROM entity_names
				WHERE name % query.name ORDER BY score DESC LIMIT ${SIMILAR_NAMES}
			) alike
		)
		SELECT DISTINCT ON (found.query, e.id) found.query, e.id::text, e.key, e.name, e.type, found.score,
		       (SELECT count(*)::int FROM resource_entities used WHERE used.entity_id = e.id) AS uses,
		       (SELECT left(COALESCE(r.title, body.markdown), 120)
		        FROM resource_entities top
		        JOIN resources r ON r.id = top.resource_id
		        LEFT JOIN resource_content body ON body.resource_id = r.id
		        WHERE top.entity_id = e.id
		        ORDER BY top.weight DESC LIMIT 1) AS example
		FROM found JOIN entities e ON e.id = found.entity_id
		ORDER BY found.query, e.id, found.score DESC
	`);
	return result.rows;
}

// Translations: which Resources' content translates, and into what

export type ResourceTranslationCandidate = Readonly<{
	fileType: string | null;
	kind: ResourceKind;
	originalLang: string;
	resourcePlatform: ResourcePlatform | null;
	scope: 'corpus' | 'private';
	url: string | null;
}>;

/** The one translation policy: whose content may be translated into `lang`. */
export function isTranslatable(candidate: ResourceTranslationCandidate, lang: ContentTranslationLang): boolean {
	if (isWrittenInOriginal(candidate.originalLang, lang)) return false;
	// A private file Resource exists only while its upload is in the owner's library: Web deletes it with the upload.
	if (candidate.scope === 'private') {
		return candidate.kind === 'file' && candidate.fileType === PDF_MIME && candidate.resourcePlatform === null && candidate.url === null;
	}
	return (
		Boolean(candidate.url) &&
		RESOURCE_KINDS[candidate.kind].translatable &&
		(candidate.fileType !== PDF_MIME || (candidate.kind === 'paper' && candidate.resourcePlatform === null))
	);
}

const CANDIDATE_COLUMNS = sql`resource.id::text, resource.text_hash AS "textHash", resource.kind, resource.scope, resource.url,
	resource.file_type AS "fileType", resource.resource_platform AS "resourcePlatform", resource.original_lang AS "originalLang"`;

/** Longer automatic translations wait for a reader to request and pay for them. */
const MAX_AUTOMATIC_CONTENT_CHARACTERS = 150_000;

type ResourceTranslationInput = ResourceTranslationCandidate & {
	id: string;
	/** The card's title in the target language, else the original's; with `summary`, context for the content. */
	title: string;
	/** The card's summary in the target language, when derived already. */
	summary: string | null;
	content: string;
	hasTranslatedContent: boolean;
};

/** What a translation of the text `inputHash` names reads; null once that text is replaced or it is not translatable. */
export async function loadResourceTranslationInput(
	db: NodePgDatabase,
	resourceId: string,
	inputHash: string,
	lang: ContentTranslationLang,
): Promise<ResourceTranslationInput | null> {
	const result = await db.execute<ResourceTranslationInput>(sql`
		SELECT
			${CANDIDATE_COLUMNS},
			COALESCE(NULLIF(BTRIM(card.output->>'title'), ''), resource.title, '') AS title,
			card.output->>'summary' AS summary,
			COALESCE(original.markdown, '') AS content,
			translation.output->>'content' IS NOT NULL AS "hasTranslatedContent"
		FROM resources resource
		LEFT JOIN resource_content original ON original.resource_id = resource.id
		LEFT JOIN resource_derivations card
		  ON card.resource_id = resource.id AND card.kind = 'summary' AND card.lang = ${lang} AND card.status = 'done'
		LEFT JOIN resource_derivations translation
		  ON translation.resource_id = resource.id AND translation.kind = 'translation' AND translation.lang = ${lang}
		 AND translation.status = 'done'
		WHERE resource.id = ${resourceId}::uuid AND resource.text_hash = ${inputHash}
	`);
	const row = result.rows[0];
	return row && isTranslatable(row, lang) ? row : null;
}

/** Writes a content translation of the text `textHash` names; false once that text is gone. */
export async function persistMachineTranslation(
	db: NodePgDatabase,
	resourceId: string,
	textHash: string,
	lang: ContentTranslationLang,
	content: string,
): Promise<boolean> {
	const result = await db.execute<{ resource_id: string }>(sql`
		INSERT INTO resource_derivations AS current (resource_id, kind, lang, input_hash, status, attempts, output, updated_at)
		SELECT resource.id, 'translation', ${lang}, ${textHash}, 'done', 0,
		       jsonb_build_object('content', ${content}::text), NOW()
		FROM resources resource
		WHERE resource.id = ${resourceId}::uuid AND resource.text_hash = ${textHash}
		FOR UPDATE OF resource
		ON CONFLICT (resource_id, kind, lang) DO UPDATE SET
			output = EXCLUDED.output, input_hash = EXCLUDED.input_hash, status = 'done', retry_at = NULL, error = NULL, updated_at = NOW()
		RETURNING resource_id::text
	`);
	return result.rows.length > 0;
}

/**
 * Monitor discoveries, and the subjects their carriers point at, translate in full into the automatic languages at the
 * operator's cost. Everything else translates its content only when a reader asks for it.
 */
const AUTOMATIC_CONTENT_TRANSLATION_SQL = sql`(
	EXISTS (
		SELECT 1 FROM resource_requests discovery
		WHERE discovery.requester = 'monitor' AND discovery.status = 'fulfilled'
		  AND (discovery.resource_id = resource.id
		       OR discovery.resource_id IN (SELECT carrier.id FROM resources carrier WHERE carrier.subject_resource_id = resource.id))
	)
	AND COALESCE(LENGTH(original.markdown), 0) <= ${MAX_AUTOMATIC_CONTENT_CHARACTERS}
)`;

type StoredTranslationCandidate = ResourceTranslationCandidate &
	Readonly<{
		id: string;
		textHash: string;
		hasContent: boolean;
		hasTranslatedContent: boolean;
		settled: boolean;
		automatic: boolean;
		translated: boolean;
	}>;

/**
 * A stored Resource whose content translates into `lang`: whether it does so automatically, has a done translation
 * (`hasTranslatedContent`), has one settled with nothing to write (`settled` without content), or has a translation of
 * this text in any state (`translated`).
 */
export async function loadTranslationCandidate(
	db: NodePgDatabase,
	resourceId: string,
	lang: ContentTranslationLang,
): Promise<StoredTranslationCandidate | null> {
	const result = await db.execute<StoredTranslationCandidate>(sql`
		SELECT ${CANDIDATE_COLUMNS},
		       BTRIM(COALESCE(original.markdown, '')) <> '' AS "hasContent",
		       COALESCE(translation.status = 'done' AND translation.output->>'content' IS NOT NULL, false) AS "hasTranslatedContent",
		       COALESCE(translation.status = 'done' AND translation.input_hash = resource.text_hash, false) AS settled,
		       ${(AUTOMATIC_TRANSLATION_LANGS as readonly string[]).includes(lang) ? AUTOMATIC_CONTENT_TRANSLATION_SQL : sql`false`} AS automatic,
		       COALESCE(translation.input_hash = resource.text_hash, false) AS translated
		FROM resources resource
		LEFT JOIN resource_content original ON original.resource_id = resource.id
		LEFT JOIN resource_derivations translation
		  ON translation.resource_id = resource.id AND translation.kind = 'translation' AND translation.lang = ${lang}
		WHERE resource.id = ${resourceId}::uuid
		  AND resource.text_hash IS NOT NULL
	`);
	const row = result.rows[0];
	return row && isTranslatable(row, lang) ? row : null;
}

/**
 * The content translations a written original waits for, in the transaction that wrote it: where its content
 * translates automatically, or to keep one a reader already has of this text.
 */
export async function requiredTranslations(tx: NodePgDatabase, resourceId: string): Promise<Derivation[]> {
	const { rows } = await tx.execute<ResourceTranslationCandidate & { automatic: boolean; translatedLangs: string[] }>(sql`
		SELECT ${CANDIDATE_COLUMNS}, ${AUTOMATIC_CONTENT_TRANSLATION_SQL} AS automatic,
		       ARRAY(SELECT translation.lang FROM resource_derivations translation
		             WHERE translation.resource_id = resource.id AND translation.kind = 'translation'
		               AND translation.input_hash = resource.text_hash) AS "translatedLangs"
		FROM resources resource
		LEFT JOIN resource_content original ON original.resource_id = resource.id
		WHERE resource.id = ${resourceId}::uuid AND resource.text_hash IS NOT NULL
	`);
	const row = rows[0];
	if (!row) return [];
	return CONTENT_TRANSLATION_LANGS.filter(
		(lang) =>
			isTranslatable(row, lang) &&
			((row.automatic && (AUTOMATIC_TRANSLATION_LANGS as readonly string[]).includes(lang)) || row.translatedLangs.includes(lang)),
	).map((lang) => ({ kind: 'translation', lang }));
}

/**
 * Claims the `lang` translation of the text `textHash` names for one new attempt, returning its number, or null when
 * it is done or another attempt holds it. A first request opens its row, so the row alone says whether it is on its
 * way; a failed one is claimed again at once, since someone asked.
 */
export async function claimTranslation(db: NodePgDatabase, resourceId: string, textHash: string, lang: ContentTranslationLang) {
	const { rows } = await db.execute<{ attempts: number }>(sql`
		INSERT INTO resource_derivations AS current (resource_id, kind, lang, input_hash, status, attempts, retry_at, error, output, updated_at)
		SELECT resource.id, 'translation', ${lang}, resource.text_hash, 'pending', 1, NOW() + ${DERIVATION_LEASE}, NULL, NULL, NOW()
		FROM resources resource
		WHERE resource.id = ${resourceId}::uuid AND resource.text_hash = ${textHash}
		ON CONFLICT (resource_id, kind, lang) DO UPDATE SET
			(input_hash, status, retry_at, error, updated_at) = (EXCLUDED.input_hash, 'pending', EXCLUDED.retry_at, NULL, NOW()),
			attempts = CASE WHEN current.input_hash = EXCLUDED.input_hash THEN current.attempts + 1 ELSE 1 END,
			output = CASE WHEN current.input_hash = EXCLUDED.input_hash THEN current.output END
		WHERE current.input_hash <> EXCLUDED.input_hash
		   OR current.status = 'failed'
		   OR (current.status = 'pending' AND current.retry_at <= NOW())
		RETURNING attempts
	`);
	return rows[0]?.attempts ?? null;
}

/** What an import shows for the cards and content translations of the text `textHash` names: running while one is open, failed once one failed. */
export async function importProgress(db: NodePgDatabase, resourceId: string, textHash: string): Promise<'running' | 'failed' | null> {
	const { rows } = await db.execute<{ status: 'pending' | 'done' | 'failed' }>(sql`
		SELECT status FROM resource_derivations
		WHERE resource_id = ${resourceId}::uuid AND kind IN ('summary', 'translation') AND input_hash = ${textHash}
	`);
	const states = rows.map(({ status }) => status);
	return states.includes('pending') ? 'running' : states.includes('failed') ? 'failed' : null;
}
