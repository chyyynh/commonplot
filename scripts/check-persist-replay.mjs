#!/usr/bin/env node
/**
 * The persistence step is retried by Workflows, sometimes after its transaction committed. This runs
 * `persistResolvedResource` twice with the same run against a migrated database and checks the second answer equals the
 * first: a new draft, an import that keeps a stored original, and a resync. It does the same with `completeResource`.
 * It writes its own rows and deletes them.
 * Usage: DATABASE_URL=postgres://… node scripts/check-persist-replay.mjs
 */
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname, resolve as resolvePath } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
registerHooks({
	resolve(specifier, context, next) {
		if (specifier.startsWith('cloudflare:'))
			return {
				url: 'data:text/javascript,export class NonRetryableError extends Error {} export class WorkflowEntrypoint {} export const exports = {};',
				shortCircuit: true,
			};
		if (specifier.startsWith('.') && context.parentURL?.startsWith('file:') && !/\.(ts|mjs|js|json)$/.test(specifier)) {
			const base = resolvePath(dirname(fileURLToPath(context.parentURL)), specifier);
			for (const candidate of [`${base}.ts`, `${base}/index.ts`])
				if (existsSync(candidate)) return { url: pathToFileURL(candidate).href, shortCircuit: true };
		}
		return next(specifier, context);
	},
});
const { drizzle, nodePgRawTextTypes } = await import('drizzle-orm/node-postgres');
const { sql } = await import('drizzle-orm');
const pg = (await import('pg')).default;
const { normalizeAcquiredResource } = await import('../src/acquire/normalize.ts');
const { recordRequests } = await import('../src/ingest/requests.ts');
const { completeResource, persistResolvedResource } = await import('../src/store/resources.ts');

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, types: nodePgRawTextTypes });
const db = drizzle({ client: pool });
const tag = `rp${crypto.randomUUID().slice(0, 6)}`;
const url = `https://example.com/${tag}`;
// A link in every body: writing a Resource again replaces its links, which must not collide with the ones it had.
const body = (text) => ({
	type: 'root',
	children: [
		{
			type: 'paragraph',
			children: [
				{ type: 'text', value: `${text}, after ` },
				{ type: 'link', url: `https://example.org/${tag}/cited`, children: [{ type: 'text', value: 'a cited page' }] },
			],
		},
	],
});
const hosted = (text) => ({
	...normalizeAcquiredResource({ kind: 'blog', url, title: 'A title', tree: body(text), source: 'Example' }),
	originalLang: 'en',
	previewImageWidth: null,
	previewImageHeight: null,
	qualityScore: null,
});
const view = ({ id, outcome, deriveEntities, asked, revision }) => ({
	id,
	outcome,
	revision,
	deriveEntities,
	asked,
});
const same = (a, b) => JSON.stringify(view(a)) === JSON.stringify(view(b));
let failed = false;
const check = (name, ok, detail) => {
	console.info(ok ? 'PASS' : 'FAIL', name, ok ? '' : JSON.stringify(detail));
	if (!ok) failed = true;
};

// 1. A new draft, then the same step again.
const importA = crypto.randomUUID();
// The id a run chooses before it hosts the draft's images.
const draftA = { id: crypto.randomUUID(), resolves: true };
const [leadA] = await recordRequests(db, [{ id: importA, target: { kind: 'draft', url } }]);
const first = await persistResolvedResource(db, hosted('hello world, the first text'), draftA, leadA.id, leadA.workflowId);
const again = await persistResolvedResource(db, hosted('hello world, the first text'), draftA, leadA.id, leadA.workflowId);
check('draft: first run writes', first.outcome === 'written' && first.asked[0] === importA && first.deriveEntities, view(first));
check('draft: a new row takes the id its run chose', first.id === draftA.id, { chosen: draftA.id, written: first.id });
check('draft: replay answers the same', same(first, again), { first: view(first), again: view(again) });

// 2. Another user's import of the same URL keeps the original; its replay names only that import.
const importB = crypto.randomUUID();
const draftB = { id: crypto.randomUUID(), resolves: true };
const [leadB] = await recordRequests(db, [{ id: importB, target: { kind: 'draft', url } }]);
const kept = await persistResolvedResource(db, hosted('hello world, the first text'), draftB, leadB.id, leadB.workflowId);
const keptAgain = await persistResolvedResource(db, hosted('hello world, the first text'), draftB, leadB.id, leadB.workflowId);
check(
	'kept: second import keeps',
	kept.outcome === 'kept' && kept.asked.length === 1 && kept.asked[0] === importB && !kept.deriveEntities,
	view(kept),
);
check('kept: replay answers the same', same(kept, keptAgain), { kept: view(kept), keptAgain: view(keptAgain) });
const { rows: made } = await db.execute(sql`SELECT id::text FROM resource_requests WHERE resource_id = ${first.id}::uuid AND created`);
check('created: only the request that made the row says so', made.length === 1 && made[0].id === importA, made);

// 3. A resync that replaces the text, then the same step again.
const [leadC] = await recordRequests(db, [{ target: { kind: 'reacquire', resourceId: first.id, force: true } }]);
const target = { id: first.id, resolves: false, force: true };
const resynced = await persistResolvedResource(db, hosted('a second, different text'), target, leadC.id, leadC.workflowId);
const resyncedAgain = await persistResolvedResource(db, hosted('a second, different text'), target, leadC.id, leadC.workflowId);
check(
	'resync: writes new text',
	resynced.outcome === 'written' && resynced.revision === first.revision + 1 && resynced.deriveEntities,
	view(resynced),
);
check('resync: replay answers the same', same(resynced, resyncedAgain), { resynced: view(resynced), resyncedAgain: view(resyncedAgain) });

// 3b. A resync that finds the same text keeps the revision and leaves settled derivations alone.
await db.execute(sql`UPDATE resource_derivations SET status = 'done', retry_at = NULL WHERE resource_id = ${first.id}::uuid`);
const [leadMinor] = await recordRequests(db, [{ target: { kind: 'reacquire', resourceId: first.id } }]);
const minorTarget = { id: first.id, resolves: false };
const minor = await persistResolvedResource(db, hosted('a second, different text'), minorTarget, leadMinor.id, leadMinor.workflowId);
const minorAgain = await persistResolvedResource(db, hosted('a second, different text'), minorTarget, leadMinor.id, leadMinor.workflowId);
check(
	'same-text resync: keeps revision and settled derivations',
	minor.outcome === 'written' && minor.revision === resynced.revision && !minor.deriveEntities,
	view(minor),
);
check('same-text resync: replay answers the same', same(minor, minorAgain), { minor: view(minor), minorAgain: view(minorAgain) });

// 4. A Resource written as it was read is completed: the same text opens nothing again, another text a new revision, once.
const unchanged = await completeResource(db, hosted('a second, different text'), first.id, minor.revision);
check('complete: the same text keeps its revision', unchanged.revision === minor.revision && !unchanged.deriveEntities, unchanged);
const completed = await completeResource(db, hosted('the judged text'), first.id, minor.revision);
const completedAgain = await completeResource(db, hosted('the judged text'), first.id, minor.revision);
check('complete: another text is a new revision', completed.revision === minor.revision + 1 && completed.deriveEntities, completed);
check('complete: replay answers the same', JSON.stringify(completed) === JSON.stringify(completedAgain), { completed, completedAgain });

await db.execute(sql`DELETE FROM resource_requests WHERE resource_id = ${first.id}::uuid`);
await db.execute(sql`DELETE FROM resources WHERE id = ${first.id}::uuid`);
await pool.end();
process.exit(failed ? 1 : 0);
