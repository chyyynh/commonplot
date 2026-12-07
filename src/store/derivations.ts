import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Root } from 'mdast';
import { AUTOMATIC_TRANSLATION_LANGS, type ContentTranslationLang, type SummaryLang } from '../contracts/languages';
import { stringifyMarkdown } from '../contracts/markdown';
import type { ResourceEntity } from '../contracts/resource';
import type { ResourceKind, ResourcePlatform } from '../contracts/resource-kinds';
import { contentTranslationState, isTranslatable, MAX_AUTOMATIC_CONTENT_CHARACTERS } from '../contracts/resource-language';
import type { TranslatedContent } from '../services/translation';
import { replaceResourceEntities } from './entities';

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
const KEEP_TEXT_OF_SAME_INPUT_SQL = sql`title = CASE WHEN current.input_hash = EXCLUDED.input_hash THEN current.title END,
			summary = CASE WHEN current.input_hash = EXCLUDED.input_hash THEN current.summary END,
			tree = CASE WHEN current.input_hash = EXCLUDED.input_hash THEN current.tree END`;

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
 * In the transaction that writes an original, from the acquisition run `runId`: opens the cards, entities and
 * translations it needs (automatic ones and any language a reader already paid for) and drops any other. Returns
 * the cards/entities this run holds and the translations waiting to start, saving separate reads.
 */
export async function syncDerivations(
	tx: NodePgDatabase,
	resourceId: string,
	runId: string,
	base: readonly Derivation[],
	automaticLangs: readonly ContentTranslationLang[],
	translatableLangs: readonly ContentTranslationLang[],
	existing: boolean,
	rederive = false,
) {
	const baseKinds = base.map(({ kind }) => kind);
	const baseLangs = base.map(({ lang }) => lang);
	if (existing) {
		await tx.execute(sql`
			WITH keep AS (
				SELECT kind, lang FROM unnest(${sql.param(baseKinds)}::text[], ${sql.param(baseLangs)}::text[]) AS base(kind, lang)
				UNION
				SELECT 'translation', lang FROM unnest(${sql.param([...translatableLangs])}::text[]) AS lang
			)
			DELETE FROM resource_derivations
			WHERE resource_id = ${resourceId}::uuid AND (kind, lang) NOT IN (SELECT kind, lang FROM keep)
		`);
	}
	const { rows } = await tx.execute<{ kind: Derivation['kind']; lang: string; runId: string | null }>(sql`
		WITH required AS (
			SELECT kind, lang FROM unnest(${sql.param(baseKinds)}::text[], ${sql.param(baseLangs)}::text[]) AS base(kind, lang)
			UNION
			SELECT 'translation', lang
			FROM resources resource
			LEFT JOIN resource_content original ON original.resource_id = resource.id
			CROSS JOIN unnest(${sql.param([...automaticLangs])}::text[]) AS lang
			WHERE resource.id = ${resourceId}::uuid AND ${AUTOMATIC_CONTENT_TRANSLATION_SQL}
			UNION
			SELECT 'translation', existing.lang
			FROM resource_derivations existing
			WHERE ${existing}::boolean AND existing.resource_id = ${resourceId}::uuid
			  AND existing.kind = 'translation' AND existing.lang = ANY(${sql.param([...translatableLangs])}::text[])
		)
		INSERT INTO resource_derivations AS current (resource_id, kind, lang, input_hash, status, attempts, run_id, retry_at, error, updated_at)
		SELECT resource.id, required.kind, required.lang, resource.text_hash, 'pending', 0,
		       CASE WHEN required.kind = 'translation' THEN NULL ELSE ${runId} END,
		       CASE WHEN required.kind = 'translation' THEN NOW() END, NULL, NOW()
		FROM resources resource JOIN required ON true
		WHERE resource.id = ${resourceId}::uuid AND resource.text_hash IS NOT NULL
		ON CONFLICT (resource_id, kind, lang) DO UPDATE SET
			(input_hash, status, attempts, run_id, retry_at, error, updated_at) =
			(EXCLUDED.input_hash, 'pending', 0, EXCLUDED.run_id, EXCLUDED.retry_at, NULL, NOW()),
			${KEEP_TEXT_OF_SAME_INPUT_SQL}
		WHERE ${rederive}::boolean
		   OR current.input_hash <> EXCLUDED.input_hash
		   OR current.status = 'failed'
		   OR (current.status = 'pending' AND (current.kind <> 'translation' OR current.run_id IS NULL))
		RETURNING kind, lang, run_id AS "runId"
	`);
	return {
		derivations: rows.flatMap((row) =>
			row.kind !== 'translation' && row.runId === runId ? [row as Exclude<Derivation, { kind: 'translation' }>] : [],
		),
		pendingTranslations: rows.flatMap((row) =>
			row.kind === 'translation' && row.runId === null ? [row.lang as ContentTranslationLang] : [],
		),
	};
}

