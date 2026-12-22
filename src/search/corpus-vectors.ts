import { inArray, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Root } from 'mdast';
import { visit } from 'unist-util-visit';
import { z } from 'zod';
import { CONTENT_TRANSLATION_LANGS } from '../contracts/languages';
import { stringifyMarkdown } from '../contracts/markdown';
import { RESOURCE_KINDS, type ResourceKind } from '../contracts/resource-kinds';
import { coreGatewayOptions } from '../lib/ai-model';
import { errorMessage } from '../lib/response';
import { READABLE_ORIGINAL_SQL, withCoreDb } from '../store/db';
import { deleteResourceWords, type ResourceWords, writeResourceWords } from './words';

type SearchDocument = {
	id: string;
	kind: ResourceKind;
	original_lang: string;
	published_at: string | null;
	source: string | null;
	translations: Array<{ lang: string; title: string | null; summary: string | null; content: string | null }>;
	/** All of the original's text, unlike the opening `content` the vectors read. */
	body: string;
};

export const vectorResourceId = (vectorId: string) => vectorId.slice(0, vectorId.indexOf(':'));

// Postgres is canonical; CORPUS_VECTORS is its derived index, kept with the words in `words.ts`. Every searchable
// Resource has one document vector `<id>:d` (title, source, summaries) and its original text as chunks `<id>:<n>`.
const EMBEDDING_MODEL = '@cf/baai/bge-m3';
const EMBEDDING_BATCH = 50;
/** bge-m3 reads 512 tokens; a document vector's text and a chunk's stored passage stay inside that. */
const VECTOR_TEXT_MAX_CHARS = 1_500;
/** Past MAX_CHUNKS of English prose; CJK text fills them sooner. */
const ORIGINAL_CONTENT_MAX_CHARS = 30_000;
const CHUNK_TOKENS = 400;
const CHUNK_OVERLAP_TOKENS = 40;
/** About 30,000 characters of English prose; longer or CJK text keeps only its opening chunks. */
const MAX_CHUNKS = 32;
const HARD_SPLIT_CHARS = 300;

const CJK = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}]/gu;

/** bge-m3 reads one token per CJK character and about 1.3 per other word. */
function estimateTokens(text: string): number {
	const cjk = text.match(CJK)?.length ?? 0;
	const words = text.replace(CJK, ' ').match(/\S+/g)?.length ?? 0;
	return cjk + Math.ceil(words * 1.3);
}

