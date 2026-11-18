// A body's blocks by name: what a highlight, a comment or a reference to one passage keeps, and finds again after the
// body around the passage changed.
import type { Nodes, Root } from 'mdast';
import { toString } from 'mdast-util-to-string';

const ID = '[0-9a-z]{11}(?:-[0-9]{1,5})?';

/** A block's ID as `blockIds` writes it: its text's hash, and its turn among the blocks that share that text. */
export const BLOCK_ID = new RegExp(`^${ID}$`);

/** The hash that opens a Resource's page at one block. */
export const blockHash = (id: string) => `#b:${id}`;

/** The block a page's hash names, if it names one. */
export const hashBlock = (hash: string): string | null => new RegExp(`^#b:(${ID})$`).exec(hash)?.[1] ?? null;

/** A block's ID as it follows the block in the Markdown agents read: its page's address with `blockHash` is the block's. */
const blockMark = (id: string) => ` {#b:${id}}`;

/** One block's mark and the space before it. */
export const BLOCK_MARK = new RegExp(`\\s*\\{#b:${ID}\\}`);

/** cyrb53: 53 bits, which no two blocks of one body share by chance. */
function hash53(text: string): number {
	let high = 0xdeadbeef;
	let low = 0x41c6ce57;
	for (let index = 0; index < text.length; index++) {
		const unit = text.charCodeAt(index);
		high = Math.imul(high ^ unit, 2654435761);
		low = Math.imul(low ^ unit, 1597334677);
	}
	high = Math.imul(high ^ (high >>> 16), 2246822507) ^ Math.imul(low ^ (low >>> 13), 3266489909);
	low = Math.imul(low ^ (low >>> 16), 2246822507) ^ Math.imul(high ^ (high >>> 13), 3266489909);
	return 4294967296 * (2097151 & low) + (high >>> 0);
}

/** What a block says, as its ID reads it: its text however it is spaced, or the pictures of one that has none. */
function blockText(node: Nodes): string {
	const text = toString(node).normalize('NFC').replace(/\s+/g, ' ').trim();
	if (text) return text;
	const urls: string[] = [];
	const collect = (inner: Nodes) => {
		if (inner.type === 'image') urls.push(inner.url);
		if ('children' in inner) for (const child of inner.children) collect(child);
	};
	collect(node);
	return urls.join(' ');
}

/**
 * Every paragraph and heading of a stored body by its ID. An ID is the block's text, so it is the same wherever the
 * block sits: removing or adding blocks around it, or acquiring the body again, leaves it be, and only rewording the
 * block names it anew. Blocks that say the same thing are told apart by their order (`-2`, `-3`). A block that says
 * nothing has none.
 */
export function blockIds(tree: Root): Map<Nodes, string> {
	const ids = new Map<Nodes, string>();
	const seen = new Map<string, number>();
	const walk = (node: Nodes) => {
		if (node.type === 'paragraph' || node.type === 'heading') {
			const text = blockText(node);
			if (text) {
				const id = hash53(text).toString(36).padStart(11, '0');
				const turn = (seen.get(id) ?? 0) + 1;
				seen.set(id, turn);
				ids.set(node, turn === 1 ? id : `${id}-${turn}`);
			}
		}
		if ('children' in node) for (const child of node.children) walk(child);
	};
	walk(tree);
	return ids;
}

/**
 * A translation's blocks by their original's IDs. `pairs` are the blocks the two share (`alignProseBlocks`), so a
 * passage is one block in every language it is read in.
 */
export function translatedBlockIds(ids: ReadonlyMap<Nodes, string>, pairs: readonly (readonly [Nodes, Nodes])[]): Map<Nodes, string> {
	return new Map(
		pairs.flatMap(([original, translated]): [Nodes, string][] => {
			const id = ids.get(original);
			return id ? [[translated, id]] : [];
		}),
	);
}

/** `node` as agents read it: each block `ids` names ends with its mark. */
export function withBlockMarks<T extends Nodes>(node: T, ids: ReadonlyMap<Nodes, string>): T {
	if (!('children' in node)) return node;
	const children = node.children.map((child) => withBlockMarks(child, ids));
	const id = ids.get(node);
	return { ...node, children: id ? [...children, { type: 'text', value: blockMark(id) }] : children } as T;
}