/** The derivations run `runId` holds and the translations waiting to start, read on replay. */
export async function heldDerivations(tx: NodePgDatabase, resourceId: string, runId: string) {
	const { rows } = await tx.execute<{ kind: Derivation['kind']; lang: string; runId: string | null }>(sql`
		SELECT kind, lang, run_id AS "runId" FROM resource_derivations
		WHERE resource_id = ${resourceId}::uuid AND status = 'pending'
		  AND ((run_id = ${runId} AND kind <> 'translation') OR (kind = 'translation' AND run_id IS NULL))
	`);
	return {
		derivations: rows.flatMap((row) => (row.kind !== 'translation' ? [row as Exclude<Derivation, { kind: 'translation' }>] : [])),
		pendingTranslations: rows.flatMap((row) => (row.kind === 'translation' ? [row.lang as ContentTranslationLang] : [])),
	};
}

/** Settles a content translation as done, if run `runId` still holds it; null keeps whatever text it has (skipped/empty). */
export async function completeTranslation(
	db: NodePgDatabase,
	resourceId: string,
	lang: ContentTranslationLang,
	runId: string,
	translation: TranslatedContent | null = null,
): Promise<boolean> {
	const tree = translation ? JSON.stringify(translation) : null;
	const { rows } = await db.execute<{ kind: string }>(sql`
		UPDATE resource_derivations SET
			status = 'done',
			tree = CASE WHEN ${translation !== null}::boolean THEN ${tree}::jsonb ELSE tree END,
			run_id = NULL, retry_at = NULL, error = NULL, updated_at = NOW()
		WHERE resource_id = ${resourceId}::uuid AND kind = 'translation' AND lang = ${lang} AND run_id = ${runId}
		RETURNING kind
	`);
	return rows.length > 0;
}

