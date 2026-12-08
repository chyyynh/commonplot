import type { WorkflowStep } from 'cloudflare:workers';
import { NonRetryableError } from 'cloudflare:workflows';
import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { z } from 'zod';
import { canonicalPaperUrl, paperIdentifiersFromIdentity } from '../../contracts/paper-identity';
import type { StoredReferenceEntry } from '../../contracts/resource-kinds';
import { errorMessage } from '../../lib/response';
import { STORAGE_STEP, stepJson } from '../../lib/workflow-step';
import { MATCHING_KEY_IDS_SQL, withCoreDb } from '../../store/db';
import { fetchCrossrefDepositedReferences, matchDepositedReferences, resolveCrossrefReferenceDoi } from './crossref';

type StoredReference = { ordinal: number; text: string };
type ReferenceDoi = StoredReference & { doi: string };

/** A paper's publisher DOI (not an arXiv DOI) and its bibliography entries that have no DOI or arXiv id yet. */
async function loadUnresolvedReferences(db: NodePgDatabase, resourceId: string) {
	const { rows } = await db.execute<{ doi: string | null; bibliography: StoredReferenceEntry[] | null }>(sql`
		SELECT (
			SELECT identifier.value FROM resource_keys identifier
			WHERE identifier.resource_id = resource.id AND identifier.scheme = 'doi' AND identifier.value NOT LIKE '10.48550/%'
			ORDER BY identifier.preferred DESC, identifier.value LIMIT 1
		) AS doi, body.bibliography
		FROM resources resource
		LEFT JOIN resource_content body ON body.resource_id = resource.id
		WHERE resource.id = ${resourceId}::uuid AND resource.kind = 'paper'
	`);
	const row = rows[0];
	return {
		doi: row?.doi ?? null,
		references: (row?.bibliography ?? []).flatMap(({ ordinal, text, doi, arxivId }) => (doi || arxivId ? [] : [{ ordinal, text }])),
	};
}

/** Stamps newly resolved DOIs onto `resource_content.bibliography` and upserts the matching `'cites'` links. */
async function persistReferenceDois(db: NodePgDatabase, resourceId: string, updates: readonly ReferenceDoi[]): Promise<number> {
	const byOrdinal = new Map(updates.map((update) => [update.ordinal, update]));
	return db.transaction(async (tx) => {
		const { rows } = await tx.execute<{ bibliography: StoredReferenceEntry[] | null }>(sql`
			SELECT body.bibliography
			FROM resources resource JOIN resource_content body ON body.resource_id = resource.id
			WHERE resource.id = ${resourceId}::uuid AND resource.kind = 'paper'
			FOR UPDATE OF resource
		`);
		const stored = rows[0]?.bibliography;
		if (!stored?.length) return 0;
		const cites: { ordinal: number; normalizedUrl: string; identifiers: ReturnType<typeof paperIdentifiersFromIdentity> }[] = [];
		const next = stored.map((entry) => {
			const hit = byOrdinal.get(entry.ordinal);
			if (!hit || hit.text !== entry.text || entry.doi || entry.arxivId) return entry;
			cites.push({
				ordinal: entry.ordinal,
				normalizedUrl: canonicalPaperUrl({ doi: hit.doi }),
				identifiers: paperIdentifiersFromIdentity({ doi: hit.doi }),
			});
			return { ...entry, doi: hit.doi };
		});
		if (!cites.length) return 0;
		await tx.execute(sql`
			WITH updated AS (
				UPDATE resource_content SET bibliography = ${JSON.stringify(next)}::jsonb WHERE resource_id = ${resourceId}::uuid
			)
			INSERT INTO resource_links (source_resource_id, kind, ordinal, normalized_url, target_resource_id)
			SELECT ${resourceId}::uuid, 'cites', resolved.ordinal, resolved.normalized_url,
			       CASE WHEN resolved.cnt = 1 AND resolved.target_id <> ${resourceId}::uuid THEN resolved.target_id END
			FROM (
				SELECT (c.value->>'ordinal')::integer AS ordinal, c.value->>'normalizedUrl' AS normalized_url,
				       count(DISTINCT candidate.id) AS cnt, (array_agg(DISTINCT candidate.id))[1] AS target_id
				FROM jsonb_array_elements(${JSON.stringify(cites)}::jsonb) AS c(value)
				LEFT JOIN LATERAL (${MATCHING_KEY_IDS_SQL(sql`c.value`)}) candidate ON true
				GROUP BY (c.value->>'ordinal')::integer, c.value->>'normalizedUrl'
			) resolved
			ON CONFLICT (source_resource_id, kind, ordinal) DO UPDATE SET
				normalized_url = EXCLUDED.normalized_url,
				target_resource_id = EXCLUDED.target_resource_id
		`);
		return cites.length;
	});
}

