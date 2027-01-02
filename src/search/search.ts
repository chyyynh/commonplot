import { z } from 'zod';
import { RESOURCE_KIND_NAMES, type ResourceKind } from '../contracts/resource-kinds';
import { withCoreDb } from '../store/db';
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

/** The Resources to find others like, each weighted by how much it counts. */
const LIKE = z
	.array(z.strictObject({ id: z.uuid(), weight: z.number().positive() }))
	.min(1)
	.max(200);

const LikeSearchSchema = z.strictObject({
	like: LIKE,
	limit: z.int().positive(),
	/** Read by nothing: the Web release before this one still sends it. Delete a release later. */
	maxClusters: z.int().positive().optional(),
	...FILTERS,
});

const AmongSearchSchema = z.strictObject({
	like: LIKE,
	/** The only Resources scored, every one that has a vector. */
	among: z.array(z.uuid()).min(1).max(1_000),
});

const SearchInputSchema = z.union([TextSearchSchema, AmongSearchSchema, LikeSearchSchema]);
export type SearchInput = z.input<typeof SearchInputSchema>;

/** A matched passage of a Resource's indexed text, trimmed for a model to judge relevance. */
type SearchPassage = { text: string; score: number };
type SearchHit = { id: string; score: number; passages: SearchPassage[] };

/**
 * The public corpus nearest some words or some Resources, best first. For `like`, `score` is the cosine similarity and
 * there are no passages, and what is in `like` is not listed; for `text` it only orders the results, and one found by
 * its words alone has no passages. With `among`, it lists those alone, by how they compare with one another (`scoreAmong`).
 * Web filters and hydrates the ids from Postgres.
 */
export async function search(env: CoreEnv, input: SearchInput): Promise<SearchHit[]> {
	const parsed = SearchInputSchema.parse(input);
	if ('text' in parsed) return parsed.text ? (await searchText(env, parsed)).slice(0, parsed.limit) : [];
	return 'among' in parsed ? scoreAmong(env, parsed) : nearestLike(env, parsed);
}

/** What the vectors find by meaning and what PostgreSQL finds by words, as one list. */
async function searchText(env: CoreEnv, input: z.output<typeof TextSearchSchema>): Promise<SearchHit[]> {
	const [near, matching] = await Promise.all([nearestText(env, input), withCoreDb(env, (db) => matchResourceWords(db, input.text, input))]);
	const worded = matching.map((id) => ({ id, score: 0, passages: [] }));
	return fuseRanks([near, worded]);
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

/** The most Vectorize answers with ids and scores alone. */
const LIKE_TOP_K = 100;
/** The shortest time still asked for in halves, in seconds. */
const SPAN_MIN = 86_400;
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

/** The stored document vectors of these Resources, by id; one without a vector is absent. */
async function documentVectors(env: CoreEnv, ids: readonly string[]): Promise<Map<string, number[]>> {
	const stored = await storedDocumentVectors(env, [...new Set(ids)]);
	return new Map(stored.map(({ id, values }) => [vectorResourceId(id), [...values]]));
}

/** The weighted mean direction of `like`, each read through `unit`; null when none has a vector. */
function likeCentroid(
	like: z.output<typeof LIKE>,
	vectors: ReadonlyMap<string, number[]>,
	unit: (vector: readonly number[]) => number[] | null,
): number[] | null {
	const sum: number[] = [];
	for (const { id, weight } of like) {
		const vector = vectors.get(id);
		const values = vector && unit(vector);
		if (values) for (const [index, value] of values.entries()) sum[index] = (sum[index] ?? 0) + weight * value;
	}
	return normalize(sum);
}

/**
 * Each of `among` by how much it leans towards `like`, most first. Every document's vector shares one large direction, which
 * makes any two look alike; without the mean of `among`, what is left is what tells them apart. The score orders them and
 * is no cosine similarity between documents.
 */
async function scoreAmong(env: CoreEnv, { like, among }: z.output<typeof AmongSearchSchema>): Promise<SearchHit[]> {
	const vectors = await documentVectors(env, [...like.map(({ id }) => id), ...among]);
	const scored = [...new Set(among)].flatMap((id) => {
		const vector = vectors.get(id);
		return vector ? [{ id, vector }] : [];
	});
	const mean: number[] = [];
	for (const { vector } of scored) for (const [index, value] of vector.entries()) mean[index] = (mean[index] ?? 0) + value / scored.length;
	const unit = (vector: readonly number[]) => normalize(vector.map((value, index) => value - (mean[index] ?? 0)));
	const centroid = likeCentroid(like, vectors, unit);
	if (!centroid) return [];
	return scored
		.map(({ id, vector }) => ({ id, score: dot(unit(vector) ?? [], centroid), passages: [] }))
		.sort((left, right) => right.score - left.score);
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

/** The Resources whose document vectors are nearest the mean of `like`. */
async function nearestLike(env: CoreEnv, input: z.output<typeof LikeSearchSchema>): Promise<SearchHit[]> {
	const { like, kind, limit, publishedAfter, publishedBefore } = input;
	const vectors = await documentVectors(
		env,
		like.map(({ id }) => id),
	);
	const centroid = likeCentroid(like, vectors, normalize);
	if (!centroid) return [];
	const to = publishedBefore && unixSeconds(publishedBefore);
	let spans: Partial<Span>[] = [{ to }];
	if (publishedAfter) {
		// One query answers with no more than `LIKE_TOP_K`, so a longer list asks equal parts of the time each by itself.
		const parts = Math.ceil(limit / LIKE_TOP_K);
		const from = unixSeconds(publishedAfter);
		const step = ((publishedBefore ?? new Date()).getTime() / 1000 - from) / parts;
		spans = Array.from({ length: parts }, (_, part) => ({
			from: Math.floor(from + part * step),
			to: Math.floor(from + (part + 1) * step),
		}));
	}
	const owned = new Set(like.map(({ id }) => documentVectorId(id)));
	const matches = await Promise.all(spans.map((span) => nearestDocuments(env, centroid, owned, kind, span)));
	return matches
		.flat()
		.sort((left, right) => right.score - left.score)
		.slice(0, limit)
		.map(({ id, score }) => ({ id: vectorResourceId(id), score: Math.min(1, score / QUANTIZED_SCALE), passages: [] }));
}
