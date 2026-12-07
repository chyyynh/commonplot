import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Root } from 'mdast';
import type { ContentTranslationLang, SummaryLang } from '../contracts/languages';
import { stringifyMarkdown } from '../contracts/markdown';
import { RESOURCE_KIND_NAMES, RESOURCE_KINDS, type ResourceKind, type ResourcePlatform } from '../contracts/resource-kinds';
import { contentTranslationState, isTranslatable, MAX_AUTOMATIC_CONTENT_CHARACTERS } from '../contracts/resource-language';
import type { TranslatedContent } from '../derive/translation';
import { READABLE_ORIGINAL_SQL } from './db';
import { replaceResourceEntities, type ResourceEntity } from './entities';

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

/** In a re-opened derivation's upsert: the text it has stays only while it read the same revision. */
const KEEP_TEXT_OF_SAME_REVISION_SQL = sql`title = CASE WHEN current.revision = EXCLUDED.revision THEN current.title END,
			summary = CASE WHEN current.revision = EXCLUDED.revision THEN current.summary END,
			tree = CASE WHEN current.revision = EXCLUDED.revision THEN current.tree END`;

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
 * Every pending derivation carries a lease in `retry_at`: while `status = 'pending' AND retry_at > NOW()`, a run owns
 * it; if that run crashes without settling, the sweep re-claims it once `retry_at` expires. No `run_id` polling needed.
 */
const DERIVATION_LEASE = sql`interval '10 minutes'`;
const TRANSLATION_LEASE = sql`interval '20 minutes'`;
/** The sweep gives up starting runs for a derivation after this many; a reader's request or a new acquisition still may. */
const MAX_DERIVATION_ATTEMPTS = 5;
/** A translation makes many model calls at once, so at most this many automatic ones run together. */
const MAX_RUNNING_TRANSLATIONS = 200;

/**
 * In the transaction that writes an original: opens the cards, entities and translations it needs (automatic ones and
 * any language a reader already paid for) and drops any other. Inline cards/entities get a `DERIVATION_LEASE` grace
 * window before the sweep retries them; translations are due immediately.
 */
export async function syncDerivations(
	tx: NodePgDatabase,
	resourceId: string,
	base: readonly Derivation[],
	automaticLangs: readonly ContentTranslationLang[],
	translatableLangs: readonly ContentTranslationLang[],
	existing: boolean,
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
	const { rows } = await tx.execute<{ kind: Derivation['kind']; lang: string }>(sql`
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
		INSERT INTO resource_derivations AS current (resource_id, kind, lang, revision, status, attempts, retry_at, error, updated_at)
		SELECT resource.id, required.kind, required.lang, resource.revision, 'pending', 0,
		       CASE WHEN required.kind = 'translation' THEN NOW() ELSE NOW() + ${DERIVATION_LEASE} END, NULL, NOW()
		FROM resources resource JOIN required ON true
		WHERE resource.id = ${resourceId}::uuid
		ON CONFLICT (resource_id, kind, lang) DO UPDATE SET
			(revision, status, attempts, retry_at, error, updated_at) =
			(EXCLUDED.revision, 'pending', 0, EXCLUDED.retry_at, NULL, NOW()),
			${KEEP_TEXT_OF_SAME_REVISION_SQL}
		WHERE current.revision <> EXCLUDED.revision
		   OR current.status = 'failed'
		   OR (current.status = 'pending' AND (current.retry_at IS NULL OR current.retry_at <= NOW()))
		RETURNING kind, lang
	`);
	return {
		derivations: rows.flatMap((row) => (row.kind !== 'translation' ? [row as Exclude<Derivation, { kind: 'translation' }>] : [])),
		pendingTranslations: rows.flatMap((row) => (row.kind === 'translation' ? [row.lang as ContentTranslationLang] : [])),
	};
}

