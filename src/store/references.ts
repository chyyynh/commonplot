import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { canonicalPaperUrl, paperIdentifiersFromIdentity } from '../contracts/paper-identity';
import type { StoredReferenceEntry } from '../contracts/resource-kinds';
import { MATCHING_KEY_IDS_SQL } from './db';

export type StoredReference = { ordinal: number; text: string };
export type ReferenceDoi = StoredReference & { doi: string };

/** A paper's publisher DOI (not an arXiv DOI) and its bibliography entries that have no DOI or arXiv id yet. */
export async function loadUnresolvedReferences(db: NodePgDatabase, resourceId: string) {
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
export async function persistReferenceDois(db: NodePgDatabase, resourceId: string, updates: readonly ReferenceDoi[]): Promise<number> {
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
