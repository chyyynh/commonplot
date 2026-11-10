import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Root } from 'mdast';
import {
	AUTOMATIC_TRANSLATION_LANGS,
	CONTENT_TRANSLATION_LANGS,
	type ContentTranslationLang,
	type SummaryLang,
} from '../contracts/languages';
import { stringifyMarkdown } from '../contracts/markdown';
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

/** A `summary` row's text. */
export type SummaryCard = Readonly<{ title?: string; summary: string }>;

/** In a re-opened derivation's upsert: the text it has stays only while it read the same input. */
const KEEP_TEXT_OF_SAME_INPUT = sql`title = CASE WHEN current.input_hash = EXCLUDED.input_hash THEN current.title END,
			summary = CASE WHEN current.input_hash = EXCLUDED.input_hash THEN current.summary END,
			tree = CASE WHEN current.input_hash = EXCLUDED.input_hash THEN current.tree END`;

/**
 * Each derivation is held by at most one run, the Workflow instance named in `run_id`, until that run settles it: only
 * the holder's write lands, and the sweep asks Workflows whether a holder still runs rather than guessing from time.
 * Runs of different derivations are independent and run side by side.
 */
/** A derivation run's instance id starts with this; any other holder is the acquisition that wrote the original. */
export const DERIVATION_RUN_PREFIX = 'rd-v3-';
/** The sweep gives up starting runs for a derivation after this many; a reader's request or a new acquisition still may. */
const MAX_DERIVATION_ATTEMPTS = 5;
/** A held derivation unsettled this long is checked: its run may have ended without settling it. */
const RUN_CHECK_AFTER = sql`interval '10 minutes'`;

/**
 * In the transaction that writes an original, from the acquisition run `runId`: the derivations it needs wait for that
 * text, and any other is dropped. That run holds the card and entities it derives itself; a translation waits for
 * whoever claims it first. One done for the same text stays done, and so does a translation of it already on its way,
 * unless `rederive` asks for all of them again; their text stays readable until the new one replaces it.
 */
export async function requireDerivations(
	tx: NodePgDatabase,
	resourceId: string,
	runId: string,
	required: readonly Derivation[],
	rederive = false,
) {
	const kinds = required.map(({ kind }) => kind);
	const langs = required.map(({ lang }) => lang);
	await tx.execute(sql`
		DELETE FROM resource_derivations
		WHERE resource_id = ${resourceId}::uuid
		  AND (kind, lang) NOT IN (SELECT * FROM unnest(${sql.param(kinds)}::text[], ${sql.param(langs)}::text[]))
	`);
	if (!required.length) return;
	await tx.execute(sql`
		INSERT INTO resource_derivations AS current (resource_id, kind, lang, input_hash, status, attempts, run_id, retry_at, error, updated_at)
		SELECT resource.id, required.kind, required.lang, resource.text_hash, 'pending', 0,
		       CASE WHEN required.kind = 'translation' THEN NULL ELSE ${runId} END,
		       CASE WHEN required.kind = 'translation' THEN NOW() END, NULL, NOW()
		FROM resources resource CROSS JOIN unnest(${sql.param(kinds)}::text[], ${sql.param(langs)}::text[]) AS required(kind, lang)
		WHERE resource.id = ${resourceId}::uuid
		ON CONFLICT (resource_id, kind, lang) DO UPDATE SET
			(input_hash, status, attempts, run_id, retry_at, error, updated_at) =
			(EXCLUDED.input_hash, 'pending', 0, EXCLUDED.run_id, EXCLUDED.retry_at, NULL, NOW()),
			${KEEP_TEXT_OF_SAME_INPUT}
		WHERE ${rederive}::boolean
		   OR current.input_hash <> EXCLUDED.input_hash
		   OR current.status = 'failed'
		   OR (current.status = 'pending' AND (current.kind <> 'translation' OR current.run_id IS NULL))
	`);
}

/** The derivations run `runId` holds and has yet to settle: the card and entities its acquisition derives itself. */
export async function heldDerivations(tx: NodePgDatabase, resourceId: string, runId: string) {
	const { rows } = await tx.execute<Exclude<Derivation, { kind: 'translation' }>>(sql`
		SELECT kind, lang FROM resource_derivations
		WHERE resource_id = ${resourceId}::uuid AND run_id = ${runId} AND status = 'pending' AND kind <> 'translation'
	`);
	return rows;
}

