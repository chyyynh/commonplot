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

async function loadSearchDocuments(db: NodePgDatabase, resourceIds: readonly string[]): Promise<SearchDocument[]> {
	if (!resourceIds.length) return [];
	const result = await db.execute<SearchDocument & { tree: Root | null }>(sql`
		SELECT resource.id::text,
		       resource.kind,
		       resource.original_lang,
		       resource.published_date AS published_at,
		       COALESCE(resource.source_name, 'File') AS source,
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
		       (SELECT body.tree FROM resource_content body WHERE body.resource_id = resource.id) AS tree
		FROM resources resource
		WHERE ${inArray(sql`resource.id`, resourceIds)}
		  AND ${READABLE_ORIGINAL_SQL}
	`);
	// Only the original's entry carries the text, as Markdown.
	return result.rows.map(({ tree, ...document }) => ({
		...document,
		translations: document.translations.map((translation) =>
			translation.lang === document.original_lang && tree
				? { ...translation, content: stringifyMarkdown(tree).slice(0, ORIGINAL_CONTENT_MAX_CHARS) }
				: translation,
		),
	}));
}

/** Writes these Resources' vectors as Postgres has them now, deleting those of any no longer searchable. */
export async function syncSearchDocuments(env: CoreEnv, db: NodePgDatabase, resourceIds: readonly string[]) {
	const documents = await loadSearchDocuments(db, resourceIds);
	const searchable = new Set(documents.map(({ id }) => id));
	await syncCorpusVectors(
		env,
		documents,
		resourceIds.filter((id) => !searchable.has(id)),
	);
}

/** What each of these Resources discusses, by its id: a subject that is readable and of an allowed kind. */
async function subjectsOf(env: CoreEnv, ids: readonly string[], kinds?: readonly ResourceKind[]): Promise<Map<string, string>> {
	if (!ids.length) return new Map();
	const { rows } = await withCoreDb(env, (db) =>
		db.execute<{ id: string; subject_id: string }>(sql`
		SELECT carrier.id::text, resource.id::text AS subject_id
		FROM resources carrier
		JOIN resources resource ON resource.id = carrier.subject_resource_id
		WHERE ${inArray(sql`carrier.id`, ids)}
		  AND ${READABLE_ORIGINAL_SQL}
		  ${kinds ? sql`AND ${inArray(sql`resource.kind`, kinds)}` : sql``}
	`),
	);
	return new Map(rows.map((row) => [row.id, row.subject_id]));
}

/** Carriers give way to the Resource they discuss, so each subject appears once, at its best-ranked position. */
async function collapseCarriers(env: CoreEnv, hits: readonly CorpusHit[], kinds?: readonly ResourceKind[]): Promise<CorpusHit[]> {
	const subjects = await subjectsOf(
		env,
		hits.map((hit) => hit.id),
		kinds,
	);
	const collapsed = new Map<string, CorpusHit>();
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
	const subjects = await subjectsOf(env, [...new Set([...ids, ...excluded])]);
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
	publishedBefore: z.date().default(() => new Date()),
	/** The most interests kept apart; with one, the items count as a single subject. */
	maxClusters: z.int().positive().default(4),
	/** About how many to list across the interests. */
	limit: z.int().positive().default(50),
	/** The equal parts of that time each asked for by itself, since one query answers with no more than `VECTORIZE_MAX_TOP_K`. */
	slices: z.int().positive().default(1),
});

/** At least how many to list for each interest. */
const INTEREST_CLUSTER_MIN = 25;
/** The most Vectorize answers with ids and scores alone. */
const VECTORIZE_MAX_TOP_K = 100;
/** The shortest time still asked for in halves, in seconds. */
const INTEREST_SPAN_MIN = 86_400;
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
 * The document vectors published from `from` until `to`, in seconds, nearest `centroid`, without the `owned`. What the
 * reader has sits nearest their own interest: where it takes most of a full answer, each half of the time is asked again.
 */
async function nearestVectors(
	env: CoreEnv,
	centroid: number[],
	owned: ReadonlySet<string>,
	from: number,
	to: number,
): Promise<Array<{ id: string; score: number }>> {
	// Scored as a raw query, each match's score is its cosine similarity.
	const { matches } = await env.CORPUS_VECTORS.query(centroid, {
		topK: VECTORIZE_MAX_TOP_K,
		filter: { role: 'doc', published_at: { $gte: from, $lt: to } },
	});
	const fresh = matches.filter((match) => !owned.has(match.id));
	if (matches.length < VECTORIZE_MAX_TOP_K || fresh.length >= matches.length / 2 || to - from <= INTEREST_SPAN_MIN) return fresh;
	const middle = Math.floor((from + to) / 2);
	const halves = await Promise.all([nearestVectors(env, centroid, owned, from, middle), nearestVectors(env, centroid, owned, middle, to)]);
	return halves.flat();
}

/**
 * Publications from `publishedAfter` until `publishedBefore` nearest the reader's interest clusters, nearest first with
 * their best cosine similarity; the items themselves are not listed.
 */
export async function nearInterest(env: CoreEnv, input: z.input<typeof InterestInputSchema>) {
	const { items, publishedAfter, publishedBefore, maxClusters, limit, slices } = InterestInputSchema.parse(input);
	const vectors = await readDocumentVectors(
		env,
		items.map((item) => item.resourceId),
	);
	// Items arrive heaviest-first, so greedy cosine clustering separates distinct interests without averaging them out.
	const clusters: Array<{ sum: number[]; centroid: number[] }> = [];
	for (const { resourceId, weight } of items) {
		const vector = vectors.get(resourceId);
		const unit = vector && normalize(vector);
		if (!unit) continue;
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
		} else {
			clusters.push({ sum: unit.map((value) => weight * value), centroid: unit });
		}
	}
	if (!clusters.length) return [];
	const from = Math.floor(publishedAfter.getTime() / 1000);
	const span = (publishedBefore.getTime() / 1000 - from) / slices;
	const edges = Array.from({ length: slices + 1 }, (_, index) => Math.floor(from + index * span));
	const wanted = Math.max(INTEREST_CLUSTER_MIN, Math.ceil(limit / clusters.length));
	const owned = new Set(items.map((item) => documentVectorId(item.resourceId)));
	const bestByVector = new Map<string, number>();
	await Promise.all(
		clusters.map(async ({ centroid }) => {
			const parts = await Promise.all(edges.slice(1).map((to, index) => nearestVectors(env, centroid, owned, edges[index]!, to)));
			const matches = parts.flat();
			for (const { id, score } of matches.sort((a, b) => b.score - a.score).slice(0, wanted)) {
				bestByVector.set(id, Math.max(score, bestByVector.get(id) ?? score));
			}
		}),
	);
	const merged = [...bestByVector].map(([id, similarity]) => ({ id, similarity })).sort((a, b) => b.similarity - a.similarity);
	const near = await nearestSubjects(
		env,
		merged,
		items.map((item) => item.resourceId),
	);
	return near.slice(0, wanted * clusters.length);
}
