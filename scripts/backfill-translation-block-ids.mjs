#!/usr/bin/env node
/**
 * Gives the blocks of every stored translation their original's IDs (`src/contracts/block-ids.ts`). A translation is
 * its original's tree with the prose replaced, so one made since Core numbered bodies has them already; an older one
 * was copied from a body without any. Run once:
 *
 *   DATABASE_URL=postgres://… node scripts/backfill-translation-block-ids.mjs [--apply] [--limit <n>]
 *
 * Without `--apply` nothing is written. Translations are read a page at a time and written one by one, at most ten a
 * second. A write lands only while the translation and its original are the ones read. One that no longer has its
 * original's shape, or that has an ID its original's block does not, is left alone and listed. It can be stopped and
 * run again: what is done is passed over.
 */
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname, resolve as resolvePath } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import pg from 'pg';

// Core's imports leave out `.ts`, which Node asks for.
registerHooks({
	resolve(specifier, context, next) {
		if (specifier.startsWith('.') && context.parentURL?.startsWith('file:') && !/\.(ts|mjs|js|json)$/.test(specifier)) {
			const file = `${resolvePath(dirname(fileURLToPath(context.parentURL)), specifier)}.ts`;
			if (existsSync(file)) return { url: pathToFileURL(file).href, shortCircuit: true };
		}
		return next(specifier, context);
	},
});
const { storedBlockId } = await import('../src/contracts/block-ids.ts');
const { alignProseBlocks, isProseBlock } = await import('../src/contracts/markdown.ts');

const apply = process.argv.includes('--apply');
const limitAt = process.argv.indexOf('--limit');
const limit = limitAt < 0 ? Infinity : Number(process.argv[limitAt + 1]);
if (!process.env.DATABASE_URL || !(limit > 0)) {
	console.error('Usage: DATABASE_URL=… node scripts/backfill-translation-block-ids.mjs [--apply] [--limit <n>]');
	process.exit(1);
}

/** The pause that keeps one write after another at ten a second or fewer. */
const PACE_MS = 100;
const PAGE = 25;

/** Copies each block's ID from `from` to `to`, two trees of one shape: how many it gave, or null where they disagree. */
function copyIds(from, to) {
	const id = storedBlockId(from);
	const own = storedBlockId(to);
	if (own !== undefined && own !== id) return null;
	let given = 0;
	if (id !== undefined && own === undefined) {
		to.id = id;
		given = 1;
	}
	// What is inside a prose block is the translation's own.
	if (isProseBlock(from) || !('children' in from)) return given;
	for (const [index, child] of from.children.entries()) {
		const inner = copyIds(child, to.children[index]);
		if (inner === null) return null;
		given += inner;
	}
	return given;
}

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
await client.query("SET statement_timeout = '30s'");

/** Numbers one translation, or says why it is left as it is. */
async function number({ id, lang, original, translated, updatedAt, revision }) {
	if (!alignProseBlocks(original, translated)) return 'shape';
	const given = copyIds(original, translated);
	if (given === null) return 'disagrees';
	if (given === 0) return 'already';
	if (!apply) return 'numbered';
	const written = await client.query(
		`UPDATE resource_derivations translation SET tree = $3::jsonb
		 FROM resources resource
		 WHERE translation.resource_id = $1::uuid AND translation.kind = 'translation' AND translation.lang = $2
		   AND translation.status = 'done' AND translation.updated_at = $4::timestamptz
		   AND resource.id = translation.resource_id AND resource.revision = $5`,
		[id, lang, JSON.stringify(translated), updatedAt, revision],
	);
	return written.rowCount ? 'numbered' : 'changed';
}

const counts = { numbered: 0, already: 0, shape: 0, disagrees: 0, changed: 0 };
const started = Date.now();
let last = ['00000000-0000-0000-0000-000000000000', ''];
let seen = 0;
while (seen < limit) {
	const { rows: page } = await client.query(
		`SELECT translation.resource_id::text AS id, translation.lang, translation.tree AS translated, original.tree AS original,
		        translation.updated_at::text AS "updatedAt", resource.revision
		 FROM resource_derivations translation
		 JOIN resource_content original USING (resource_id)
		 JOIN resources resource ON resource.id = translation.resource_id
		 WHERE translation.kind = 'translation' AND translation.status = 'done' AND translation.tree IS NOT NULL
		   AND (translation.resource_id, translation.lang) > ($1::uuid, $2::text)
		 ORDER BY translation.resource_id, translation.lang LIMIT $3`,
		[...last, Math.min(PAGE, limit - seen)],
	);
	if (!page.length) break;
	for (const row of page) {
		const began = Date.now();
		seen++;
		last = [row.id, row.lang];
		const outcome = await number(row);
		counts[outcome]++;
		if (outcome !== 'numbered' && outcome !== 'already') console.info(`${outcome} ${row.id} ${row.lang}`);
		if (seen % 500 === 0) console.info(`${seen} seen, ${((seen * 1000) / (Date.now() - started)).toFixed(1)}/s`, JSON.stringify(counts));
		if (apply && outcome === 'numbered') await new Promise((resolve) => setTimeout(resolve, Math.max(0, PACE_MS - (Date.now() - began))));
	}
}

await client.end();
console.info(`${apply ? 'applied' : 'dry run'}: ${seen} seen in ${Math.round((Date.now() - started) / 1000)}s`, JSON.stringify(counts));
