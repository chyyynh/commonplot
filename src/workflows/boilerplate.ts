import { withoutBlocks } from '../contracts/boilerplate';
import { findBoilerplate, hasBoilerplate } from '../judge/boilerplate';
import { withCoreDb } from '../store/db';
import { loadStoredBody, replaceStoredBody } from '../store/resources';

/**
 * Cleans a stored article where it is, without acquiring it again: what its site added to the page leaves its body
 * and its translations, and its search document follows. Its cards and entities stay: they read the article, which is
 * all still there. Reports what was asked and removed; nothing is written when nothing is removed, or when the
 * original changed while Jev read it.
 */
export async function cleanStoredArticle(env: CoreEnv, resourceId: string): Promise<{ asked: number; removed: number }> {
	const stored = await withCoreDb(env, (db) => loadStoredBody(db, resourceId));
	if (!stored || !hasBoilerplate(stored)) return { asked: 0, removed: 0 };
	const found = await findBoilerplate(env, stored.title, stored.tree, `clean-${resourceId}`);
	const tree = withoutBlocks(stored.tree, found.removed);
	if (!tree) return { asked: found.asked, removed: 0 };
	const written = await withCoreDb(env, (db) => replaceStoredBody(db, resourceId, stored.textHash, tree, found.removed));
	if (!written) return { asked: found.asked, removed: 0 };
	await env.RESOURCE_SEARCH_SYNC_QUEUE.send({ resourceId });
	return { asked: found.asked, removed: found.removed.length };
}
