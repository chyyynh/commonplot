#!/usr/bin/env node
/**
 * Numbers the blocks of every body stored before Core numbered them (`src/contracts/block-ids.ts`). Run once, after
 * the Core that numbers what it writes is deployed:
 *
 *   DATABASE_URL=postgres://… node scripts/backfill-block-numbers.mjs [--apply] [--limit <n>] [--reverse]
 *
 * A body not yet numbered is one whose `next_block_id` is still 1. Bodies are read a page at a time, numbered in the
 * order they read and written back one by one, at most ten a second; a write lands only while the body is still
 * unnumbered, so one Core wrote meanwhile keeps Core's numbers. A body's Markdown must read the same with its numbers
 * as without, since `text_hash` and everything derived from the text hang on it: one that does not is left alone and
 * listed. Without `--apply` nothing is written. It can be stopped and run again, and a second run with `--reverse`
 * works from the other end until the two meet.
 */
import pg from 'pg';
import { numberBlocks } from '../src/contracts/block-ids.ts';
import { stringifyMarkdown } from '../src/contracts/markdown.ts';

const apply = process.argv.includes('--apply');
const reverse = process.argv.includes('--reverse');
const limitAt = process.argv.indexOf('--limit');
const limit = limitAt < 0 ? Infinity : Number(process.argv[limitAt + 1]);
if (!process.env.DATABASE_URL || !(limit > 0)) {
	console.error('Usage: DATABASE_URL=… node scripts/backfill-block-numbers.mjs [--apply] [--limit <n>]');
	process.exit(1);
}

/** The pause that keeps one write after another at ten a second or fewer. */
const PACE_MS = 100;
const PAGE = 25;

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
await client.query("SET statement_timeout = '30s'");

const counts = { numbered: 0, empty: 0, differs: 0, taken: 0 };
const started = Date.now();
let last = reverse ? 'ffffffff-ffff-ffff-ffff-ffffffffffff' : '00000000-0000-0000-0000-000000000000';
let seen = 0;

/** Numbers one body, or says why it is left as it is. */
async function number(id, tree) {
	const body = numberBlocks(tree, null);
	if (stringifyMarkdown(body.tree) !== stringifyMarkdown(tree)) {
		console.info(`differs ${id}`);
		return 'differs';
	}
	if (body.next === 1) return 'empty';
	if (!apply) return 'numbered';
	const written = await client.query(
		'UPDATE resource_content SET tree = $2::jsonb, next_block_id = $3 WHERE resource_id = $1::uuid AND next_block_id = 1',
		[id, JSON.stringify(body.tree), body.next],
	);
	return written.rowCount ? 'numbered' : 'taken';
}

while (seen < limit) {
	const { rows: page } = await client.query(
		`SELECT resource_id::text AS id, tree FROM resource_content
		 WHERE next_block_id = 1 AND resource_id ${reverse ? '<' : '>'} $1::uuid ORDER BY resource_id ${reverse ? 'DESC' : 'ASC'} LIMIT $2`,
		[last, Math.min(PAGE, limit - seen)],
	);
	if (!page.length) break;
	for (const { id, tree } of page) {
		const began = Date.now();
		seen++;
		last = id;
		counts[await number(id, tree)]++;
		if (seen % 500 === 0) console.info(`${seen} seen, ${((seen * 1000) / (Date.now() - started)).toFixed(1)}/s`, JSON.stringify(counts));
		if (apply) await new Promise((resolve) => setTimeout(resolve, Math.max(0, PACE_MS - (Date.now() - began))));
	}
}

await client.end();
console.info(`${apply ? 'applied' : 'dry run'}: ${seen} seen in ${Math.round((Date.now() - started) / 1000)}s`, JSON.stringify(counts));