const CROSSREF_BATCH_SIZE = 10;
const CROSSREF_PACE_MS = 350;
const CROSSREF_STEP = { retries: { limit: 2, delay: '5 seconds', backoff: 'exponential' }, timeout: '30 seconds' } as const;
/** Ten sequential searches at up to 12 s each, with pacing between them. */
const CROSSREF_BATCH_STEP = { retries: CROSSREF_STEP.retries, timeout: '180 seconds' } as const;

/**
 * Search Crossref for each citation, ten to a step. A citation Crossref rejects or answers malformed is skipped; a transient failure retries
 * its batch, and a batch that keeps failing is skipped rather than failing the paper.
 */
async function resolveReferenceDois(step: WorkflowStep, references: readonly StoredReference[]): Promise<ReferenceDoi[]> {
	const updates: ReferenceDoi[] = [];
	for (let offset = 0; offset < references.length; offset += CROSSREF_BATCH_SIZE) {
		const batch = references.slice(offset, offset + CROSSREF_BATCH_SIZE);
		const resolved = await step
			.do(`resolve-crossref-references-v3-${offset / CROSSREF_BATCH_SIZE}`, CROSSREF_BATCH_STEP, async () => {
				const dois: ReferenceDoi[] = [];
				for (const [index, reference] of batch.entries()) {
					if (index) await scheduler.wait(CROSSREF_PACE_MS);
					try {
						const doi = await resolveCrossrefReferenceDoi(reference.text);
						if (doi) dois.push({ ...reference, doi });
					} catch (error) {
						if (!(error instanceof NonRetryableError || error instanceof z.ZodError)) throw error;
						console.warn({ tag: 'CROSSREF', event: 'reference_resolution_failed', ordinal: reference.ordinal, error: errorMessage(error) });
					}
				}
				return dois;
			})
			.catch((error) => {
				console.warn({ tag: 'CROSSREF', event: 'reference_batch_failed', first_ordinal: batch[0]!.ordinal, error: errorMessage(error) });
				return [];
			});
		updates.push(...resolved);
	}
	return updates;
}

/**
 * Give this paper's printed bibliography DOIs. A paper with a DOI reads its publisher's deposited
 * reference list once; only without a deposited list (preprints, closed publishers) does each citation search Crossref.
 */
export async function stageResourceReferences(env: CoreEnv, step: WorkflowStep, resourceId: string): Promise<void> {
	const { doi, references } = await stepJson(step, 'load-unresolved-references-v3', STORAGE_STEP, () =>
		withCoreDb(env, (db) => loadUnresolvedReferences(db, resourceId)),
	);
	if (!references.length) return;
	const deposited = doi
		? await stepJson(step, 'fetch-crossref-deposited-references-v1', CROSSREF_STEP, () => fetchCrossrefDepositedReferences(doi))
		: [];
	const updates = deposited.length ? matchDepositedReferences(references, deposited) : await resolveReferenceDois(step, references);
	const enrichedCount = updates.length
		? await step.do('persist-crossref-reference-dois-v2', STORAGE_STEP, async () => {
				return withCoreDb(env, (db) => persistReferenceDois(db, resourceId, updates));
			})
		: 0;
	console.info({
		tag: 'RESOURCE_REFERENCES',
		event: 'reference_enrichment_completed',
		resource_id: resourceId,
		source: deposited.length ? 'deposited' : 'search',
		deposited_count: deposited.length,
		unresolved_reference_count: references.length,
		crossref_enriched_count: enrichedCount,
	});
}