/** Paragraphs, split into sentences and then fixed slices only when one alone exceeds a chunk. */
function chunkUnits(text: string): string[] {
	const units: string[] = [];
	for (const paragraph of text.split(/\n{2,}/)) {
		const trimmed = paragraph.trim();
		if (!trimmed) continue;
		if (estimateTokens(trimmed) <= CHUNK_TOKENS) {
			units.push(trimmed);
			continue;
		}
		for (const sentence of trimmed.split(/(?<=[.!?。！？；])\s*/)) {
			if (!sentence) continue;
			if (estimateTokens(sentence) <= CHUNK_TOKENS) units.push(sentence);
			else
				for (let start = 0; start < sentence.length; start += HARD_SPLIT_CHARS) units.push(sentence.slice(start, start + HARD_SPLIT_CHARS));
		}
	}
	return units;
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** A slice can end inside a surrogate pair, and Workers AI rejects text with a lone surrogate. */
export function clip(text: string, maxChars = VECTOR_TEXT_MAX_CHARS): string {
	return text.slice(0, maxChars).replace(LONE_SURROGATE, '\uFFFD');
}

/** Chunks of about CHUNK_TOKENS, each repeating the previous chunk's last units up to CHUNK_OVERLAP_TOKENS. */
function chunkText(text: string): string[] {
	const chunks: string[] = [];
	let current: string[] = [];
	let size = 0;
	for (const unit of chunkUnits(text)) {
		const tokens = estimateTokens(unit);
		if (size + tokens > CHUNK_TOKENS && current.length) {
			chunks.push(current.join('\n\n'));
			const carry: string[] = [];
			let carried = 0;
			for (let index = current.length - 1; index >= 0 && carried < CHUNK_OVERLAP_TOKENS; index--) {
				carry.unshift(current[index]!);
				carried += estimateTokens(current[index]!);
			}
			current = carried > CHUNK_TOKENS / 2 ? [] : carry;
			size = carried > CHUNK_TOKENS / 2 ? 0 : carried;
		}
		current.push(unit);
		size += tokens;
	}
	if (current.length) chunks.push(current.join('\n\n'));
	return chunks.slice(0, MAX_CHUNKS);
}

/** A Resource's document vector; its chunks are `<id>:<n>`. */
export function documentVectorId(resourceId: string): string {
	return `${resourceId}:d`;
}

type CorpusVector = { id: string; text: string; metadata: Record<string, VectorizeVectorMetadataValue> };

export function oneLine(text: string | null | undefined): string {
	return text?.replace(/\s+/g, ' ').trim() ?? '';
}

/**
 * The document vector reads the title, source and every language's summary; an untitled kind's reads its text
 * instead of a title, which also covers it whole when short. Chunks open with the title as `head`.
 */
function documentText(document: SearchDocument) {
	const original = document.translations.find((translation) => translation.lang === document.original_lang);
	if (!original) throw new Error(`Search document ${document.id} is missing the ${document.original_lang} translation`);
	const titled = RESOURCE_KINDS[document.kind].titled;
	const content = original.content?.trim() ?? '';
	const title = oneLine(original.title);
	const head = titled ? `# ${title}` : oneLine(document.source);
	const summaries = document.translations.map((translation) =>
		[translation.title && oneLine(translation.title) !== title ? oneLine(translation.title) : '', oneLine(translation.summary)]
			.filter(Boolean)
			.join('\n'),
	);
	const text = clip(
		[head, titled ? oneLine(document.source) : oneLine(content), ...summaries, ...(titled ? [oneLine(content)] : [])]
			.filter(Boolean)
			.join('\n\n'),
	);
	if (!text) throw new Error(`Search document ${document.id} has no text`);
	return { text, head, titled, content };
}

/** A Resource's document vector and chunks, which open with the title so each knows its Resource. */
function corpusVectors(document: SearchDocument): CorpusVector[] {
	const { text, head, titled, content } = documentText(document);
	const metadata = {
		kind: document.kind,
		// Unix seconds: Vectorize filters ranges on numbers only.
		...(document.published_at === null ? {} : { published_at: Math.floor(new Date(document.published_at).getTime() / 1000) }),
		// Search ranks one-line posts below articles that match as well.
		chars: content.length,
	};
	// A short untitled text is already whole in its document vector.
	const chunks = !titled && content.length <= VECTOR_TEXT_MAX_CHARS ? [] : chunkText(content);
	return [
		// The document vector counts its chunks, so a later sync clears the ones a shorter text no longer has.
		{
			id: documentVectorId(document.id),
			text,
			metadata: { ...metadata, role: 'doc', chunks: chunks.length, text },
		},
		...chunks.map((chunk, index) => ({
			id: `${document.id}:${index}`,
			text: clip(`${head}\n\n${chunk}`),
			metadata: { ...metadata, role: 'chunk', text: clip(chunk) },
		})),
	];
}

/** The most vectors one upsert, ids one delete, and vectors one read takes. */
const UPSERT_BATCH = 500;
const DELETE_BATCH = 100;
const READ_BATCH = 20;

async function inBatches<T>(items: readonly T[], size: number, call: (batch: T[]) => Promise<unknown>): Promise<void> {
	for (let start = 0; start < items.length; start += size) await call(items.slice(start, start + size));
}

/** These Resources' stored document vectors, every batch read at once; a Resource without one is absent. */
export async function storedDocumentVectors(env: CoreEnv, resourceIds: readonly string[]): Promise<VectorizeVector[]> {
	const reads: Promise<VectorizeVector[]>[] = [];
	for (let start = 0; start < resourceIds.length; start += READ_BATCH)
		reads.push(env.CORPUS_VECTORS.getByIds(resourceIds.slice(start, start + READ_BATCH).map(documentVectorId)));
	return (await Promise.all(reads)).flat();
}

/** How many chunks each Resource's stored vectors have, by Resource id; a Resource without vectors is absent. */
async function storedChunkCounts(env: CoreEnv, resourceIds: readonly string[]): Promise<Map<string, number>> {
	const vectors = await storedDocumentVectors(env, resourceIds);
	return new Map(vectors.map((vector) => [vectorResourceId(vector.id), Number(vector.metadata?.chunks ?? 0)]));
}

export async function embedTexts(env: CoreEnv, texts: readonly string[], feature: string): Promise<number[][]> {
	const vectors: number[][] = [];
	for (let start = 0; start < texts.length; start += EMBEDDING_BATCH) {
		const batch = texts.slice(start, start + EMBEDDING_BATCH);
		const output = await env.AI.run(EMBEDDING_MODEL, { text: [...batch] }, coreGatewayOptions(env, { feature }));
		const data = 'data' in output ? output.data : undefined;
		if (!data || data.length !== batch.length)
			throw new Error(`${EMBEDDING_MODEL} returned ${data?.length ?? 0} of ${batch.length} vectors`);
		vectors.push(...data);
	}
	return vectors;
}

/** Upserts the current documents' vectors, drops chunks they no longer have, and deletes the rest. */
async function syncCorpusVectors(env: CoreEnv, documents: readonly SearchDocument[], deletedIds: readonly string[]): Promise<void> {
	const stored = await storedChunkCounts(env, [...documents.map((document) => document.id), ...deletedIds]);
	const perDocument = documents.map(corpusVectors);
	const vectors = perDocument.flat();
	if (vectors.length) {
		const values = await embedTexts(
			env,
			vectors.map((vector) => vector.text),
			'corpus-vectors',
		);
		await inBatches(
			vectors.map((vector, index) => ({ id: vector.id, values: values[index]!, metadata: vector.metadata })),
			UPSERT_BATCH,
			(batch) => env.CORPUS_VECTORS.upsert(batch),
		);
	}
	const chunkIds = (id: string, from: number, to: number) => Array.from({ length: Math.max(0, to - from) }, (_, n) => `${id}:${from + n}`);
	const stale = [
		// Each document's vectors are its document vector, then its chunks.
		...documents.flatMap((document, index) => chunkIds(document.id, perDocument[index]!.length - 1, stored.get(document.id) ?? 0)),
		...deletedIds.flatMap((id) => (stored.has(id) ? [documentVectorId(id), ...chunkIds(id, 0, stored.get(id)!)] : [])),
	];
	await inBatches(stale, DELETE_BATCH, (batch) => env.CORPUS_VECTORS.deleteByIds(batch));
}

/** Every node's text, spaced so the last word of one block and the first of the next stay two. */
function treeWords(tree: Root): string {
	const texts: string[] = [];
	visit(tree, (node) => {
		if ('value' in node) texts.push(node.value);
	});
	return texts.join(' ');
}

/** The titles and summaries in every language, each once, and the original's text. */
function resourceWords({ id, translations, body }: SearchDocument): ResourceWords {
	const joined = (texts: Array<string | null>) => [...new Set(texts.filter(Boolean))].join(' ');
	return {
		id,
		title: joined(translations.map(({ title }) => title)),
		summary: joined(translations.map(({ summary }) => summary)),
		body,
	};
}

async function loadSearchDocuments(db: NodePgDatabase, resourceIds: readonly string[]): Promise<SearchDocument[]> {
	if (!resourceIds.length) return [];
	const result = await db.execute<Omit<SearchDocument, 'body'> & { tree: Root | null }>(sql`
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
		body: tree ? treeWords(tree) : '',
		translations: document.translations.map((translation) =>
			translation.lang === document.original_lang && tree
				? { ...translation, content: stringifyMarkdown(tree).slice(0, ORIGINAL_CONTENT_MAX_CHARS) }
				: translation,
		),
	}));
}

/** Writes these Resources' words and vectors as Postgres has them now, deleting those of any no longer searchable. */
async function syncSearchDocuments(env: CoreEnv, db: NodePgDatabase, resourceIds: readonly string[]) {
	const documents = await loadSearchDocuments(db, resourceIds);
	const searchable = new Set(documents.map(({ id }) => id));
	const gone = resourceIds.filter((id) => !searchable.has(id));
	await writeResourceWords(db, documents.map(resourceWords));
	await deleteResourceWords(db, gone);
	await syncCorpusVectors(env, documents, gone);
}

const ResourceSearchSyncMessageSchema = z.object({ resourceId: z.uuid().toLowerCase() });

/**
 * Writes or deletes each queued Resource's words and vectors. This is all that writes either index, one batch at a time
 * (`maxConcurrency`), and whatever changes a Resource queues it after its commit: the last sync reads its last state.
 */
export async function consumeSearchSyncBatch(env: CoreEnv, batch: MessageBatch<unknown>): Promise<void> {
	const ids = new Set<string>();
	for (const message of batch.messages) {
		const input = ResourceSearchSyncMessageSchema.safeParse(message.body);
		if (input.success) ids.add(input.data.resourceId);
		else {
			console.warn({ tag: 'CORPUS_VECTORS', msg: 'Invalid resource sync message', message_id: message.id });
			message.ack();
		}
	}
	if (!ids.size) return;
	try {
		await withCoreDb(env, (db) => syncSearchDocuments(env, db, [...ids]));
	} catch (error) {
		// One embedding call covers the batch, so a failure retries every Resource in it.
		console.error({
			tag: 'CORPUS_VECTORS',
			msg: 'Resource sync failed',
			resource_ids: [...ids],
			attempt: Math.max(...batch.messages.map((message) => message.attempts)),
			error: errorMessage(error),
		});
		batch.retryAll();
	}
}
