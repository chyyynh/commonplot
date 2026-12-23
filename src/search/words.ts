import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { ResourceKind } from '../contracts/resource-kinds';

// PostgreSQL's full text, beside the vectors: `resource_content.search_words` holds the words of every searchable Resource.

/** What a Resource is found by, from the words that count most to those that count least. */
export type ResourceWords = { id: string; title: string; summary: string; body: string };

/**
 * Keeps a book's words inside the 1 MB one `tsvector` takes, in UTF-8 bytes: every word is kept with its places, and a
 * web address or hyphenated word also in parts. English fits about 300,000 characters, Chinese about 43,000.
 */
const BODY_MAX_BYTES = 300_000;
/** A pasted paragraph searches by its opening words. */
const MAX_TERMS = 64;
/** How many Resources matching by words are ranked against those matching by meaning. */
const WORD_MATCHES = 100;
/** A word in more Resources than this finds none by itself: ranking reads every match's words, seconds for a third of the corpus. */
const COMMON_WORD = 3_000;

const UNSPACED = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}ー]+/gu;

/** Chinese and Japanese put no spaces between words, so each run of them becomes its overlapping pairs of characters. */
function spaced(text: string): string {
	return text.replace(UNSPACED, (run) => {
		const characters = [...run];
		const pairs = characters.slice(1).map((character, index) => characters[index]! + character);
		return ` ${pairs.length ? pairs.join(' ') : run} `;
	});
}

/** The opening of `text` that fits in `maxBytes` of UTF-8; a character cut in half becomes U+FFFD. */
function clipBytes(text: string, maxBytes: number): string {
	const bytes = new TextEncoder().encode(text);
	return bytes.length <= maxBytes ? text : new TextDecoder().decode(bytes.subarray(0, maxBytes));
}

/** Writes these Resources' words over the ones they had. */
export async function writeResourceWords(db: NodePgDatabase, resources: readonly ResourceWords[]): Promise<void> {
	if (!resources.length) return;
	const rows = resources.map(({ id, title, summary, body }) => ({
		id,
		title: spaced(title),
		summary: spaced(summary),
		body: clipBytes(spaced(body), BODY_MAX_BYTES),
	}));
	await db.execute(sql`
		UPDATE resource_content content
		SET search_words = setweight(to_tsvector('english', entry.title), 'A') || setweight(to_tsvector('english', entry.summary), 'B')
			|| to_tsvector('english', entry.body)
		FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS entry(id uuid, title text, summary text, body text)
		WHERE content.resource_id = entry.id
	`);
}

type WordFilters = { kind?: ResourceKind; publishedAfter?: Date; publishedBefore?: Date };

/**
 * The Resources with any of the less common words in `text`, or with all of its words where every one is common, ranked by
 * all of them, best first; a hyphenated or dotted name matches only whole.
 */
export async function matchResourceWords(
	db: NodePgDatabase,
	text: string,
	{ kind, publishedAfter, publishedBefore }: WordFilters,
): Promise<string[]> {
	const terms = [...new Set(spaced(text).trim().split(/\s+/))].slice(0, MAX_TERMS);
	const filtered = kind || publishedAfter || publishedBefore;
	const { rows } = await db.execute<{ id: string }>(sql`
		WITH terms AS (
			SELECT '(' || term::text || ')' AS term, (SELECT count(*) FROM resource_content WHERE search_words @@ term) AS found
			FROM (SELECT phraseto_tsquery('english', word) AS term FROM unnest(${sql.param(terms)}::text[]) word) terms
			WHERE term::text <> ''
		), query AS (
			SELECT string_agg(term, ' | ')::tsquery AS words,
				coalesce(string_agg(term, ' | ') FILTER (WHERE found <= ${COMMON_WORD}), string_agg(term, ' & '))::tsquery AS finding
			FROM terms
			WHERE found > 0
		)
		SELECT content.resource_id::text AS id
		FROM resource_content content, query
		WHERE content.search_words @@ query.finding
		${
			filtered
				? sql`AND EXISTS (
					SELECT 1 FROM resources resource
					WHERE resource.id = content.resource_id
					  ${kind ? sql`AND resource.kind = ${kind}` : sql``}
					  ${publishedAfter ? sql`AND resource.published_date >= ${publishedAfter.toISOString()}::timestamptz` : sql``}
					  ${publishedBefore ? sql`AND resource.published_date < ${publishedBefore.toISOString()}::timestamptz` : sql``}
				)`
				: sql``
		}
		ORDER BY ts_rank('{0.2, 0.4, 0.6, 1}', content.search_words, query.words, 1) DESC, content.resource_id
		LIMIT ${WORD_MATCHES}
	`);
	return rows.map(({ id }) => id);
}
