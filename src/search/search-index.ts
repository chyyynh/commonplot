import { inArray, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Root } from 'mdast';
import { z } from 'zod';
import { CONTENT_TRANSLATION_LANGS } from '../contracts/languages';
import { stringifyMarkdown } from '../contracts/markdown';
import { RESOURCE_KIND_NAMES, type ResourceKind } from '../contracts/resource-kinds';
import { READABLE_ORIGINAL_SQL, withCoreDb } from '../store/db';
import {
	type CorpusHit,
	documentVectorId,
	PASSAGES_PER_RESULT,
	queryCorpusVectors,
	readDocumentVectors,
	type SearchDocument,
	type SearchPassage,
	syncCorpusVectors,
	vectorResourceId,
} from './corpus-vectors';

// Postgres is canonical; CORPUS_VECTORS is its derived public-corpus index.
/** Past MAX_CHUNKS of English prose; CJK text fills them sooner. */
const ORIGINAL_CONTENT_MAX_CHARS = 30_000;
/** The most results one search returns. */
const RESULT_LIMIT_MAX = 50;
const ResourceKindSchema = z.enum(RESOURCE_KIND_NAMES as [ResourceKind, ...ResourceKind[]]);

type SearchableResourceKind = z.infer<typeof ResourceKindSchema>;

const PublicResourceSearchInputSchema = z.strictObject({
	query: z.string().trim(),
	limit: z.int().min(1).max(RESULT_LIMIT_MAX),
	filters: z
		.strictObject({
			publishedAfter: z.date().optional(),
			kinds: z.array(ResourceKindSchema).optional(),
		})
		.optional(),
});

export type PublicResourceSearchInput = z.input<typeof PublicResourceSearchInputSchema>;

async function loadSearchDocuments(db: NodePgDatabase, resourceIds: readonly string[]) {
	if (!resourceIds.length) return [];
	const result = await db.execute<SearchDocument & { tree: Root | null; fingerprint: string }>(sql`
		SELECT resource.id::text,
		       resource.kind,
		       resource.original_lang,
		       resource.published_date AS published_at,
		       COALESCE(resource.source_name, 'File') AS source,
		       resource.subject_resource_id::text AS subject_id,
		       COALESCE((
		         SELECT jsonb_agg(
		           jsonb_build_object(
		             'lang', translation.lang,
		             'title', translation.title,
		             'summary', translation.summary,
		             'content', NULL
		           )
		           ORDER BY (translation.lang = resource.original_lang) DESC, translation.lang
		         )
		         FROM (
		           SELECT resource.original_lang AS lang, resource.title, resource.excerpt AS summary
		           UNION ALL
		           SELECT tr.lang, COALESCE(NULLIF(BTRIM(tr.title), ''), resource.title), tr.summary
		           FROM resource_derivations tr
		           WHERE tr.resource_id = resource.id AND tr.kind = 'translation' AND tr.status = 'done'
		             AND tr.lang <> resource.original_lang AND ${inArray(sql`tr.lang`, CONTENT_TRANSLATION_LANGS)}
		         ) translation
		       ), '[]'::jsonb) AS translations,
		       (SELECT body.tree FROM resource_content body WHERE body.resource_id = resource.id) AS tree,
		       ${SEARCH_FINGERPRINT_SQL} AS fingerprint
		FROM resources resource
		WHERE ${inArray(sql`resource.id`, resourceIds)}
		  AND ${READABLE_ORIGINAL_SQL}
	`);
	// Only the original's entry carries the text, as Markdown.
	return result.rows.map(({ tree, fingerprint, ...document }) => ({
		fingerprint,
		document: {
			...document,
			translations: document.translations.map((translation) =>
				translation.lang === document.original_lang && tree
					? { ...translation, content: stringifyMarkdown(tree).slice(0, ORIGINAL_CONTENT_MAX_CHARS) }
					: translation,
			),
		},
	}));
}

