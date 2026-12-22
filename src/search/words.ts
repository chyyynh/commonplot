import { inArray, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { ResourceKind } from '../contracts/resource-kinds';

// PostgreSQL's full text, beside the vectors: `resource_search_words` holds the words of every searchable Resource.

/** What a Resource is found by, from the words that count most to those that count least. */
export type ResourceWords = { id: string; title: string; summary: string; body: string };

/** Keeps a book's words inside the 1 MB one `tsvector` takes. */
const BODY_MAX_CHARS = 400_000;
/** A pasted paragraph searches by its opening words. */
const MAX_TERMS = 64;
/** How many Resources matching by words are ranked against those matching by meaning. */
const WORD_MATCHES = 100;

const UNSPACED = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}ー]+/gu;

/** Chinese and Japanese put no spaces between words, so each run of them becomes its overlapping pairs of characters. */
function spaced(text: string): string {
	return text.replace(UNSPACED, (run) => {
		const characters = [...run];
		const pairs = characters.slice(1).map((character, index) => characters[index]! + character);
		return ` ${pairs.length ? pairs.join(' ') : run} `;
	});
}

/** Writes these Resources' words over the ones they had. */
export async function writeResourceWords(db: NodePgDatabase, resources: readonly ResourceWords[]): Promise<void> {
	if (!resources.length) return;
	const rows = resources.map(({ id, title, summary, body }) => ({
		id,
		title: spaced(title),
		summary: spaced(summary),
		// The cut can fall inside a surrogate pair, and PostgreSQL refuses half of one.
		body: spaced(body)
			.slice(0, BODY_MAX_CHARS)
			.replace(/[\uD800-\uDBFF]$/, ''),
	}));
	await db.execute(sql`
		INSERT INTO resource_search_words (resource_id, words)
		SELECT id, setweight(to_tsvector('english', title), 'A') || setweight(to_tsvector('english', summary), 'B') || to_tsvector('english', body)
		FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS entry(id uuid, title text, summary text, body text)
		ON CONFLICT (resource_id) DO UPDATE SET words = EXCLUDED.words
	`);
}

export async function deleteResourceWords(db: NodePgDatabase, resourceIds: readonly string[]): Promise<void> {
	if (!resourceIds.length) return;
	await db.execute(sql`DELETE FROM resource_search_words WHERE ${inArray(sql`resource_id`, resourceIds)}`);
}

type WordFilters = { kind?: ResourceKind; publishedAfter?: Date; publishedBefore?: Date };

/** The Resources with any of the words in `text`, best first; a hyphenated or dotted name matches only whole. */
export async function matchResourceWords(
	db: NodePgDatabase,
	text: string,
	{ kind, publishedAfter, publishedBefore }: WordFilters,
): Promise<string[]> {
	const terms = [...new Set(spaced(text).trim().split(/\s+/))].slice(0, MAX_TERMS);
	const filtered = kind || publishedAfter || publishedBefore;
	const { rows } = await db.execute<{ id: string }>(sql`
		WITH query AS (
			SELECT string_agg('(' || term::text || ')', ' | ')::tsquery AS words
			FROM (SELECT phraseto_tsquery('english', word) AS term FROM unnest(${sql.param(terms)}::text[]) word) terms
			WHERE term::text <> ''
		)
		SELECT entry.resource_id::text AS id
		FROM resource_search_words entry, query
		WHERE entry.words @@ query.words
		${
			filtered
				? sql`AND EXISTS (
					SELECT 1 FROM resources resource
					WHERE resource.id = entry.resource_id
					  ${kind ? sql`AND resource.kind = ${kind}` : sql``}
					  ${publishedAfter ? sql`AND resource.published_date >= ${publishedAfter.toISOString()}::timestamptz` : sql``}
					  ${publishedBefore ? sql`AND resource.published_date < ${publishedBefore.toISOString()}::timestamptz` : sql``}
				)`
				: sql``
		}
		ORDER BY ts_rank('{0.2, 0.4, 0.6, 1}', entry.words, query.words, 1) DESC, entry.resource_id
		LIMIT ${WORD_MATCHES}
	`);
	return rows.map(({ id }) => id);
}