/** Locks the Resource while its text is still the one a derivation read; null once it was replaced. */
async function lockDerivedText(tx: NodePgDatabase, resourceId: string, inputHash: string) {
	const { rows } = await tx.execute(sql`
		SELECT 1 FROM resources WHERE id = ${resourceId}::uuid AND text_hash = ${inputHash} FOR UPDATE
	`);
	return rows.length > 0;
}

/** What a derivation wrote: a card's title and summary, or a translation's tree and the Markdown made from it. */
type DerivedText = Readonly<{ title?: string; summary?: string; translation?: TranslatedContent }>;

/** A content translation, as the mdast tree of its original with each block translated. */
export type TranslatedContent = Root;

/** Settles a derivation as done, if run `runId` still holds it; without `text` it keeps the text it has. */
export async function settleDerivation(
	tx: NodePgDatabase,
	resourceId: string,
	{ kind, lang }: Derivation,
	runId: string,
	text: DerivedText | null = null,
) {
	const writes = text !== null;
	const tree = text?.translation ? JSON.stringify(text.translation) : null;
	const { rows } = await tx.execute<{ kind: string }>(sql`
		UPDATE resource_derivations SET status = 'done',
			title = CASE WHEN ${writes}::boolean THEN ${text?.title ?? null} ELSE title END,
			summary = CASE WHEN ${writes}::boolean THEN ${text?.summary ?? null} ELSE summary END,
			tree = CASE WHEN ${writes}::boolean THEN ${tree}::jsonb ELSE tree END,
			run_id = NULL, retry_at = NULL, error = NULL, updated_at = NOW()
		WHERE resource_id = ${resourceId}::uuid AND kind = ${kind} AND lang = ${lang} AND run_id = ${runId}
		RETURNING kind
	`);
	return rows.length > 0;
}

/** Records a card of the text `inputHash` names; false when that text was replaced or run `runId` no longer holds it. */
export async function completeSummary(
	db: NodePgDatabase,
	resourceId: string,
	inputHash: string,
	runId: string,
	lang: SummaryLang,
	card: SummaryCard,
) {
	return db.transaction(async (tx) => {
		if (!(await lockDerivedText(tx, resourceId, inputHash))) return false;
		return settleDerivation(tx, resourceId, { kind: 'summary', lang }, runId, card);
	});
}

/** Replaces what a Resource is about; false when its text was replaced or run `runId` no longer holds it. */
export async function completeEntities(
	db: NodePgDatabase,
	resourceId: string,
	inputHash: string,
	runId: string,
	entities: readonly ResourceEntity[],
) {
	return db.transaction(async (tx) => {
		if (!(await lockDerivedText(tx, resourceId, inputHash))) return false;
		if (!(await settleDerivation(tx, resourceId, { kind: 'entities', lang: '' }, runId))) return false;
		await replaceResourceEntities(tx, resourceId, entities);
		return true;
	});
}

/**
 * Records that run `runId` failed its derivation and releases it: the sweep starts another run after a doubling wait,
 * until its attempts are spent. A run that no longer holds it changes nothing.
 */
export async function failDerivation(db: NodePgDatabase, resourceId: string, { kind, lang }: Derivation, runId: string, error: string) {
	await db.execute(sql`
		UPDATE resource_derivations SET
			status = 'failed', run_id = NULL, error = LEFT(${error}, 500), updated_at = NOW(),
			retry_at = CASE WHEN attempts >= ${MAX_DERIVATION_ATTEMPTS} THEN NULL
			                ELSE NOW() + interval '30 minutes' * power(2, attempts) END
		WHERE resource_id = ${resourceId}::uuid AND kind = ${kind} AND lang = ${lang} AND run_id = ${runId}
	`);
}

/** A derivation and the run that holds it, or is to hold it. */
export type DerivationRun = Derivation & Readonly<{ resourceId: string; inputHash: string; runId: string }>;

const RUN_COLUMNS = sql`derivation.resource_id::text AS "resourceId", derivation.kind, derivation.lang,
	derivation.input_hash AS "inputHash", derivation.run_id AS "runId"`;

/** Held derivations unsettled a while, touched so the next sweep checks others first; their runs are asked about. */
export async function claimHeldDerivations(db: NodePgDatabase, limit: number): Promise<DerivationRun[]> {
	const { rows } = await db.execute<DerivationRun>(sql`
		UPDATE resource_derivations derivation SET updated_at = NOW()
		FROM (
			SELECT held.resource_id, held.kind, held.lang
			FROM resource_derivations held
			WHERE held.run_id IS NOT NULL AND held.updated_at < NOW() - ${RUN_CHECK_AFTER}
			ORDER BY held.updated_at
			LIMIT ${limit}
			FOR UPDATE OF held SKIP LOCKED
		) checked
		WHERE derivation.resource_id = checked.resource_id AND derivation.kind = checked.kind AND derivation.lang = checked.lang
		RETURNING ${RUN_COLUMNS}
	`);
	return rows;
}

