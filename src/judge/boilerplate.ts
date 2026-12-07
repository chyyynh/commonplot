// What a site adds to its article pages (a subscription prompt, an author bio, a copyright line) is not the article:
// candidate selection, Jev judgement, tree cleanup, and in-place cleaning of stored articles.
import type { WorkflowStep } from 'cloudflare:workers';
import type { Nodes, Root } from 'mdast';
import { toString } from 'mdast-util-to-string';
import type { ResourceKind } from '../contracts/resource-kinds';
import { askJev, JUDGE_STEP, type JevNoulQuestion } from '../services/jev';
import { errorMessage } from '../services/response';
import { withCoreDb } from '../store/db';
import { loadStoredBody, replaceStoredBody } from '../store/resources';

/**
 * What a site puts ahead of an article comes first: a subscription notice, a sponsor, where the newsletter it ran in
 * is. Asked of 3,608 opening blocks, Jev named 44 and none was an article's own lead.
 */
const OPENING_BLOCKS = 2;
/** What a site appends comes last. */
const CLOSING_BLOCKS = 5;
/** Elsewhere, a short block that is mostly a link: a "read more" line, a related headline. */
const LINK_BLOCK_MAX_CHARS = 220;
const LINK_BLOCK_MIN_SHARE = 0.5;
/** A line under a picture this short is its caption or credit, which stays with it. */
const CAPTION_MAX_CHARS = 160;
/** Shorter than this says too little to judge. */
const MIN_BLOCK_CHARS = 12;
const MAX_ASKED_BLOCKS = 12;
/** How much of a block the question quotes. */
const QUOTED_CHARS = 300;
/** How much of the article Jev reads beside the question. */
const STATE_CHARS = 20_000;
/** Jev's probability that a block is the article's own, below which it is removed; measured on jev-1.13.0. */
const BOILERPLATE_MAX_OWN = 0.1;
/** An article that would lose this share of its text is left whole: its text is what the site adds, or Jev misread it. */
const MAX_REMOVED_SHARE = 0.5;

const squash = (text: string) => text.replace(/\s+/g, ' ').trim();

function holds(node: Nodes, type: Nodes['type']): boolean {
	return node.type === type || ('children' in node && node.children.some((child) => holds(child, type)));
}

function linkedChars(node: Nodes): number {
	if (node.type === 'link') return squash(toString(node)).length;
	return 'children' in node ? node.children.reduce((sum, child) => sum + linkedChars(child), 0) : 0;
}

/** The top-level blocks worth asking about: the first and last few, and short ones that are mostly a link; never a picture or the line under one. */
function boilerplateCandidates(tree: Root): Array<{ index: number; text: string }> {
	const blocks = tree.children;
	return blocks
		.flatMap((node, index) => {
			const text = squash(toString(node));
			if (text.length < MIN_BLOCK_CHARS || holds(node, 'image')) return [];
			const previous = blocks[index - 1];
			if (previous && holds(previous, 'image') && text.length < CAPTION_MAX_CHARS) return [];
			const edge = index < OPENING_BLOCKS || index >= blocks.length - CLOSING_BLOCKS;
			const linkLine = text.length < LINK_BLOCK_MAX_CHARS && linkedChars(node) / text.length >= LINK_BLOCK_MIN_SHARE;
			return edge || linkLine ? [{ index, text }] : [];
		})
		.slice(0, MAX_ASKED_BLOCKS);
}

/** What Jev reads beside the questions: the title, then the article. */
function boilerplateState(title: string | null, tree: Root): string {
	const body = tree.children.map((node) => squash(toString(node))).filter(Boolean);
	return [title, ...body].filter(Boolean).join('\n\n').slice(0, STATE_CHARS);
}

/**
 * Asked of one block; the answer is the probability that it is the article's own. The wording is the one
 * `BOILERPLATE_MAX_OWN` was measured on: naming captions as the article's own raised every answer and lost most of what
 * the plain question finds, so pictures are kept out by `boilerplateCandidates` instead.
 */