/** Pending derivations for `revision` (inline summaries/entities and due translations), read on persistence replay. */
export async function pendingDerivations(tx: NodePgDatabase, resourceId: string, revision: number) {
	const { rows } = await tx.execute<{ kind: Derivation['kind']; lang: string }>(sql`
		SELECT kind, lang FROM resource_derivations
		WHERE resource_id = ${resourceId}::uuid AND revision = ${revision} AND status = 'pending'
	`);
	return {
		derivations: rows.flatMap((row) => (row.kind !== 'translation' ? [row as Exclude<Derivation, { kind: 'translation' }>] : [])),
		pendingTranslations: rows.flatMap((row) => (row.kind === 'translation' ? [row.lang as ContentTranslationLang] : [])),
	};
}

/** Settles a content translation as done for `revision`; null keeps whatever text it has (skipped/empty). */
export async function completeTranslation(
	db: NodePgDatabase,
	resourceId: string,
	revision: number,
	lang: ContentTranslationLang,
	translation: TranslatedContent | null = null,
): Promise<boolean> {
	const tree = translation ? JSON.stringify(translation) : null;
	const { rows } = await db.execute<{ kind: string }>(sql`
		UPDATE resource_derivations derivation SET
			status = 'done',
			tree = CASE WHEN ${translation !== null}::boolean THEN ${tree}::jsonb ELSE derivation.tree END,
			retry_at = NULL, error = NULL, updated_at = NOW()
		FROM resources resource
		WHERE derivation.resource_id = ${resourceId}::uuid
		  AND derivation.kind = 'translation' AND derivation.lang = ${lang}
		  AND derivation.revision = ${revision} AND derivation.status <> 'done'
		  AND resource.id = derivation.resource_id AND resource.revision = ${revision}
		RETURNING derivation.kind
	`);
	return rows.length > 0;
}

/** Records a card for `revision` in one round trip; false when replaced or already settled. */
export async function completeSummary(db: NodePgDatabase, resourceId: string, revision: number, lang: SummaryLang, card: SummaryCard) {
	const { rows } = await db.execute<{ kind: string }>(sql`
		UPDATE resource_derivations derivation SET
			status = 'done', title = ${card.title ?? null}, summary = ${card.summary},
			retry_at = NULL, error = NULL, updated_at = NOW()
		FROM resources resource
		WHERE derivation.resource_id = ${resourceId}::uuid
		  AND derivation.kind = 'summary' AND derivation.lang = ${lang}
		  AND derivation.revision = ${revision} AND derivation.status <> 'done'
		  AND resource.id = derivation.resource_id AND resource.revision = ${revision}
		RETURNING derivation.kind
	`);
	return rows.length > 0;
}