/** Records a card of the text `inputHash` names in one round trip; false when replaced or no longer held. */
export async function completeSummary(
	db: NodePgDatabase,
	resourceId: string,
	inputHash: string,
	runId: string,
	lang: SummaryLang,
	card: SummaryCard,
) {
	const { rows } = await db.execute<{ kind: string }>(sql`
		UPDATE resource_derivations derivation SET
			status = 'done', title = ${card.title ?? null}, summary = ${card.summary},
			run_id = NULL, retry_at = NULL, error = NULL, updated_at = NOW()
		FROM resources resource
		WHERE derivation.resource_id = ${resourceId}::uuid
		  AND derivation.kind = 'summary' AND derivation.lang = ${lang} AND derivation.run_id = ${runId}
		  AND resource.id = derivation.resource_id AND resource.text_hash = ${inputHash}
		RETURNING derivation.kind
	`);
	return rows.length > 0;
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
		const { rows } = await tx.execute<{ kind: string }>(sql`
			WITH locked AS (
				SELECT id FROM resources WHERE id = ${resourceId}::uuid AND text_hash = ${inputHash} FOR UPDATE
			), settled AS (
				UPDATE resource_derivations SET
					status = 'done', run_id = NULL, retry_at = NULL, error = NULL, updated_at = NOW()
				WHERE resource_id = ${resourceId}::uuid AND kind = 'entities' AND lang = '' AND run_id = ${runId}
				  AND EXISTS (SELECT 1 FROM locked)
				RETURNING kind
			), cleared AS (
				DELETE FROM resource_entities WHERE resource_id = ${resourceId}::uuid AND EXISTS (SELECT 1 FROM settled)
			)
			SELECT kind FROM settled
		`);
		if (!rows.length) return false;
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

/**
 * Gives a Resource's entities to a new run, to derive them again from the text it has; the entities it has stay until
 * that run replaces them. One whose entities were never asked for (it came in before they were) is asked for them
 * here. Null when a run holds them already, they wait for another text, or the Resource has no text.
 */
export async function claimEntities(db: NodePgDatabase, resourceId: string): Promise<DerivationRun | null> {
	const { rows } = await db.execute<DerivationRun>(sql`
		INSERT INTO resource_derivations AS derivation (resource_id, kind, lang, input_hash, status, attempts, run_id, retry_at, error, updated_at)
		SELECT resource.id, 'entities', '', resource.text_hash, 'pending', 1, ${DERIVATION_RUN_PREFIX} || gen_random_uuid(), NULL, NULL, NOW()
		FROM resources resource
		WHERE resource.id = ${resourceId}::uuid AND resource.text_hash IS NOT NULL
		ON CONFLICT (resource_id, kind, lang) DO UPDATE SET
			(status, run_id, attempts, retry_at, error, updated_at) = ('pending', EXCLUDED.run_id, 1, NULL, NULL, NOW())
		WHERE derivation.run_id IS NULL AND derivation.input_hash = EXCLUDED.input_hash
		RETURNING ${RUN_COLUMNS}
	`);
	return rows[0] ?? null;
}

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
 * start; translations only while fewer than `MAX_RUNNING_TRANSLATIONS` run, and none before its language's card settles.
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
			      -- A translation reads its language's card for the names to keep, so it waits while that card is being written.
			      AND NOT EXISTS (
			        SELECT 1 FROM resource_derivations card
			        WHERE card.resource_id = waiting.resource_id AND card.kind = 'summary' AND card.lang = waiting.lang AND card.status = 'pending'
			      )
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

/** What an import shows for the cards and content translations of the text `textHash` names: running while one is open, failed once one failed. */
export async function importProgress(db: NodePgDatabase, resourceId: string, textHash: string): Promise<'running' | 'failed' | null> {
	const { rows } = await db.execute<{ status: 'pending' | 'done' | 'failed' }>(sql`
		SELECT status FROM resource_derivations
		WHERE resource_id = ${resourceId}::uuid AND kind IN ('summary', 'translation') AND input_hash = ${textHash}
	`);
	const states = rows.map(({ status }) => status);
	return states.includes('pending') ? 'running' : states.includes('failed') ? 'failed' : null;
}

type TranslationCandidate = Readonly<{ kind: ResourceKind; originalLang: string }>;
const CANDIDATE_COLUMNS = sql`resource.id::text, resource.text_hash AS "textHash", resource.kind, resource.original_lang AS "originalLang"`;

/** What a translation of the text `inputHash` names reads; null once replaced or no longer translatable. */
export async function loadResourceTranslationInput(
	db: NodePgDatabase,
	resourceId: string,
	inputHash: string,
	lang: ContentTranslationLang,
) {
	const { rows } = await db.execute<TranslationCandidate & { id: string; title: string; summary: string | null; tree: Root | null }>(sql`
		SELECT ${CANDIDATE_COLUMNS},
		       COALESCE(NULLIF(BTRIM(card.title), ''), resource.title, '') AS title,
		       card.summary,
		       original.tree
		FROM resources resource
		LEFT JOIN resource_content original ON original.resource_id = resource.id
		LEFT JOIN resource_derivations card
		  ON card.resource_id = resource.id AND card.kind = 'summary' AND card.lang = ${lang} AND card.status = 'done'
		WHERE resource.id = ${resourceId}::uuid AND resource.text_hash = ${inputHash}
	`);
	const row = rows[0];
	return row && isTranslatable(row, lang) ? row : null;
}

/** A stored Resource whose content translates into `lang`: how its translation stands for a reader request. */
export async function loadTranslationCandidate(db: NodePgDatabase, resourceId: string, lang: ContentTranslationLang) {
	const { rows } = await db.execute<
		TranslationCandidate & {
			id: string;
			textHash: string;
			characters: number;
			status: string | null;
			inputHash: string | null;
			hasContent: boolean;
			automatic: boolean;
		}
	>(sql`
		SELECT ${CANDIDATE_COLUMNS},
		       COALESCE(original.characters, 0) AS characters,
		       translation.status,
		       translation.input_hash AS "inputHash",
		       translation.tree IS NOT NULL AS "hasContent",
		       ${(AUTOMATIC_TRANSLATION_LANGS as readonly string[]).includes(lang) ? AUTOMATIC_CONTENT_TRANSLATION_SQL : sql`false`} AS automatic
		FROM resources resource
		LEFT JOIN resource_content original ON original.resource_id = resource.id
		LEFT JOIN resource_derivations translation
		  ON translation.resource_id = resource.id AND translation.kind = 'translation' AND translation.lang = ${lang}
		WHERE resource.id = ${resourceId}::uuid AND resource.text_hash IS NOT NULL
	`);
	const row = rows[0];
	return row && isTranslatable(row, lang) ? { ...row, state: contentTranslationState(row, row, lang) } : null;
}

/**
 * Claims content translations for `resourceId`: either one explicit reader-requested `lang` at `textHash`, or every
 * pending + automatic translation due after an acquisition write.
 */
export async function claimTranslations(
	db: NodePgDatabase,
	resourceId: string,
	target: Readonly<{ lang: ContentTranslationLang; textHash: string }> | Readonly<{ automaticLangs: readonly ContentTranslationLang[] }>,
) {
	const explicit = 'lang' in target;
	const explicitLang = explicit ? target.lang : null;
	const textHash = explicit ? target.textHash : null;
	const automaticLangs = explicit ? [] : [...target.automaticLangs];
	const { rows } = await db.execute<{ lang: ContentTranslationLang; inputHash: string; runId: string }>(sql`
		WITH due AS (
			SELECT ${explicitLang}::text AS lang WHERE ${explicit}::boolean
			UNION
			SELECT lang FROM resource_derivations
			WHERE ${!explicit}::boolean AND resource_id = ${resourceId}::uuid
			  AND kind = 'translation' AND status = 'pending' AND run_id IS NULL
			UNION
			SELECT lang
			FROM resources resource
			LEFT JOIN resource_content original ON original.resource_id = resource.id
			CROSS JOIN unnest(${sql.param(automaticLangs)}::text[]) AS lang
			WHERE ${!explicit}::boolean AND resource.id = ${resourceId}::uuid AND resource.text_hash IS NOT NULL
			  AND ${AUTOMATIC_CONTENT_TRANSLATION_SQL}
		)
		INSERT INTO resource_derivations AS current
			(resource_id, kind, lang, input_hash, status, attempts, run_id, retry_at, error, updated_at)
		SELECT resource.id, 'translation', due.lang, resource.text_hash, 'pending', 1,
		       ${DERIVATION_RUN_PREFIX} || gen_random_uuid(), NULL, NULL, NOW()
		FROM resources resource JOIN due ON true
		WHERE resource.id = ${resourceId}::uuid
		  AND (${textHash}::text IS NULL AND resource.text_hash IS NOT NULL OR resource.text_hash = ${textHash})
		ON CONFLICT (resource_id, kind, lang) DO UPDATE SET
			(input_hash, status, run_id, retry_at, error, updated_at) =
			(EXCLUDED.input_hash, 'pending', EXCLUDED.run_id, NULL, NULL, NOW()),
			attempts = CASE WHEN current.input_hash = EXCLUDED.input_hash THEN current.attempts + 1 ELSE 1 END,
			${KEEP_TEXT_OF_SAME_INPUT_SQL}
		WHERE current.input_hash <> EXCLUDED.input_hash OR (current.run_id IS NULL AND current.status <> 'done')
		RETURNING lang, input_hash AS "inputHash", run_id AS "runId"
	`);
	return rows;
}