/**
 * A translation makes many model calls at once, so at most this many automatic ones run together; a reader's request
 * (`claimTranslation`) starts at once regardless.
 */
const MAX_RUNNING_TRANSLATIONS = 200;

/**
 * Gives each derivation no run holds, whose wait is over and attempts remain, to a new run, returned for the caller to
 * start; translations only while fewer than `MAX_RUNNING_TRANSLATIONS` run.
 */
export async function claimDueDerivations(db: NodePgDatabase, limit: number): Promise<DerivationRun[]> {
	const { rows } = await db.execute<DerivationRun>(sql`
		UPDATE resource_derivations derivation SET
			status = 'pending', run_id = ${DERIVATION_RUN_PREFIX} || gen_random_uuid(), attempts = derivation.attempts + 1,
			retry_at = NULL, updated_at = NOW()
		FROM (
			SELECT due.resource_id, due.kind, due.lang
			FROM resource_derivations due
			JOIN resources resource ON resource.id = due.resource_id AND resource.text_hash = due.input_hash
			WHERE due.run_id IS NULL AND due.status <> 'done' AND due.retry_at <= NOW() AND due.attempts < ${MAX_DERIVATION_ATTEMPTS}
			  AND (due.kind <> 'translation' OR (due.resource_id, due.lang) IN (
			    SELECT waiting.resource_id, waiting.lang
			    FROM resource_derivations waiting
			    JOIN resources translated ON translated.id = waiting.resource_id AND translated.text_hash = waiting.input_hash
			    WHERE waiting.kind = 'translation' AND waiting.run_id IS NULL AND waiting.status <> 'done'
			      AND waiting.retry_at <= NOW() AND waiting.attempts < ${MAX_DERIVATION_ATTEMPTS}
			    ORDER BY waiting.retry_at
			    LIMIT GREATEST(0, ${MAX_RUNNING_TRANSLATIONS} - (
			      SELECT count(*) FROM resource_derivations running WHERE running.kind = 'translation' AND running.run_id IS NOT NULL
			    ))
			  ))
			ORDER BY due.retry_at
			LIMIT ${limit}
			FOR UPDATE OF due SKIP LOCKED
		) claimed
		WHERE derivation.resource_id = claimed.resource_id AND derivation.kind = claimed.kind AND derivation.lang = claimed.lang
		RETURNING ${RUN_COLUMNS}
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
	const { rows } = await db.execute<Omit<DerivationSource, 'content'> & { tree: Root | null }>(sql`
		SELECT resource.kind, resource.resource_platform AS "resourcePlatform", resource.original_lang AS "originalLang",
		       COALESCE(resource.source_name, '') AS source,
		       ARRAY(SELECT creator.name FROM resource_creators creator WHERE creator.resource_id = resource.id ORDER BY creator.position) AS byline,
		       resource.title, resource.description, body.tree
		FROM resources resource
		LEFT JOIN resource_content body ON body.resource_id = resource.id
		WHERE resource.id = ${resourceId}::uuid AND resource.text_hash = ${inputHash}
	`);
	const row = rows[0];
	if (!row) return null;
	const { tree, ...source } = row;
	return { ...source, content: tree ? stringifyMarkdown(tree).slice(0, DERIVATION_SOURCE_MAX_CHARS) : '' };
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
		       -- An untitled Resource, such as a post, shows its summary instead.
		       (SELECT left(COALESCE(r.title, (SELECT card.summary FROM resource_derivations card
		         WHERE card.resource_id = r.id AND card.kind = 'summary' AND card.status = 'done'
		         ORDER BY card.lang = 'en' DESC LIMIT 1)), 120)
		        FROM resource_entities top
		        JOIN resources r ON r.id = top.resource_id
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
	url: string | null;
}>;

/** The one translation policy: whose content may be translated into `lang`. */
export function isTranslatable(candidate: ResourceTranslationCandidate, lang: ContentTranslationLang): boolean {
	if (isWrittenInOriginal(candidate.originalLang, lang)) return false;
	// Without a URL it is an upload, and of uploads only a document has text to translate.
	if (candidate.url === null) return candidate.kind === 'document';
	return (
		RESOURCE_KINDS[candidate.kind].translatable &&
		(candidate.fileType !== PDF_MIME || (candidate.kind === 'paper' && candidate.resourcePlatform === null))
	);
}

const CANDIDATE_COLUMNS = sql`resource.id::text, resource.text_hash AS "textHash", resource.kind, resource.url,
	resource.file_type AS "fileType", resource.resource_platform AS "resourcePlatform", resource.original_lang AS "originalLang"`;

/** Longer automatic translations wait for a reader to request and pay for them. */
const MAX_AUTOMATIC_CONTENT_CHARACTERS = 150_000;

type ResourceTranslationInput = ResourceTranslationCandidate & {
	id: string;
	/** The card's title in the target language, else the original's; with `summary`, context for the content. */
	title: string;
	/** The card's summary in the target language, when derived already. */
	summary: string | null;
	/** The original's body, null without one. */
	tree: Root | null;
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
			COALESCE(NULLIF(BTRIM(card.title), ''), resource.title, '') AS title,
			card.summary,
			original.tree
		FROM resources resource
		LEFT JOIN resource_content original ON original.resource_id = resource.id
		LEFT JOIN resource_derivations card
		  ON card.resource_id = resource.id AND card.kind = 'summary' AND card.lang = ${lang} AND card.status = 'done'
		WHERE resource.id = ${resourceId}::uuid AND resource.text_hash = ${inputHash}
	`);
	const row = result.rows[0];
	return row && isTranslatable(row, lang) ? row : null;
}

