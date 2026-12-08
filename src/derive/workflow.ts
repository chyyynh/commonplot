// Derivations of a written original — its entities and its content translations (with translated title and excerpt).
// Each is a row in resource_derivations, so a failure leaves the Resource published and a later run derives it again.
// Pending rows carry a `retry_at` lease; if a run dies without settling, the sweep re-claims it once the lease expires.
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Root } from 'mdast';
import type { ContentTranslationLang } from '../contracts/languages';
import { excerptOf, stringifyMarkdown } from '../contracts/markdown';
import { RESOURCE_KIND_NAMES, RESOURCE_KINDS, type ResourceKind } from '../contracts/resource-kinds';
import { contentTranslationState, isTranslatable, MAX_AUTOMATIC_CONTENT_CHARACTERS } from '../contracts/resource-language';
import { coreExports, createInstances } from '../exports.ts';
import { AI_STEP } from '../lib/ai-model';
import { errorMessage, namedErrorMessage } from '../lib/response';
import { STORAGE_STEP, stepJson } from '../lib/workflow-step';
import { READABLE_ORIGINAL_SQL, withCoreDb } from '../store/db';
import { extractResourceEntities, replaceResourceEntities, type ResourceEntity } from './entities';
import { failureReason, translateContent, type TranslatedContent } from './translation';

/**
 * What Core derives from an original after it is written; each lands, fails and retries on its own. An `entities` row
 * extracts named entities; a `translation` row holds the translated title, excerpt (`summary`) and content (`tree`).
 */
type Derivation = Readonly<{ kind: 'entities'; lang: '' } | { kind: 'translation'; lang: ContentTranslationLang }>;
/** A claimed derivation run; `(resourceId, kind, lang, revision, attempts)` uniquely names its Workflow instance. */
type DerivationRun = Derivation & Readonly<{ resourceId: string; revision: number; attempts: number }>;
/** What entity extraction reads from a stored original. */
type DerivationSource = Readonly<{ title: string | null; content: string }>;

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
/** Maximum characters entity extraction reads, so a long original never bloats the step's checkpoint. */
const DERIVATION_SOURCE_MAX_CHARS = 6_000;
/** Kinds whose content can be translated (every non-image kind). */
const TRANSLATABLE_KINDS = RESOURCE_KIND_NAMES.filter((kind) => RESOURCE_KINDS[kind].medium !== 'image');

const RUN_COLUMNS = sql`derivation.resource_id::text AS "resourceId", derivation.kind, derivation.lang,
	derivation.revision, derivation.attempts`;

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
 * In the transaction that writes an original: opens `entities` and any translations it needs (automatic ones and any
 * language a reader already paid for); obsolete derivations for an existing row were already pruned by the write's
 * clear CTE. Inline `entities` gets a `DERIVATION_LEASE` grace window before the sweep retries it; translations are
 * due immediately.
 */
