// What a site adds to its article pages (a subscription prompt, an author bio, a copyright line) is not the article:
// candidate selection, Jev questions and tree cleanup, which the ingest's one Jev pass asks with the rest.
import type { Nodes, Root } from 'mdast';
import { toString } from 'mdast-util-to-string';
import type { JevNoulQuestion } from '../lib/jev';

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
export const BOILERPLATE_STATE_CHARS = 20_000;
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
export function boilerplateCandidates(tree: Root): Array<{ index: number; text: string }> {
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

export type BoilerplateCandidate = Readonly<{ index: number; text: string }>;

/** The Jev `questions` map (`b0..bN`) for a set of boilerplate candidates. */
export function boilerplateQuestions(candidates: readonly BoilerplateCandidate[]): Record<string, JevNoulQuestion> {
	return Object.fromEntries(candidates.map(({ text }, position) => [`b${position}`, boilerplateQuestion(text)]));
}

/** Candidate block indexes Jev judged below `BOILERPLATE_MAX_OWN`. */
export function removedBlockIndexes(
	candidates: readonly BoilerplateCandidate[],
	answers: Record<string, { noul: number } | { choice: string } | undefined>,
): number[] {
	return candidates.flatMap(({ index }, position) => {
		const answer = answers[`b${position}`];
		return answer && 'noul' in answer && answer.noul < BOILERPLATE_MAX_OWN ? [index] : [];
	});
}

/** The tree without the blocks at `indexes`, or null when that leaves it whole or removes too much. */
export function withoutBlocks(tree: Root, indexes: readonly number[]): Root | null {
	if (!indexes.length) return null;
	const gone = new Set(indexes);
	const chars = (nodes: Root['children']) => nodes.reduce((sum, node) => sum + squash(toString(node)).length, 0);
	const kept = tree.children.filter((_, index) => !gone.has(index));
	if (chars(kept) < chars(tree.children) * (1 - MAX_REMOVED_SHARE)) return null;
	return { ...tree, children: kept };
}