/** Replaces what a Resource is about; false when its revision changed or already settled. */
export async function completeEntities(db: NodePgDatabase, resourceId: string, revision: number, entities: readonly ResourceEntity[]) {
	return db.transaction(async (tx) => {
		const { rows } = await tx.execute<{ kind: string }>(sql`
			WITH locked AS (
				SELECT id FROM resources WHERE id = ${resourceId}::uuid AND revision = ${revision} FOR UPDATE
			), settled AS (
				UPDATE resource_derivations SET
					status = 'done', retry_at = NULL, error = NULL, updated_at = NOW()
				WHERE resource_id = ${resourceId}::uuid AND kind = 'entities' AND lang = ''
				  AND revision = ${revision} AND status <> 'done'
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
 * Records that a derivation failed: the sweep starts another run after a doubling wait, until its attempts are spent.
 * A failure for an old revision or an already-settled row changes nothing.
 */
export async function failDerivation(db: NodePgDatabase, resourceId: string, { kind, lang }: Derivation, revision: number, error: string) {
	await db.execute(sql`
		UPDATE resource_derivations SET
			status = 'failed', error = LEFT(${error}, 500), updated_at = NOW(),
			retry_at = CASE WHEN attempts >= ${MAX_DERIVATION_ATTEMPTS} THEN NULL
			                ELSE NOW() + interval '30 minutes' * power(2, attempts) END
		WHERE resource_id = ${resourceId}::uuid AND kind = ${kind} AND lang = ${lang}
		  AND revision = ${revision} AND status = 'pending'
	`);
}

/** A claimed derivation run; `(resourceId, kind, lang, revision, attempts)` uniquely names its Workflow instance. */
export type DerivationRun = Derivation & Readonly<{ resourceId: string; revision: number; attempts: number }>;

const RUN_COLUMNS = sql`derivation.resource_id::text AS "resourceId", derivation.kind, derivation.lang,
	derivation.revision, derivation.attempts`;

/**
 * Gives a Resource's entities to a new run, to derive them again from its current revision; existing entities stay
 * until replaced. Null when a run is already leased for it or the Resource has no original.
 */
export async function claimEntities(db: NodePgDatabase, resourceId: string): Promise<DerivationRun | null> {
	const { rows } = await db.execute<DerivationRun>(sql`
		INSERT INTO resource_derivations AS derivation (resource_id, kind, lang, revision, status, attempts, retry_at, error, updated_at)
		SELECT resource.id, 'entities', '', resource.revision, 'pending', 1, NOW() + ${DERIVATION_LEASE}, NULL, NOW()
		FROM resources resource
		WHERE resource.id = ${resourceId}::uuid AND ${READABLE_ORIGINAL_SQL}
		ON CONFLICT (resource_id, kind, lang) DO UPDATE SET
			(status, retry_at, error, updated_at) = ('pending', NOW() + ${DERIVATION_LEASE}, NULL, NOW()),
			attempts = CASE WHEN derivation.revision = EXCLUDED.revision THEN derivation.attempts + 1 ELSE 1 END
		WHERE derivation.revision = EXCLUDED.revision
		  AND NOT (derivation.status = 'pending' AND derivation.retry_at > NOW())
		RETURNING ${RUN_COLUMNS}
	`);
	return rows[0] ?? null;
}

/**
 * Leases each due derivation whose wait or previous lease elapsed and attempts remain; translations only while fewer
 * than `MAX_RUNNING_TRANSLATIONS` hold active leases and their language's card has settled.
 */
export async function claimDueDerivations(db: NodePgDatabase, limit: number): Promise<DerivationRun[]> {
	const { rows } = await db.execute<DerivationRun>(sql`
		UPDATE resource_derivations derivation SET
			status = 'pending',
			attempts = derivation.attempts + 1,
			retry_at = NOW() + CASE WHEN derivation.kind = 'translation' THEN ${TRANSLATION_LEASE} ELSE ${DERIVATION_LEASE} END,
			updated_at = NOW()
		FROM (
			SELECT due.resource_id, due.kind, due.lang
			FROM resource_derivations due
			JOIN resources resource ON resource.id = due.resource_id AND resource.revision = due.revision
			WHERE due.status <> 'done' AND due.retry_at <= NOW() AND due.attempts < ${MAX_DERIVATION_ATTEMPTS}
			  AND (due.kind <> 'translation' OR (due.resource_id, due.lang) IN (
			    SELECT waiting.resource_id, waiting.lang
			    FROM resource_derivations waiting
			    JOIN resources translated ON translated.id = waiting.resource_id AND translated.revision = waiting.revision
			    WHERE waiting.kind = 'translation' AND waiting.status <> 'done'
			      AND waiting.retry_at <= NOW() AND waiting.attempts < ${MAX_DERIVATION_ATTEMPTS}
			      -- A translation reads its language's card for the names to keep, so it waits while that card is being written.
			      AND NOT EXISTS (
			        SELECT 1 FROM resource_derivations card
			        WHERE card.resource_id = waiting.resource_id AND card.kind = 'summary' AND card.lang = waiting.lang AND card.status = 'pending'
			      )
			    ORDER BY waiting.retry_at
			    LIMIT GREATEST(0, ${MAX_RUNNING_TRANSLATIONS} - (
			      SELECT count(*) FROM resource_derivations running
			      WHERE running.kind = 'translation' AND running.status = 'pending' AND running.retry_at > NOW()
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

/** The stored original a derivation reads, while it is still at `revision`. */
export async function loadDerivationSource(db: NodePgDatabase, resourceId: string, revision: number) {
	const { rows } = await db.execute<Omit<DerivationSource, 'content'> & { tree: Root | null }>(sql`
		SELECT resource.kind, resource.resource_platform AS "resourcePlatform", resource.original_lang AS "originalLang",
		       COALESCE(resource.source_name, '') AS source,
		       ARRAY(SELECT creator.name FROM resource_creators creator WHERE creator.resource_id = resource.id ORDER BY creator.position) AS byline,
		       resource.title, resource.description, body.tree
		FROM resources resource
		LEFT JOIN resource_content body ON body.resource_id = resource.id
		WHERE resource.id = ${resourceId}::uuid AND resource.revision = ${revision}
	`);
	const row = rows[0];
	if (!row) return null;
	const { tree, ...source } = row;
	return { ...source, content: tree ? stringifyMarkdown(tree).slice(0, DERIVATION_SOURCE_MAX_CHARS) : '' };
}

/** What an import shows for the cards and content translations of `revision`: running while one is open, failed once one failed. */
export async function importProgress(db: NodePgDatabase, resourceId: string, revision: number): Promise<'running' | 'failed' | null> {
	const { rows } = await db.execute<{ status: 'pending' | 'done' | 'failed' }>(sql`
		SELECT status FROM resource_derivations
		WHERE resource_id = ${resourceId}::uuid AND kind IN ('summary', 'translation') AND revision = ${revision}
	`);
	const states = rows.map(({ status }) => status);
	return states.includes('pending') ? 'running' : states.includes('failed') ? 'failed' : null;
}

/** Kinds whose content can be translated (every non-image kind). */
const TRANSLATABLE_KINDS = RESOURCE_KIND_NAMES.filter((kind) => RESOURCE_KINDS[kind].medium !== 'image');

/** What a translation of `revision` reads; null once replaced or no longer translatable. */
export async function loadResourceTranslationInput(db: NodePgDatabase, resourceId: string, revision: number, lang: ContentTranslationLang) {
	const { rows } = await db.execute<{
		id: string;
		kind: ResourceKind;
		originalLang: string;
		title: string;
		summary: string | null;
		tree: Root | null;
	}>(sql`
		SELECT resource.id::text, resource.kind, resource.original_lang AS "originalLang",
		       COALESCE(NULLIF(BTRIM(card.title), ''), resource.title, '') AS title,
		       card.summary,
		       original.tree
		FROM resources resource
		LEFT JOIN resource_content original ON original.resource_id = resource.id
		LEFT JOIN resource_derivations card
		  ON card.resource_id = resource.id AND card.kind = 'summary' AND card.lang = ${lang} AND card.status = 'done'
		WHERE resource.id = ${resourceId}::uuid AND resource.revision = ${revision}
	`);
	const row = rows[0];
	return row && isTranslatable(row, lang) ? row : null;
}

/** Shared `ON CONFLICT` clause for leasing a translation row unless an active lease for the same revision holds it. */
const LEASE_TRANSLATION_UPSERT_SQL = sql`ON CONFLICT (resource_id, kind, lang) DO UPDATE SET
		(revision, status, retry_at, error, updated_at) =
		(EXCLUDED.revision, 'pending', EXCLUDED.retry_at, NULL, NOW()),
		attempts = CASE WHEN current.revision = EXCLUDED.revision THEN current.attempts + 1 ELSE 1 END,
		${KEEP_TEXT_OF_SAME_REVISION_SQL}
	WHERE current.revision <> EXCLUDED.revision
	   OR current.status = 'failed'
	   OR (current.status = 'pending' AND (current.retry_at IS NULL OR current.retry_at <= NOW()))`;

/**
 * Checks eligibility and atomically leases one reader-requested content translation in a single round trip.
 * Returns whether the translation is unavailable, already complete, already running, or newly admitted with its run.
 */
export async function claimTranslation(
	db: NodePgDatabase,
	resourceId: string,
	lang: ContentTranslationLang,
): Promise<
	| { status: 'unavailable' }
	| { status: 'complete' }
	| { status: 'running'; admitted: false }
	| { status: 'running'; admitted: true; run: DerivationRun }
> {
	const { rows } = await db.execute<{
		kind: ResourceKind;
		originalLang: string;
		revision: number;
		characters: number;
		status: string | null;
		translationRevision: number | null;
		hasContent: boolean;
		claimedAttempts: number | null;
	}>(sql`
		WITH candidate AS (
			SELECT resource.id, resource.revision, resource.kind, resource.original_lang AS "originalLang",
			       COALESCE(original.characters, 0) AS characters,
			       translation.status,
			       translation.revision AS "translationRevision",
			       translation.tree IS NOT NULL AS "hasContent"
			FROM resources resource
			LEFT JOIN resource_content original ON original.resource_id = resource.id
			LEFT JOIN resource_derivations translation
			  ON translation.resource_id = resource.id AND translation.kind = 'translation' AND translation.lang = ${lang}
			WHERE resource.id = ${resourceId}::uuid AND resource.revision > 0
		), claimed AS (
			INSERT INTO resource_derivations AS current
				(resource_id, kind, lang, revision, status, attempts, retry_at, error, updated_at)
			SELECT candidate.id, 'translation', ${lang}, candidate.revision, 'pending', 1, NOW() + ${TRANSLATION_LEASE}, NULL, NOW()
			FROM candidate
			WHERE candidate.characters > 0
			  AND candidate.kind = ANY(${sql.param(TRANSLATABLE_KINDS)}::text[])
			  AND candidate."originalLang" <> ${lang}
			  AND candidate."originalLang" NOT LIKE ${`${lang}-%`}
			  AND NOT COALESCE(candidate.status = 'done' AND candidate."hasContent", false)
			${LEASE_TRANSLATION_UPSERT_SQL}
			RETURNING attempts
		)
		SELECT candidate.kind, candidate."originalLang", candidate.revision, candidate.characters,
		       candidate.status, candidate."translationRevision", candidate."hasContent",
		       claimed.attempts AS "claimedAttempts"
		FROM candidate LEFT JOIN claimed ON true
	`);
	const row = rows[0];
	if (!row) return { status: 'unavailable' };
	const state = contentTranslationState(row, { status: row.status, revision: row.translationRevision, hasContent: row.hasContent }, lang);
	if (state === 'none') return { status: 'unavailable' };
	if (state === 'ready') return { status: 'complete' };
	if (row.claimedAttempts === null) return { status: 'running', admitted: false };
	return {
		status: 'running',
		admitted: true,
		run: { resourceId, kind: 'translation', lang, revision: row.revision, attempts: row.claimedAttempts },
	};
}

/** Leases every due + automatic content translation ready for `resourceId` after an acquisition write. */
export async function claimPendingTranslations(
	db: NodePgDatabase,
	resourceId: string,
	automaticLangs: readonly ContentTranslationLang[],
): Promise<DerivationRun[]> {
	const { rows } = await db.execute<DerivationRun>(sql`
		WITH due AS (
			SELECT lang FROM resource_derivations
			WHERE resource_id = ${resourceId}::uuid
			  AND kind = 'translation' AND status = 'pending' AND (retry_at IS NULL OR retry_at <= NOW())
			UNION
			SELECT lang
			FROM resources resource
			LEFT JOIN resource_content original ON original.resource_id = resource.id
			CROSS JOIN unnest(${sql.param([...automaticLangs])}::text[]) AS lang
			WHERE resource.id = ${resourceId}::uuid AND resource.revision > 0
			  AND ${AUTOMATIC_CONTENT_TRANSLATION_SQL}
		)
		INSERT INTO resource_derivations AS current
			(resource_id, kind, lang, revision, status, attempts, retry_at, error, updated_at)
		SELECT resource.id, 'translation', due.lang, resource.revision, 'pending', 1,
		       NOW() + ${TRANSLATION_LEASE}, NULL, NOW()
		FROM resources resource JOIN due ON true
		WHERE resource.id = ${resourceId}::uuid AND resource.revision > 0
		${LEASE_TRANSLATION_UPSERT_SQL}
		RETURNING resource_id::text AS "resourceId", kind, lang, revision, attempts
	`);
	return rows;
}