export async function syncDerivations(
	tx: NodePgDatabase,
	resourceId: string,
	automaticLangs: readonly ContentTranslationLang[],
	translatableLangs: readonly ContentTranslationLang[],
	existing: boolean,
) {
	const { rows } = await tx.execute<{ kind: Derivation['kind']; lang: string }>(sql`
		WITH required AS (
			SELECT 'entities'::text AS kind, ''::text AS lang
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
		deriveEntities: rows.some((row) => row.kind === 'entities'),
		pendingTranslations: rows.flatMap((row) => (row.kind === 'translation' ? [row.lang as ContentTranslationLang] : [])),
	};
}

/** Pending derivations for `revision` (inline entities and due translations), read on persistence replay. */
export async function pendingDerivations(tx: NodePgDatabase, resourceId: string, revision: number) {
	const { rows } = await tx.execute<{ kind: Derivation['kind']; lang: string }>(sql`
		SELECT kind, lang FROM resource_derivations
		WHERE resource_id = ${resourceId}::uuid AND revision = ${revision} AND status = 'pending'
	`);
	return {
		deriveEntities: rows.some((row) => row.kind === 'entities'),
		pendingTranslations: rows.flatMap((row) => (row.kind === 'translation' ? [row.lang as ContentTranslationLang] : [])),
	};
}

/** What an import shows for the content translations of `revision`: running while one is open, failed once one failed. */
export async function importProgress(db: NodePgDatabase, resourceId: string, revision: number): Promise<'running' | 'failed' | null> {
	const { rows } = await db.execute<{ status: 'pending' | 'done' | 'failed' }>(sql`
		SELECT status FROM resource_derivations
		WHERE resource_id = ${resourceId}::uuid AND kind = 'translation' AND revision = ${revision}
	`);
	const states = rows.map(({ status }) => status);
	return states.includes('pending') ? 'running' : states.includes('failed') ? 'failed' : null;
}

/** Settles a content translation as done for `revision`; null keeps whatever text it has (skipped/empty). */
async function completeTranslation(
	db: NodePgDatabase,
	resourceId: string,
	revision: number,
	lang: ContentTranslationLang,
	translation: TranslatedContent | null = null,
): Promise<boolean> {
	const tree = translation ? JSON.stringify(translation.tree) : null;
	const { rows } = await db.execute<{ kind: string }>(sql`
		UPDATE resource_derivations derivation SET
			status = 'done',
			title = CASE WHEN ${translation !== null}::boolean THEN ${translation?.title ?? null} ELSE derivation.title END,
			summary = CASE WHEN ${translation !== null}::boolean THEN ${translation?.excerpt ?? null} ELSE derivation.summary END,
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

/** Replaces what a Resource is about; false when its revision changed or already settled. */
async function completeEntities(db: NodePgDatabase, resourceId: string, revision: number, entities: readonly ResourceEntity[]) {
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
			), cleared_mentions_only AS (
				DELETE FROM resource_entities
				WHERE resource_id = ${resourceId}::uuid AND NOT authored AND EXISTS (SELECT 1 FROM settled)
			), cleared_mentions_flags AS (
				UPDATE resource_entities SET subject = false, mentioned = false
				WHERE resource_id = ${resourceId}::uuid AND authored AND EXISTS (SELECT 1 FROM settled)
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
async function failDerivation(db: NodePgDatabase, resourceId: string, { kind, lang }: Derivation, revision: number, error: string) {
	await db.execute(sql`
		UPDATE resource_derivations SET
			status = 'failed', error = LEFT(${error}, 500), updated_at = NOW(),
			retry_at = CASE WHEN attempts >= ${MAX_DERIVATION_ATTEMPTS} THEN NULL
			                ELSE NOW() + interval '30 minutes' * power(2, attempts) END
		WHERE resource_id = ${resourceId}::uuid AND kind = ${kind} AND lang = ${lang}
		  AND revision = ${revision} AND status = 'pending'
	`);
}

/**
 * Gives a Resource's entities to a new run, to derive them again from its current revision; existing entities stay
 * until replaced. Null when a run is already leased for it or the Resource has no original.
 */
async function claimEntities(db: NodePgDatabase, resourceId: string): Promise<DerivationRun | null> {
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
 * than `MAX_RUNNING_TRANSLATIONS` hold active leases.
 */
async function claimDueDerivations(db: NodePgDatabase, limit: number): Promise<DerivationRun[]> {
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
			WHERE due.status <> 'done' AND due.kind <> 'summary' AND due.retry_at <= NOW() AND due.attempts < ${MAX_DERIVATION_ATTEMPTS}
			  AND (due.kind <> 'translation' OR (due.resource_id, due.lang) IN (
			    SELECT waiting.resource_id, waiting.lang
			    FROM resource_derivations waiting
			    JOIN resources translated ON translated.id = waiting.resource_id AND translated.revision = waiting.revision
			    WHERE waiting.kind = 'translation' AND waiting.status <> 'done'
			      AND waiting.retry_at <= NOW() AND waiting.attempts < ${MAX_DERIVATION_ATTEMPTS}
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

/** The stored original entity extraction reads, while it is still at `revision`. */
async function loadDerivationSource(db: NodePgDatabase, resourceId: string, revision: number) {
	const { rows } = await db.execute<Omit<DerivationSource, 'content'> & { tree: Root | null }>(sql`
		SELECT resource.title, body.tree
		FROM resources resource
		LEFT JOIN resource_content body ON body.resource_id = resource.id
		WHERE resource.id = ${resourceId}::uuid AND resource.revision = ${revision}
	`);
	const row = rows[0];
	if (!row) return null;
	const { tree, ...source } = row;
	return { ...source, content: tree ? stringifyMarkdown(tree).slice(0, DERIVATION_SOURCE_MAX_CHARS) : '' };
}

/** What a translation of `revision` reads; null once replaced or no longer translatable. */
async function loadResourceTranslationInput(db: NodePgDatabase, resourceId: string, revision: number, lang: ContentTranslationLang) {
	const { rows } = await db.execute<{
		id: string;
		kind: ResourceKind;
		originalLang: string;
		title: string | null;
		tree: Root | null;
	}>(sql`
		SELECT resource.id::text, resource.kind, resource.original_lang AS "originalLang",
		       NULLIF(BTRIM(resource.title), '') AS title,
		       original.tree
		FROM resources resource
		LEFT JOIN resource_content original ON original.resource_id = resource.id
		WHERE resource.id = ${resourceId}::uuid AND resource.revision = ${revision}
	`);
	const row = rows[0];
	return row && isTranslatable(row, lang) ? row : null;
}

/**
 * Checks eligibility and atomically leases one reader-requested content translation in a single round trip.
 * Returns whether the translation is unavailable, already complete, already running, or newly admitted with its run.
 */
async function claimTranslation(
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
			WHERE resource.id = ${resourceId}::uuid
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
async function claimPendingTranslations(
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
			WHERE resource.id = ${resourceId}::uuid
			  AND ${AUTOMATIC_CONTENT_TRANSLATION_SQL}
		)
		INSERT INTO resource_derivations AS current
			(resource_id, kind, lang, revision, status, attempts, retry_at, error, updated_at)
		SELECT resource.id, 'translation', due.lang, resource.revision, 'pending', 1,
		       NOW() + ${TRANSLATION_LEASE}, NULL, NOW()
		FROM resources resource JOIN due ON true
		WHERE resource.id = ${resourceId}::uuid
		${LEASE_TRANSLATION_UPSERT_SQL}
		RETURNING resource_id::text AS "resourceId", kind, lang, revision, attempts
	`);
	return rows;
}

/**
 * Derives entities for `revision`; true when it wrote something. A failure is recorded, not thrown.
 */
export async function deriveEntities(
	env: CoreEnv,
	step: WorkflowStep,
	resourceId: string,
	revision: number,
	source: DerivationSource,
	processingId: string,
): Promise<boolean> {
	try {
		const entities = await step.do('derive-entities-v2', AI_STEP, () => extractResourceEntities(source, env, processingId));
		return await step.do('persist-derived-entities-v2', STORAGE_STEP, () =>
			withCoreDb(env, (db) => completeEntities(db, resourceId, revision, entities)),
		);
	} catch (error) {
		const message = namedErrorMessage(error);
		console.error({
			tag: 'DERIVATION',
			msg: 'Derivation failed',
			kind: 'entities',
			lang: '',
			resource_id: resourceId,
			run_id: processingId,
			error: message,
		});
		await step.do('record-failed-entities-v1', STORAGE_STEP, () =>
			withCoreDb(env, (db) => failDerivation(db, resourceId, { kind: 'entities', lang: '' }, revision, message)),
		);
		return false;
	}
}

type ResourceDerivationPayload = Derivation & { resourceId: string; revision: number };

/** Deterministic Workflow instance for a claimed attempt, so starting the same claim twice is a no-op. */
function derivationInstance({ resourceId, revision, attempts, ...derivation }: DerivationRun) {
	return {
		id: `rd-${resourceId}-${derivation.kind}${derivation.lang ? `-${derivation.lang}` : ''}-r${revision}-a${attempts}`,
		params: { resourceId, revision, ...(derivation as Derivation) } satisfies ResourceDerivationPayload,
	};
}

/** A run of one derivation: a translation, or entities the acquisition that wrote the original did not settle. */
export class ResourceDerivationWorkflow extends WorkflowEntrypoint<CoreEnv, ResourceDerivationPayload> {
	async run(event: WorkflowEvent<ResourceDerivationPayload>, step: WorkflowStep) {
		const { resourceId, revision, ...derivation } = event.payload;
		const runId = event.instanceId;
		if (derivation.kind === 'translation')
			return {
				status: (await translateResource(this.env, step, resourceId, revision, derivation.lang)) ? 'written' : 'unchanged',
			};
		// A failed load is recorded too: this run would never load again, and the sweep starts the next.
		const source = await step
			.do('load-derivation-source-v4', STORAGE_STEP, () => withCoreDb(this.env, (db) => loadDerivationSource(db, resourceId, revision)))
			.catch(async (error: unknown) => {
				const message = namedErrorMessage(error);
				await step.do('record-failed-load-v1', STORAGE_STEP, () =>
					withCoreDb(this.env, (db) => failDerivation(db, resourceId, derivation, revision, message)),
				);
				return undefined;
			});
		if (source === undefined) return { status: 'unchanged' as const };
		if (!source) return { status: 'superseded' as const };
		if (!(await deriveEntities(this.env, step, resourceId, revision, source, runId))) return { status: 'unchanged' as const };
		return { status: 'written' as const };
	}
}

/** Starts a run that derives a Resource's entities again from its stored text; its id, or null when one already runs. */
export async function rederiveEntities(env: CoreEnv, resourceId: string) {
	const run = await withCoreDb(env, (db) => claimEntities(db, resourceId));
	if (!run) return null;
	const instance = derivationInstance(run);
	await createInstances(coreExports.ResourceDerivationWorkflow, [instance]);
	return instance.id;
}

const DERIVATION_SWEEP_BATCH = 300;

/** Cron sweep: leases each due derivation (failed, queued, or whose previous lease expired) and starts its run. */
export async function sweepDerivations(db: NodePgDatabase): Promise<void> {
	const due = await claimDueDerivations(db, DERIVATION_SWEEP_BATCH);
	if (!due.length) return;
	await createInstances(coreExports.ResourceDerivationWorkflow, due.map(derivationInstance));
	console.info({ tag: 'DERIVATION', msg: 'Derivation sweep', started: due.length });
}

/** Leases and starts every due content translation for `resourceId` in one query and one Workflow batch. */
export async function admitPendingTranslations(db: NodePgDatabase, resourceId: string, automaticLangs: readonly ContentTranslationLang[]) {
	const claimed = await claimPendingTranslations(db, resourceId, automaticLangs);
	if (!claimed.length) return 0;
	await createInstances(coreExports.ResourceDerivationWorkflow, claimed.map(derivationInstance));
	return claimed.length;
}

/** A reader's request for a stored Resource's content in `lang`; the app Worker bills it when `admitted`. */
export async function requestContentTranslation(env: CoreEnv, resourceId: string, lang: ContentTranslationLang) {
	const started = performance.now();
	return withCoreDb(env, async (db) => {
		const result = await claimTranslation(db, resourceId, lang);
		if (result.status !== 'running' || !result.admitted) return result;
		const claimedAt = performance.now();
		await createInstances(coreExports.ResourceDerivationWorkflow, [derivationInstance(result.run)]);
		console.info({
			tag: 'RESOURCE_TRANSLATION',
			event: 'translation_admitted',
			resource_id: resourceId,
			claim_ms: Math.round(claimedAt - started),
			create_ms: Math.round(performance.now() - claimedAt),
		});
		return { status: 'running' as const, admitted: true };
	});
}

/** Translates `revision` (title and body) into `lang` and stores it; true when it wrote a translation. */
async function translateResource(env: CoreEnv, step: WorkflowStep, resourceId: string, revision: number, lang: ContentTranslationLang) {
	const end = (outcome: 'skipped' | 'superseded', reason: string) => {
		console.info({ tag: 'RESOURCE_TRANSLATION', event: 'translation_outcome', outcome, reason, resource_id: resourceId, lang });
		return false;
	};
	const settle = (outcome: 'skipped', reason: string) =>
		step
			.do(`settle-open-translation-${lang.toLowerCase()}-v3`, STORAGE_STEP, () =>
				withCoreDb(env, (db) => completeTranslation(db, resourceId, revision, lang)),
			)
			.then(() => end(outcome, reason));
	try {
		const resource = await stepJson(step, `load-resource-translation-input-${lang}-v9`, STORAGE_STEP, () =>
			withCoreDb(env, (db) => loadResourceTranslationInput(db, resourceId, revision, lang)),
		);
		if (!resource) return end('superseded', 'superseded');
		if (!resource.tree?.children.length) return await settle('skipped', 'unneeded');
		const translation = await translateContent({ ...resource, tree: resource.tree }, lang, env, step);
		if (!translation) return await settle('skipped', 'empty');
		const persisted = await step.do(`persist-${lang.toLowerCase()}-translation-v5`, STORAGE_STEP, async () =>
			withCoreDb(env, (db) =>
				completeTranslation(db, resourceId, revision, lang, { ...translation, excerpt: excerptOf(translation.tree) }),
			),
		);
		if (!persisted) return end('superseded', 'persist-superseded');
		console.info({
			tag: 'RESOURCE_TRANSLATION',
			event: 'translation_outcome',
			outcome: 'persisted',
			resource_id: resourceId,
			lang,
		});
		await step
			.do('enqueue-translated-ai-search-sync-v1', STORAGE_STEP, async () => {
				await env.RESOURCE_SEARCH_SYNC_QUEUE.send({ resourceId });
			})
			.catch((error: unknown) => {
				console.error({ tag: 'RESOURCE_TRANSLATION', event: 'followup_dispatch_failed', error, resource_id: resourceId });
			});
		return true;
	} catch (error) {
		console.error({
			tag: 'RESOURCE_TRANSLATION',
			event: 'translation_outcome',
			outcome: 'failed',
			reason: failureReason(error),
			error: errorMessage(error),
			resource_id: resourceId,
			lang,
		});
		await step.do(`fail-open-translation-${lang.toLowerCase()}-v2`, STORAGE_STEP, () =>
			withCoreDb(env, (db) => failDerivation(db, resourceId, { kind: 'translation', lang }, revision, failureReason(error))),
		);
		return false;
	}
}
