#!/usr/bin/env node
/**
 * The persistence step is retried by Workflows, sometimes after its transaction committed. This runs
 * `persistResolvedResource` twice with the same run against a migrated database and checks the second answer equals the
 * first: a new draft, an import that keeps a stored original, a resync, and an attempt a newer one superseded.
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
			return { url: 'data:text/javascript,export class NonRetryableError extends Error {}', shortCircuit: true };
		if (specifier.startsWith('.') && context.parentURL?.startsWith('file:') && !/\.(ts|mjs|js|json)$/.test(specifier)) {
			const base = resolvePath(dirname(fileURLToPath(context.parentURL)), specifier);
			for (const candidate of [`${base}.ts`, `${base}/index.ts`])
				if (existsSync(candidate)) return { url: pathToFileURL(candidate).href, shortCircuit: true };
		}
		return next(specifier, context);
	},
});
const { drizzle } = await import('drizzle-orm/node-postgres');
const { sql } = await import('drizzle-orm');
const pg = (await import('pg')).default;
const { normalizeAcquiredResource } = await import('../src/acquire/normalize.ts');
const { recordRequests } = await import('../src/store/requests.ts');
const { persistResolvedResource, claimAcquisitionFence } = await import('../src/store/resources.ts');

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const db = drizzle({ client: pool });
const tag = `rp${crypto.randomUUID().slice(0, 6)}`;
const users = [`${tag}-a`, `${tag}-b`];
for (const id of users)
	await db.execute(
		sql`INSERT INTO "user" (id, name, email, username, "emailVerified") VALUES (${id}, 'U', ${`${id}@example.test`}, ${id}, true)`,
	);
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
const view = ({ id, outcome, derivations, imports, carriers, revision }) => ({
	id,
	outcome,
	revision,
	derivations: derivations.map((d) => `${d.kind}:${d.lang}`).sort(),
	imports,
	carriers,
});
const same = (a, b) => JSON.stringify(view(a)) === JSON.stringify(view(b));
const blob = async () => true;
let failed = false;
const check = (name, ok, detail) => {
	console.info(ok ? 'PASS' : 'FAIL', name, ok ? '' : JSON.stringify(detail));
	if (!ok) failed = true;
};

// 1. A new draft, then the same step again.
const importA = crypto.randomUUID();
// The id a run chooses before it hosts the draft's images.
const draftA = { kind: 'draft', id: crypto.randomUUID() };
const [leadA] = await recordRequests(db, [{ requester: 'user', id: importA, userId: users[0], target: { kind: 'draft', url } }]);
const first = await persistResolvedResource(db, hosted('hello world, the first text'), draftA, leadA.id, leadA.workflowId, blob);
const again = await persistResolvedResource(db, hosted('hello world, the first text'), draftA, leadA.id, leadA.workflowId, blob);
check('draft: first run writes', first.outcome === 'written' && first.imports[0] === importA && first.derivations.length > 0, view(first));
check('draft: a new row takes the id its run chose', first.id === draftA.id, { chosen: draftA.id, written: first.id });
check('draft: replay answers the same', same(first, again), { first: view(first), again: view(again) });

// 2. Another user's import of the same URL keeps the original; its replay names only that import.
const importB = crypto.randomUUID();
const draftB = { kind: 'draft', id: crypto.randomUUID() };
const [leadB] = await recordRequests(db, [{ requester: 'user', id: importB, userId: users[1], target: { kind: 'draft', url } }]);
const kept = await persistResolvedResource(db, hosted('hello world, the first text'), draftB, leadB.id, leadB.workflowId, blob);
const keptAgain = await persistResolvedResource(db, hosted('hello world, the first text'), draftB, leadB.id, leadB.workflowId, blob);
check(
	'kept: second import keeps',
	kept.outcome === 'kept' && kept.imports.length === 1 && kept.imports[0] === importB && kept.derivations.length === 0,
	view(kept),
);
check('kept: replay answers the same', same(kept, keptAgain), { kept: view(kept), keptAgain: view(keptAgain) });

// 3. A resync that replaces the text, then the same step again.
const [leadC] = await recordRequests(db, [{ requester: 'resync', target: { kind: 'reacquire', resourceId: first.id, force: true } }]);
const fence = await claimAcquisitionFence(db, first.id);
const target = { kind: 'existing', resourceId: first.id, fence, force: true };
const resynced = await persistResolvedResource(db, hosted('a second, different text'), target, leadC.id, leadC.workflowId, blob);
const resyncedAgain = await persistResolvedResource(db, hosted('a second, different text'), target, leadC.id, leadC.workflowId, blob);
check(
	'resync: writes new text',
	resynced.outcome === 'written' && resynced.revision === first.revision + 1 && resynced.derivations.length > 0,
	view(resynced),
);
check('resync: replay answers the same', same(resynced, resyncedAgain), { resynced: view(resynced), resyncedAgain: view(resyncedAgain) });

// 3b. A minor non-forced resync updates the body without bumping revision or re-opening settled derivations.
await db.execute(sql`UPDATE resource_derivations SET status = 'done', run_id = NULL WHERE resource_id = ${first.id}::uuid`);
const [leadMinor] = await recordRequests(db, [{ requester: 'resync', target: { kind: 'reacquire', resourceId: first.id } }]);
const minorFence = await claimAcquisitionFence(db, first.id);
const minorTarget = { kind: 'existing', resourceId: first.id, fence: minorFence };
const minor = await persistResolvedResource(
	db,
	hosted('a second, slightly tweaked'),
	minorTarget,
	leadMinor.id,
	leadMinor.workflowId,
	blob,
);
const minorAgain = await persistResolvedResource(
	db,
	hosted('a second, slightly tweaked'),
	minorTarget,
	leadMinor.id,
	leadMinor.workflowId,
	blob,
);
check(
	'minor resync: keeps revision and settled derivations',
	minor.outcome === 'written' && minor.revision === resynced.revision && minor.derivations.length === 0,
	view(minor),
);
check('minor resync: replay answers the same', same(minor, minorAgain), { minor: view(minor), minorAgain: view(minorAgain) });

// 4. An older attempt that commits after a newer one is superseded, on replay too.
const [leadD] = await recordRequests(db, [{ requester: 'resync', target: { kind: 'reacquire', resourceId: first.id } }]);
const oldFence = await claimAcquisitionFence(db, first.id);
const newFence = await claimAcquisitionFence(db, first.id);
await db.execute(sql`UPDATE resources SET committed_seq = ${newFence} WHERE id = ${first.id}::uuid`);
const stale = { kind: 'existing', resourceId: first.id, fence: oldFence };
const superseded = await persistResolvedResource(db, hosted('a third text'), stale, leadD.id, leadD.workflowId, blob);
const supersededAgain = await persistResolvedResource(db, hosted('a third text'), stale, leadD.id, leadD.workflowId, blob);
check('superseded: older attempt loses', superseded.outcome === 'superseded', view(superseded));
check('superseded: replay answers the same', supersededAgain.outcome === 'superseded', view(supersededAgain));

await db.execute(sql`DELETE FROM resources WHERE id = ${first.id}::uuid`);
await db.execute(sql`DELETE FROM "user" WHERE id = ANY(${sql.param(users)}::text[])`);
await pool.end();
process.exit(failed ? 1 : 0);