/** Compact fingerprint of everything indexed for `resource`, so post-sync checks never reload full bodies. */
const SEARCH_FINGERPRINT_SQL = sql`MD5(jsonb_build_array(
	resource.kind, resource.revision, resource.updated_at, resource.published_date, resource.source_name, resource.subject_resource_id,
	(SELECT jsonb_agg(jsonb_build_array(tr.lang, tr.updated_at) ORDER BY tr.lang)
	 FROM resource_derivations tr
	 WHERE tr.resource_id = resource.id AND tr.kind = 'translation' AND tr.status = 'done' AND ${inArray(sql`tr.lang`, CONTENT_TRANSLATION_LANGS)})
)::text)`;

/**
 * Writes these Resources' vectors, deleting those no longer searchable, and returns how many were written and the
 * ids whose snapshot changed meanwhile: another writer may have been first, so those must be synced again.
 */
export async function syncSearchDocuments(
	env: CoreEnv,
	db: NodePgDatabase,
	resourceIds: readonly string[],
): Promise<{ written: number; changed: string[] }> {
	const loaded = new Map((await loadSearchDocuments(db, resourceIds)).map((entry) => [entry.document.id, entry]));
	await syncCorpusVectors(
		env,
		[...loaded.values()].map(({ document }) => document),
		resourceIds.filter((id) => !loaded.has(id)),
	);
	const { rows } = resourceIds.length
		? await db.execute<{ id: string; fingerprint: string }>(sql`
				SELECT resource.id::text, ${SEARCH_FINGERPRINT_SQL} AS fingerprint
				FROM resources resource
				WHERE ${inArray(sql`resource.id`, resourceIds)} AND ${READABLE_ORIGINAL_SQL}
			`)
		: { rows: [] };
	const after = new Map(rows.map(({ id, fingerprint }) => [id, fingerprint]));
	const changed = resourceIds.filter((id) => after.get(id) !== loaded.get(id)?.fingerprint);
	return { written: loaded.size, changed };
}

/**
 * Carriers give way to the Resource they discuss when it is itself searchable and of an allowed
 * kind, so each subject appears once, at its best-ranked position.
 */
async function collapseCarriers(env: CoreEnv, hits: CorpusHit[], kinds?: readonly SearchableResourceKind[]) {
	const carrierIds = hits.filter((hit) => hit.subjectId).map((hit) => hit.id);
	if (!carrierIds.length) return hits;
	const { rows } = await withCoreDb(env, (db) =>
		db.execute<{ id: string; subject_id: string }>(sql`
		SELECT carrier.id::text, resource.id::text AS subject_id
		FROM resources carrier
		JOIN resources resource ON resource.id = carrier.subject_resource_id
		WHERE ${inArray(sql`carrier.id`, carrierIds)}
		  AND ${READABLE_ORIGINAL_SQL}
		  ${kinds ? sql`AND ${inArray(sql`resource.kind`, kinds)}` : sql``}
	`),
	);
	const subjects = new Map(rows.map((row) => [row.id, row.subject_id]));
	const collapsed = new Map<string, Omit<CorpusHit, 'subjectId'>>();
	for (const hit of hits) {
		const id = subjects.get(hit.id) ?? hit.id;
		// A carrier's passages quote the carrier, not its subject, so only the subject's own text counts.
		const own = id === hit.id ? hit.passages : [];
		const existing = collapsed.get(id);
		if (!existing) collapsed.set(id, { id, score: hit.score, passages: own });
		else if (own.length) existing.passages = [...existing.passages, ...own].slice(0, PASSAGES_PER_RESULT);
	}
	return [...collapsed.values()];
}

/** Ranked candidates with up to three matched passages each; Web authoritatively filters and hydrates them from Postgres. */
export async function searchPublicResources(
	env: CoreEnv,
	input: PublicResourceSearchInput,
): Promise<Array<{ id: string; passages: SearchPassage[] }>> {
	const { query, limit, filters } = PublicResourceSearchInputSchema.parse(input);
	const kinds = filters?.kinds && [...new Set(filters.kinds)];
	// An explicit empty selection matches nothing; missing kinds match everything.
	if (!query || kinds?.length === 0) return [];
	const kindFilter = kinds && kinds.length < ResourceKindSchema.options.length ? kinds : undefined;
	const hits = await queryCorpusVectors(env, query, { kinds: kindFilter, publishedAfter: filters?.publishedAfter });
	return (await collapseCarriers(env, hits, kindFilter)).slice(0, limit).map(({ id, passages }) => ({ id, passages }));
}

