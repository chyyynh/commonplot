// Translations: which Resources' content translates, and into what.
import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Root } from 'mdast';
import { AUTOMATIC_TRANSLATION_LANGS, CONTENT_TRANSLATION_LANGS, type ContentTranslationLang } from '../contracts/languages';
import { RESOURCE_KINDS, type ResourceKind, type ResourcePlatform } from '../contracts/resource-kinds';
import { isWrittenInOriginal } from '../contracts/resource-language';
import { PDF_MIME } from '../contracts/storage-keys';
import type { TranslatedContent } from '../services/translation';
import { DERIVATION_RUN_PREFIX, type Derivation, KEEP_TEXT_OF_SAME_INPUT_SQL, settleDerivation } from './derivations';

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
			${KEEP_TEXT_OF_SAME_INPUT_SQL}
		WHERE current.input_hash <> EXCLUDED.input_hash OR (current.run_id IS NULL AND current.status <> 'done')
		RETURNING run_id AS "runId"
	`);
	return rows[0]?.runId ?? null;
}