function boilerplateQuestion(text: string): JevNoulQuestion {
	return {
		type: 'noul',
		instructions: `Is the following passage part of this article's own reporting, explanation or argument, rather than something the site adds to its pages (a subscription or newsletter prompt, a disclosure, a copyright line, an author bio, a list of related links, an event or product promotion, a navigation line)? Passage: "${text.slice(0, QUOTED_CHARS)}"`,
	};
}

/** The tree without the blocks at `indexes`, or null when that leaves it whole or removes too much. */
function withoutBlocks(tree: Root, indexes: readonly number[]): Root | null {
	if (!indexes.length) return null;
	const gone = new Set(indexes);
	const chars = (nodes: Root['children']) => nodes.reduce((sum, node) => sum + squash(toString(node)).length, 0);
	const kept = tree.children.filter((_, index) => !gone.has(index));
	if (chars(kept) < chars(tree.children) * (1 - MAX_REMOVED_SHARE)) return null;
	return { ...tree, children: kept };
}

/** What one cleaning asked and found: the blocks Jev was asked about, and the indexes of those it is sure the site added. */
type Boilerplate = Readonly<{ asked: number; removed: number[] }>;

/** Asks Jev about an article's suspect blocks, each its own question. */
async function findBoilerplate(env: CoreEnv, title: string | null, tree: Root, processingId: string): Promise<Boilerplate> {
	const candidates = boilerplateCandidates(tree);
	if (!candidates.length) return { asked: 0, removed: [] };
	const questions: Record<string, JevNoulQuestion> = Object.fromEntries(
		candidates.map(({ text }, position) => [`b${position}`, boilerplateQuestion(text)]),
	);
	const { answers, model } = await askJev(
		env,
		{ feature: 'resource-boilerplate', processing_id: processingId },
		boilerplateState(title, tree),
		questions,
	);
	const removed = candidates.flatMap(({ index }, position) => {
		const noul = answers[`b${position}`]?.noul;
		return noul !== undefined && noul < BOILERPLATE_MAX_OWN ? [index] : [];
	});
	console.info({
		tag: 'IDENTIFY',
		event: 'boilerplate_judged',
		processing_id: processingId,
		model: model ?? null,
		asked: candidates.length,
		removed: removed.length,
	});
	return { asked: candidates.length, removed };
}

/** Only an article carries a site's furniture: a post, a paper, a video or a file is its own text. */
const hasBoilerplate = (resource: { kind: ResourceKind }) => resource.kind === 'blog';

/**
 * An acquired article without what its site added to the page, and what was asked and removed. A failed judgement
 * leaves the article whole: cleaning never keeps one out.
 */
export async function stageBoilerplate<T extends { kind: ResourceKind; title: string | null; tree: Root }>(
	env: CoreEnv,
	step: WorkflowStep,
	resource: T,
	processingId: string,
): Promise<{ resource: T; asked: number; removed: number }> {
	if (!hasBoilerplate(resource)) return { resource, asked: 0, removed: 0 };
	// The step returns indexes, not the tree, so its checkpoint stays small.
	const found = await step
		.do('remove-boilerplate-v1', JUDGE_STEP, () => findBoilerplate(env, resource.title, resource.tree, processingId))
		.catch((error: unknown) => {
			console.error({ tag: 'IDENTIFY', event: 'boilerplate_failed', processing_id: processingId, error: errorMessage(error) });
			return { asked: 0, removed: [] } satisfies Boilerplate;
		});
	const tree = withoutBlocks(resource.tree, found.removed);
	if (!tree) return { resource, asked: found.asked, removed: 0 };
	return { resource: { ...resource, tree }, asked: found.asked, removed: found.removed.length };
}

/**
 * Cleans a stored article where it is, without acquiring it again: what its site added to the page leaves its body
 * and its translations, and its search document follows.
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
