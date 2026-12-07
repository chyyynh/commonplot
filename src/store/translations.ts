// Translations: which Resources' content translates, and into what.
import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Root } from 'mdast';
import { AUTOMATIC_TRANSLATION_LANGS, type ContentTranslationLang } from '../contracts/languages';
import type { ResourceKind } from '../contracts/resource-kinds';
import { contentTranslationState, isTranslatable, MAX_AUTOMATIC_CONTENT_CHARACTERS } from '../contracts/resource-language';
import type { TranslatedContent } from '../services/translation';
import { DERIVATION_RUN_PREFIX, KEEP_TEXT_OF_SAME_INPUT_SQL, settleDerivation } from './derivations';

type ResourceTranslationCandidate = Readonly<{ kind: ResourceKind; originalLang: string }>;

const CANDIDATE_COLUMNS = sql`resource.id::text, resource.text_hash AS "textHash", resource.kind, resource.original_lang AS "originalLang"`;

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
export const AUTOMATIC_CONTENT_TRANSLATION_SQL = sql`(
	EXISTS (
		SELECT 1 FROM resource_requests discovery
		WHERE discovery.requester = 'monitor' AND discovery.status = 'fulfilled'
		  AND (discovery.resource_id = resource.id
		       OR discovery.resource_id IN (SELECT carrier.id FROM resources carrier WHERE carrier.subject_resource_id = resource.id))
	)
	AND COALESCE(original.characters, 0) <= ${MAX_AUTOMATIC_CONTENT_CHARACTERS}
)`;

/**
 * A stored Resource whose content translates into `lang`: how its translation stands, whether it translates
 * automatically, and the text its translation row is of.
 */
export async function loadTranslationCandidate(db: NodePgDatabase, resourceId: string, lang: ContentTranslationLang) {
	const result = await db.execute<
		ResourceTranslationCandidate & {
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
		WHERE resource.id = ${resourceId}::uuid
		  AND resource.text_hash IS NOT NULL
	`);
	const row = result.rows[0];
	return row && isTranslatable(row, lang) ? { ...row, state: contentTranslationState(row, row, lang) } : null;
}

/**
 * Claims every content translation due for `resourceId` in one query: pending rows opened on write, plus any
 * `automaticLangs` eligible now (such as when a monitor discovers a Resource already stored by a user).
 */
export async function claimPendingTranslations(db: NodePgDatabase, resourceId: string, automaticLangs: readonly ContentTranslationLang[]) {
	const { rows } = await db.execute<{ lang: ContentTranslationLang; inputHash: string; runId: string }>(sql`
		WITH due AS (
			SELECT lang FROM resource_derivations
			WHERE resource_id = ${resourceId}::uuid AND kind = 'translation' AND status = 'pending' AND run_id IS NULL
			UNION
			SELECT lang
			FROM resources resource
			LEFT JOIN resource_content original ON original.resource_id = resource.id
			CROSS JOIN unnest(${sql.param([...automaticLangs])}::text[]) AS lang
			WHERE resource.id = ${resourceId}::uuid AND resource.text_hash IS NOT NULL
			  AND ${AUTOMATIC_CONTENT_TRANSLATION_SQL}
		)
		INSERT INTO resource_derivations AS current
			(resource_id, kind, lang, input_hash, status, attempts, run_id, retry_at, error, updated_at)
		SELECT resource.id, 'translation', due.lang, resource.text_hash, 'pending', 1,
		       ${DERIVATION_RUN_PREFIX} || gen_random_uuid(), NULL, NULL, NOW()
		FROM resources resource JOIN due ON true
		WHERE resource.id = ${resourceId}::uuid AND resource.text_hash IS NOT NULL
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
			${KEEP_TEXT_OF_SAME_INPUT_SQL}
		WHERE current.input_hash <> EXCLUDED.input_hash OR (current.run_id IS NULL AND current.status <> 'done')
		RETURNING run_id AS "runId"
	`);
	return rows[0]?.runId ?? null;
}
