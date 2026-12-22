import { inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { RESOURCE_KIND_NAMES, type ResourceKind } from '../contracts/resource-kinds';
import { READABLE_ORIGINAL_SQL, withCoreDb } from '../store/db';
import { clip, documentVectorId, embedTexts, oneLine, storedDocumentVectors, vectorResourceId } from './corpus-vectors';
import { matchResourceWords } from './words';

const FILTERS = {
	kind: z.enum(RESOURCE_KIND_NAMES as [ResourceKind, ...ResourceKind[]]).optional(),
	/** Published from this time; without it, whenever, those of no known date among them. */
	publishedAfter: z.date().optional(),
	/** Published before this time. */
	publishedBefore: z.date().optional(),
};

const TextSearchSchema = z.strictObject({
	text: z.string().trim(),
	limit: z.int().min(1).max(50),
	...FILTERS,
});

const LikeSearchSchema = z.strictObject({
	/** The Resources to find others like, heaviest first, each weighted by how much it counts. */
	like: z
		.array(z.strictObject({ id: z.uuid(), weight: z.number().positive() }))
		.min(1)
		.max(200),
	/** About how many to list, shared among the subjects. */
	limit: z.int().positive(),
	/** The most subjects `like` is kept apart in; with one, it counts as a single subject. */
	maxClusters: z.int().positive().default(4),
	...FILTERS,
});

const SearchInputSchema = z.union([TextSearchSchema, LikeSearchSchema]);
export type SearchInput = z.input<typeof SearchInputSchema>;

/** A matched passage of a Resource's indexed text, trimmed for a model to judge relevance. */
type SearchPassage = { text: string; score: number };
type SearchHit = { id: string; score: number; passages: SearchPassage[] };

/**
 * The public corpus nearest some words or some Resources, best first. For `like`, `score` is the cosine similarity and
 * there are no passages; for `text` it only orders the results, and one found by its words alone has none. A carrier (link post, repost) counts for the Resource
 * it discusses, and neither `like` nor what it discusses is listed. Web filters and hydrates the ids from Postgres.
 */
export async function search(env: CoreEnv, input: SearchInput): Promise<SearchHit[]> {
	const parsed = SearchInputSchema.parse(input);
	if ('text' in parsed) return parsed.text ? (await searchText(env, parsed)).slice(0, parsed.limit) : [];
	const like = parsed.like.map(({ id }) => id);
	const hits = await nearestLike(env, parsed);
	const subjectOf = await carrierSubjects(env, [...hits.map(({ id }) => id), ...like], parsed.kind);
	return collapseCarriers(hits, subjectOf, new Set(like.flatMap((id) => [id, subjectOf(id)])));
}

/** What the vectors find by meaning and what PostgreSQL finds by words, as one list. */
async function searchText(env: CoreEnv, input: z.output<typeof TextSearchSchema>): Promise<SearchHit[]> {
	const [near, matching] = await Promise.all([nearestText(env, input), withCoreDb(env, (db) => matchResourceWords(db, input.text, input))]);
	const worded = matching.map((id) => ({ id, score: 0, passages: [] }));
	const subjectOf = await carrierSubjects(
		env,
		[...near, ...worded].map(({ id }) => id),
		input.kind,
	);
	return fuseRanks([collapseCarriers(near, subjectOf), collapseCarriers(worded, subjectOf)]);
}

/** Reciprocal rank fusion's usual constant: how little the very first places count above the next ones. */
const RANK_OFFSET = 60;

/** The lists as one by reciprocal rank fusion, which reads only places, since their scores have no common scale. */
function fuseRanks(lists: readonly SearchHit[][]): SearchHit[] {
	const fused = new Map<string, SearchHit>();
	for (const list of lists) {
		for (const [place, { id, passages }] of list.entries()) {
			const hit = fused.get(id) ?? { id, score: 0, passages };
			hit.score += 1 / (RANK_OFFSET + place + 1);
			fused.set(id, hit);
		}
	}
	return [...fused.values()].sort((left, right) => right.score - left.score);
}

const unixSeconds = (date: Date) => Math.floor(date.getTime() / 1000);

function vectorFilter({ kind, from, to }: { kind?: ResourceKind; from?: number; to?: number }): VectorizeVectorMetadataFilter {
	return {
		...(kind ? { kind } : {}),
		...(from === undefined && to === undefined
			? {}
			: { published_at: { ...(from === undefined ? {} : { $gte: from }), ...(to === undefined ? {} : { $lt: to }) } }),
	};
}

/** Finds the Resource each of `ids` stands for: what a carrier discusses, if readable and of the kind asked for, or itself. */
async function carrierSubjects(env: CoreEnv, ids: readonly string[], kind: ResourceKind | undefined): Promise<(id: string) => string> {
	if (!ids.length) return (id) => id;
	const { rows } = await withCoreDb(env, (db) =>
		db.execute<{ id: string; subject_id: string }>(sql`
			SELECT carrier.id::text, resource.id::text AS subject_id
			FROM resources carrier
			JOIN resources resource ON resource.id = carrier.subject_resource_id
			WHERE ${inArray(sql`carrier.id`, [...new Set(ids)])}
			  AND ${READABLE_ORIGINAL_SQL}
			  ${kind ? sql`AND resource.kind = ${kind}` : sql``}
		`),
	);
	const subjects = new Map(rows.map((row) => [row.id, row.subject_id]));
	return (id) => subjects.get(id) ?? id;
}

/** Each Resource once, at its best-ranked position, with a carrier giving way to what it discusses; without the `skipped`. */
function collapseCarriers(
	hits: readonly SearchHit[],
	subjectOf: (id: string) => string,
	skipped: ReadonlySet<string> = new Set(),
): SearchHit[] {
	const collapsed = new Map<string, SearchHit>();
	for (const hit of hits) {
		const id = subjectOf(hit.id);
		if (skipped.has(id)) continue;
		// A carrier's passages quote the carrier, not its subject, so only the subject's own text counts.
		const own = id === hit.id ? hit.passages : [];
		const existing = collapsed.get(id);
		if (!existing) collapsed.set(id, { id, score: hit.score, passages: own });
		else existing.passages = [...existing.passages, ...own].slice(0, PASSAGES_PER_RESULT);
	}
	return [...collapsed.values()];
}

/** Vectorize returns at most 50 matches with metadata; one long Resource can fill several. */
const TEXT_TOP_K = 50;
const PASSAGES_PER_RESULT = 3;
const PASSAGE_MAX_CHARS = 500;

/** A one-line post matches a name it repeats as well as an article about it does; the article ranks first. */
function lengthWeight(chars: number): number {
	if (chars < 200) return 0.85;
	if (chars < 600) return 0.93;
	return 1;
}

/** One hit per Resource at its best vector's weighted score, with its best-matching passages. */
async function nearestText(env: CoreEnv, input: z.output<typeof TextSearchSchema>): Promise<SearchHit[]> {
	const [vector] = await embedTexts(env, [input.text], 'corpus-search');
	const { matches } = await env.CORPUS_VECTORS.query(vector!, {
		topK: TEXT_TOP_K,
		returnMetadata: 'all',
		filter: vectorFilter({
			kind: input.kind,
			from: input.publishedAfter && unixSeconds(input.publishedAfter),
			to: input.publishedBefore && unixSeconds(input.publishedBefore),
		}),
	});
	const hits = new Map<string, SearchHit>();
	for (const match of matches) {
		const id = vectorResourceId(match.id);
		const metadata = match.metadata ?? {};
		const score = match.score * lengthWeight(Number(metadata.chars ?? 0));
		const hit = hits.get(id) ?? { id, score, passages: [] };
		hit.score = Math.max(hit.score, score);
		hits.set(id, hit);
		// Matches come best first, so the first passages kept are the best.
		const text = typeof metadata.text === 'string' ? oneLine(metadata.text) : '';
		if (text && hit.passages.length < PASSAGES_PER_RESULT) hit.passages.push({ text: clip(text, PASSAGE_MAX_CHARS), score: match.score });
	}
	return [...hits.values()].sort((left, right) => right.score - left.score);
}

/** At least how many to list for each interest. */
const CLUSTER_MIN = 25;
/** The most Vectorize answers with ids and scores alone. */
const LIKE_TOP_K = 100;
/** The shortest time still asked for in halves, in seconds. */
const SPAN_MIN = 86_400;
/** Cosine similarity above which a Resource joins an existing cluster instead of starting a new one. */
const CLUSTER_MERGE = 0.65;
/**
 * Vectorize scores against quantized vectors, which reads every document's similarity to another low by about this
 * factor. Divided by it, a score is within 0.01 of the cosine similarity (median, 24 Resources, 2026-12-22).
 */
const QUANTIZED_SCALE = 0.872;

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

/** The centres of the distinct subjects in `like`, at most `maxClusters`; a Resource without a vector counts for none. */
async function likeCentroids(env: CoreEnv, { like, maxClusters }: z.output<typeof LikeSearchSchema>): Promise<number[][]> {
	const stored = await storedDocumentVectors(
		env,
		like.map(({ id }) => id),
	);
	const vectors = new Map(stored.map(({ id, values }) => [vectorResourceId(id), [...values]]));
	// They arrive heaviest first, so greedy cosine clustering separates distinct interests without averaging them out.
	const clusters: Array<{ sum: number[]; centroid: number[] }> = [];
	for (const { id, weight } of like) {
		const vector = vectors.get(id);
		const unit = vector && normalize(vector);
		if (!unit) continue;
		let best: { cluster: (typeof clusters)[number]; similarity: number } | null = null;
		for (const cluster of clusters) {
			const similarity = dot(unit, cluster.centroid);
			if (!best || similarity > best.similarity) best = { cluster, similarity };
		}
		if (best && (best.similarity >= CLUSTER_MERGE || clusters.length >= maxClusters)) {
			for (let index = 0; index < unit.length; index += 1) {
				best.cluster.sum[index] = (best.cluster.sum[index] ?? 0) + weight * unit[index]!;
			}
			best.cluster.centroid = normalize(best.cluster.sum) ?? best.cluster.centroid;
		} else {
			clusters.push({ sum: unit.map((value) => weight * value), centroid: unit });
		}
	}
	return clusters.map(({ centroid }) => centroid);
}

/** A stretch of publication time in Unix seconds, from `from` until `to`. */
type Span = { from: number; to: number };

/**
 * The document vectors nearest `centroid`, without the `owned`. What the reader has sits nearest their own interest:
 * where it takes most of a full answer, each half of the time is asked again.
 */
async function nearestDocuments(
	env: CoreEnv,
	centroid: number[],
	owned: ReadonlySet<string>,
	kind: ResourceKind | undefined,
	span: Partial<Span>,
): Promise<Array<{ id: string; score: number }>> {
	const { matches } = await env.CORPUS_VECTORS.query(centroid, {
		topK: LIKE_TOP_K,
		filter: { role: 'doc', ...vectorFilter({ kind, ...span }) },
	});
	const fresh = matches.filter((match) => !owned.has(match.id));
	const { from, to } = span;
	if (from === undefined || to === undefined || to - from <= SPAN_MIN) return fresh;
	if (matches.length < LIKE_TOP_K || fresh.length >= matches.length / 2) return fresh;
	const middle = Math.floor((from + to) / 2);
	const halves = await Promise.all([
		nearestDocuments(env, centroid, owned, kind, { from, to: middle }),
		nearestDocuments(env, centroid, owned, kind, { from: middle, to }),
	]);
	return halves.flat();
}

/** The Resources whose document vectors are nearest the subjects in `like`, each at its best similarity. */
async function nearestLike(env: CoreEnv, input: z.output<typeof LikeSearchSchema>): Promise<SearchHit[]> {
	const { like, kind, limit, publishedAfter, publishedBefore } = input;
	const centroids = await likeCentroids(env, input);
	if (!centroids.length) return [];
	const wanted = Math.max(CLUSTER_MIN, Math.ceil(limit / centroids.length));
	const to = publishedBefore && unixSeconds(publishedBefore);
	let spans: Partial<Span>[] = [{ to }];
	if (publishedAfter) {
		// One query answers with no more than `LIKE_TOP_K`, so a longer list asks equal parts of the time each by itself.
		const parts = Math.ceil(wanted / LIKE_TOP_K);
		const from = unixSeconds(publishedAfter);
		const step = ((publishedBefore ?? new Date()).getTime() / 1000 - from) / parts;
		spans = Array.from({ length: parts }, (_, part) => ({
			from: Math.floor(from + part * step),
			to: Math.floor(from + (part + 1) * step),
		}));
	}
	const owned = new Set(like.map(({ id }) => documentVectorId(id)));
	const best = new Map<string, number>();
	await Promise.all(
		centroids.map(async (centroid) => {
			const matches = await Promise.all(spans.map((span) => nearestDocuments(env, centroid, owned, kind, span)));
			const nearest = matches
				.flat()
				.sort((a, b) => b.score - a.score)
				.slice(0, wanted);
			for (const { id, score } of nearest) best.set(id, Math.max(score, best.get(id) ?? score));
		}),
	);
	return [...best]
		.map(([id, score]) => ({ id: vectorResourceId(id), score: Math.min(1, score / QUANTIZED_SCALE), passages: [] }))
		.sort((a, b) => b.score - a.score);
}
