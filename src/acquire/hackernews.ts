import type { WorkflowStep } from 'cloudflare:workers';
import { NonRetryableError } from 'cloudflare:workflows';
import { fromHtml } from 'hast-util-from-html';
import { toText } from 'hast-util-to-text';
import type { Root } from 'mdast';
import { z } from 'zod';
import { htmlToMdast, paragraphsTree } from '../contracts/markdown';
import { resolveResourceUrl, ResourceUrlSchema } from '../contracts/resource-url';
import { fetchJson } from '../lib/response';
import { FETCH_STEP_RETRIES, stepJson } from '../lib/workflow-step';
import type { ExtraResourceKey, PlatformResource } from './types';

const HN_ITEM_API = 'https://hacker-news.firebaseio.com/v0/item';

const optionalStringSchema = z.string().nullish();

const HackerNewsItemSchema = z.object({
	by: optionalStringSchema,
	dead: z.boolean().optional(),
	deleted: z.boolean().optional(),
	id: z.int().positive(),
	text: optionalStringSchema,
	time: z.int().nonnegative().nullish(),
	title: optionalStringSchema,
	type: z.enum(['story', 'comment', 'job', 'poll', 'pollopt']).optional(),
	url: optionalStringSchema,
});

/**
 * A link submission is the page it links to, read in its place; a text thread is the submitter's own words. Comments are
 * never read.
 */
async function scrapeHackerNews(itemId: string): Promise<PlatformResource | { redirect: string; extraKeys: readonly ExtraResourceKey[] }> {
	console.info({ tag: 'HN', msg: 'Fetching item', itemId });
	const item = await fetchJson(`${HN_ITEM_API}/${itemId}.json`, HackerNewsItemSchema.nullable(), {
		label: 'Hacker News item',
		timeoutMs: 15_000,
		missing: [404, 410],
	});
	if (!item) throw new NonRetryableError(`Hacker News item ${itemId} was not found`);
	if (String(item.id) !== itemId) throw new Error(`Hacker News API returned no matching item for ${itemId}`);
	if ([item.deleted, item.dead].includes(true)) throw new NonRetryableError(`Hacker News item ${itemId} is unavailable`);
	const linkedUrl = ResourceUrlSchema.safeParse(item.url).data;
	// A link back to Hacker News is read as the thread it is.
	if (linkedUrl && resolveResourceUrl(linkedUrl)?.resourcePlatform !== 'hackernews')
		return { redirect: linkedUrl, extraKeys: [{ scheme: 'hackernews', value: itemId }] };
	if (!item.title && !item.text) throw new NonRetryableError(`Hacker News item ${itemId} has no content`);

	// HN titles are HTML, but the Resource title is plain text, not Markdown.
	const convertedTitle = item.title ? toText(fromHtml(item.title, { fragment: true })).trim() : null;
	if (item.title && !convertedTitle) throw new Error(`Hacker News item ${itemId} has no readable title`);
	const title =
		convertedTitle ||
		(item.type === 'comment'
			? `Hacker News comment #${itemId}`
			: ['poll', 'pollopt'].includes(item.type ?? '')
				? `Hacker News poll #${itemId}`
				: `Hacker News item #${itemId}`);
	const text = item.text ? htmlToMdast(`<base href="https://news.ycombinator.com/">${item.text}`).children : [];
	if (item.text && !text.length) throw new Error(`Hacker News item ${itemId} has no readable body`);
	if (item.type === 'comment' && !text.length) throw new Error(`Hacker News comment ${itemId} has no text`);

	const tree: Root = text.length ? { type: 'root', children: text } : paragraphsTree([title]);
	const submitter = item.by?.trim();
	return {
		kind: 'blog',
		title,
		tree,
		source: 'Hacker News',
		publishedDate: item.time ? new Date(item.time * 1000).toISOString() : null,
		// A submitter is a byline name, not an account: few submit twice, and nobody follows one.
		creators: submitter ? [{ role: 'submitter', literal: submitter }] : [],
	};
}

export function stageHackerNewsAcquisition(step: WorkflowStep, itemId: string) {
	return stepJson(step, 'acquire-hackernews-item-v10', { retries: FETCH_STEP_RETRIES, timeout: '30 seconds' }, () =>
		scrapeHackerNews(itemId),
	);
}