/** Matches asked of Vectorize, the Resource itself among them. */
const NEAR_TOP_K = 50;

/**
 * The corpus nearest a Resource in meaning, nearest first, each with its cosine similarity. A carrier (link post,
 * repost) counts for the Resource it discusses, and neither the Resource nor its own subject is listed.
 */
export async function nearCorpusResources(env: CoreEnv, resourceId: string): Promise<Array<{ id: string; similarity: number }>> {
	// Document vectors only, and without metadata, which Vectorize answers faster; subjects come from Postgres.
	const { matches } = await env.CORPUS_VECTORS.queryById(documentVectorId(resourceId), { topK: NEAR_TOP_K, filter: { role: 'doc' } });
	const self = matches.find((match) => match.id === documentVectorId(resourceId));
	// A Resource without a vector yet has no neighbours to offer.
	if (!self) return [];
	// Vectorize scores a stored vector against quantized ones, which reads every similarity low by about the same
	// factor, its own score included; dividing by that restores cosine similarity to within ~0.02.
	return nearestSubjects(
		env,
		matches.map((match) => ({ id: match.id, similarity: Math.min(1, match.score / self.score) })),
		[resourceId],
	);
}

/**
 * Document vector matches, best first, as Resources: a carrier (link post, repost) counts for the Resource it
 * discusses, each Resource once at its best similarity, and neither `excluded` nor their subjects are listed.
 */
async function nearestSubjects(
	env: CoreEnv,
	matches: ReadonlyArray<{ id: string; similarity: number }>,
	excluded: readonly string[],
): Promise<Array<{ id: string; similarity: number }>> {
	const ids = matches.map((match) => vectorResourceId(match.id));
	const looked = [...new Set([...ids, ...excluded])];
	if (!looked.length) return [];
	const { rows } = await withCoreDb(env, (db) =>
		db.execute<{ id: string; subject_id: string }>(sql`
		SELECT id::text, subject_resource_id::text AS subject_id FROM resources
		WHERE ${inArray(sql`id`, looked)} AND subject_resource_id IS NOT NULL
	`),
	);
	const subjects = new Map(rows.map((row) => [row.id, row.subject_id]));
	const subjectOf = (id: string) => subjects.get(id) ?? id;
	const skip = new Set(excluded.flatMap((id) => [id, subjectOf(id)]));
	const near = new Map<string, number>();
	for (const [index, match] of matches.entries()) {
		const id = subjectOf(ids[index]!);
		if (skip.has(id) || near.has(id)) continue;
		near.set(id, match.similarity);
	}
	return [...near].map(([id, similarity]) => ({ id, similarity }));
}

const InterestInputSchema = z.strictObject({
	/** What the reader has engaged with, each weighted by how much and how recently. */
	items: z
		.array(z.strictObject({ resourceId: z.uuid(), weight: z.number().positive() }))
		.min(1)
		.max(200),
	publishedAfter: z.date(),
	/** The most interests kept apart; with one, the items count as a single subject. */
	maxClusters: z.int().positive().default(4),
});

/** New publications asked for across a reader's interests, and at least how many for each. */
const INTEREST_TOP_K = 50;
const INTEREST_CLUSTER_MIN_TOP_K = 25;
/** The most Vectorize answers with ids and scores alone. */
const VECTORIZE_MAX_TOP_K = 100;
/** Cosine similarity above which an engaged item joins an existing interest cluster instead of starting a new one. */
const INTEREST_CLUSTER_MERGE = 0.65;

function normalize(vector: readonly number[]): number[] | null {
	const length = Math.hypot(...vector);
	if (length === 0) return null;
	return vector.map((value) => value / length);
}