/** Writes a content translation from run `runId`; false once that run no longer holds it, such as after the text changed. */
export async function persistMachineTranslation(
	db: NodePgDatabase,
	resourceId: string,
	lang: ContentTranslationLang,
	runId: string,
	translation: TranslatedContent,
): Promise<boolean> {
	return settleDerivation(db, resourceId, { kind: 'translation', lang }, runId, { translation });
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
	AND COALESCE(original.characters, 0) <= ${MAX_AUTOMATIC_CONTENT_CHARACTERS}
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
		       original.resource_id IS NOT NULL AS "hasContent",
		       COALESCE(translation.status = 'done' AND translation.tree IS NOT NULL, false) AS "hasTranslatedContent",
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
 * translates automatically, and every language a reader already asked for, of this text or the one it replaced. A
 * reader paid for that translation once, so new text is translated again on Core's account.
 */
export async function requiredTranslations(tx: NodePgDatabase, resourceId: string): Promise<Derivation[]> {
	const { rows } = await tx.execute<ResourceTranslationCandidate & { automatic: boolean; translatedLangs: string[] }>(sql`
		SELECT ${CANDIDATE_COLUMNS}, ${AUTOMATIC_CONTENT_TRANSLATION_SQL} AS automatic,
		       ARRAY(SELECT translation.lang FROM resource_derivations translation
		             WHERE translation.resource_id = resource.id AND translation.kind = 'translation') AS "translatedLangs"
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
 * Gives the `lang` translation of the text `textHash` names to a new run, returning its id, or null when it is done or
 * a run holds it. A first request opens its row, so the row alone says whether it is on its way; one that waits or
 * failed is claimed at once, since someone asked.
 */
export async function claimTranslation(db: NodePgDatabase, resourceId: string, textHash: string, lang: ContentTranslationLang) {
	const { rows } = await db.execute<{ runId: string }>(sql`
		INSERT INTO resource_derivations AS current (resource_id, kind, lang, input_hash, status, attempts, run_id, retry_at, error, updated_at)
		SELECT resource.id, 'translation', ${lang}, resource.text_hash, 'pending', 1, ${DERIVATION_RUN_PREFIX} || gen_random_uuid(),
		       NULL, NULL, NOW()
		FROM resources resource
		WHERE resource.id = ${resourceId}::uuid AND resource.text_hash = ${textHash}
		ON CONFLICT (resource_id, kind, lang) DO UPDATE SET
			(input_hash, status, run_id, retry_at, error, updated_at) = (EXCLUDED.input_hash, 'pending', EXCLUDED.run_id, NULL, NULL, NOW()),
			attempts = CASE WHEN current.input_hash = EXCLUDED.input_hash THEN current.attempts + 1 ELSE 1 END,
			${KEEP_TEXT_OF_SAME_INPUT}
		WHERE current.input_hash <> EXCLUDED.input_hash OR (current.run_id IS NULL AND current.status <> 'done')
		RETURNING run_id AS "runId"
	`);
	return rows[0]?.runId ?? null;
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