function dot(a: readonly number[], b: readonly number[]): number {
	let sum = 0;
	for (let index = 0; index < a.length; index += 1) sum += a[index]! * (b[index] ?? 0);
	return sum;
}

/**
 * The time since `from` in slices holding at most `room` of `owned`, the times of what the reader already has,
 * with how many each holds. What they have sits nearest its own interest, and one query answers with no more than
 * `VECTORIZE_MAX_TOP_K`: past that they would be all it finds, so each slice is asked for by itself.
 */
function publishedSlices(from: number, owned: readonly number[], room: number) {
	const times = owned.filter((time) => time >= from).sort((a, b) => a - b);
	const starts = [...new Set([from, ...times.filter((_, index) => index > 0 && index % room === 0)])];
	return starts.map((start, index) => {
		const end = starts[index + 1];
		return {
			published_at: end === undefined ? { $gte: start } : { $gte: start, $lt: end },
			owned: times.filter((time) => time >= start && (end === undefined || time < end)).length,
		};
	});
}

/**
 * Publications since `publishedAfter` nearest the reader's interest clusters, nearest first with
 * their best cosine similarity; the items themselves are not listed.
 */
export async function nearInterest(env: CoreEnv, input: z.input<typeof InterestInputSchema>) {
	const { items, publishedAfter, maxClusters } = InterestInputSchema.parse(input);
	const vectors = await readDocumentVectors(
		env,
		items.map((item) => item.resourceId),
	);
	// Items arrive heaviest-first, so greedy cosine clustering separates distinct interests without averaging them out.
	const clusters: Array<{ sum: number[]; centroid: number[]; publishedAt: number[] }> = [];
	for (const { resourceId, weight } of items) {
		const vector = vectors.get(resourceId);
		const unit = vector && normalize(vector.values);
		if (!unit) continue;
		const publishedAt = vector.publishedAt === null ? [] : [vector.publishedAt];
		let best: { cluster: (typeof clusters)[number]; similarity: number } | null = null;
		for (const cluster of clusters) {
			const similarity = dot(unit, cluster.centroid);
			if (!best || similarity > best.similarity) best = { cluster, similarity };
		}
		if (best && (best.similarity >= INTEREST_CLUSTER_MERGE || clusters.length >= maxClusters)) {
			for (let index = 0; index < unit.length; index += 1) {
				best.cluster.sum[index] = (best.cluster.sum[index] ?? 0) + weight * unit[index]!;
			}
			best.cluster.centroid = normalize(best.cluster.sum) ?? best.cluster.centroid;
			best.cluster.publishedAt.push(...publishedAt);
		} else {
			clusters.push({ sum: unit.map((value) => weight * value), centroid: unit, publishedAt });
		}
	}
	if (!clusters.length) return [];
	const from = Math.floor(publishedAfter.getTime() / 1000);
	const wanted = Math.max(INTEREST_CLUSTER_MIN_TOP_K, Math.ceil(INTEREST_TOP_K / clusters.length));
	// Scored as raw queries, each match's score is its cosine similarity; document vectors only.
	// What the reader already has is dropped after, so it is asked for on top.
	const pages = await Promise.all(
		clusters.flatMap(({ centroid, publishedAt }) =>
			publishedSlices(from, publishedAt, VECTORIZE_MAX_TOP_K - wanted).map(({ published_at, owned }) =>
				env.CORPUS_VECTORS.query(centroid, {
					topK: Math.min(wanted + owned, VECTORIZE_MAX_TOP_K),
					filter: { role: 'doc', published_at },
				}),
			),
		),
	);
	const bestByVector = new Map<string, number>();
	for (const { matches } of pages) {
		for (const match of matches) {
			const prev = bestByVector.get(match.id);
			if (prev === undefined || match.score > prev) bestByVector.set(match.id, match.score);
		}
	}
	const merged = [...bestByVector].map(([id, similarity]) => ({ id, similarity })).sort((a, b) => b.similarity - a.similarity);
	const near = await nearestSubjects(
		env,
		merged,
		items.map((item) => item.resourceId),
	);
	return near.slice(0, wanted * clusters.length);
}
