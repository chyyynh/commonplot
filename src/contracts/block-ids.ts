// A body's blocks by ID: what a highlight, a comment or a reference to one passage keeps.
//
// Core gives every block of a body its own ID when it writes the body: a whole number counted up within the Resource
// and kept on the node (`id`). A block keeps its ID for as long as the body holds it, through a cleaning and through an
// acquisition that brings the same or a reworded block back, and a number is never given twice. It says nothing of
// where the block sits. A translation's blocks go by their original's IDs.
import type { Nodes, Root } from 'mdast';
import { toString } from 'mdast-util-to-string';

const ID = '[1-9][0-9]{0,6}';

/** A block's ID as a page, a reference or a mark writes it. */
export const BLOCK_ID = new RegExp(`^${ID}$`);

/** The hash that opens a Resource's page at one block. */
export const blockHash = (id: string) => `#b:${id}`;

/** The block a page's hash names, if it names one. */
export const hashBlock = (hash: string): string | null => new RegExp(`^#b:(${ID})$`).exec(hash)?.[1] ?? null;

/** A block's ID as it follows the block in the Markdown agents read: its page's address with `blockHash` is the block's. */
const blockMark = (id: string) => ` {#b:${id}}`;

/** One block's mark and the space before it. */
export const BLOCK_MARK = new RegExp(`\\s*\\{#b:${ID}\\}`);

type Numbered = Nodes & { id?: number };

/** A stored block's ID. */
export const storedBlockId = (node: Nodes): number | undefined => {
	const { id } = node as Numbered;
	return typeof id === 'number' ? id : undefined;
};

/** A stored body's blocks by ID. */
export function blockIds(tree: Root): Map<Nodes, string> {
	const ids = new Map<Nodes, string>();
	const walk = (node: Nodes) => {
		const id = storedBlockId(node);
		if (id !== undefined) ids.set(node, String(id));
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

/** `node` as agents read it: each paragraph and heading `ids` names ends with its mark. */
export function withBlockMarks<T extends Nodes>(node: T, ids: ReadonlyMap<Nodes, string>): T {
	if (!('children' in node)) return node;
	const children = node.children.map((child) => withBlockMarks(child, ids));
	const id = node.type === 'paragraph' || node.type === 'heading' ? ids.get(node) : undefined;
	return { ...node, children: id ? [...children, { type: 'text', value: blockMark(id) }] : children } as T;
}

/** What a block says, as numbering compares it: its text however it is spaced, or the pictures or the embed of one that has none. */
function blockText(node: Nodes): string {
	const text = toString(node).normalize('NFC').replace(/\s+/g, ' ').trim();
	if (text) return text;
	const urls: string[] = [];
	const collect = (inner: Nodes) => {
		if (inner.type === 'image' || inner.type === 'embed') urls.push(inner.url);
		if ('children' in inner) for (const child of inner.children) collect(child);
	};
	collect(node);
	return urls.join(' ');
}

/** The nodes that are blocks: what a reader, a reference or a translation can point at. */
const BLOCK_TYPES: ReadonlySet<Nodes['type']> = new Set([
	'paragraph',
	'heading',
	'tableCell',
	'code',
	'math',
	'table',
	'container',
	'embed',
]);

function blocksOf(tree: Root): Nodes[] {
	const blocks: Nodes[] = [];
	const walk = (node: Nodes) => {
		if (BLOCK_TYPES.has(node.type)) blocks.push(node);
		if ('children' in node) for (const child of node.children) walk(child);
	};
	walk(tree);
	return blocks;
}

/** What two blocks must share to be one block said again: their kind and their text. */
const sameBlockKey = (node: Nodes) => `${node.type}\n${blockText(node)}`;

/** A block's words, and each character of a script written without spaces between them. */
function blockWords(node: Nodes): string[] {
	return (
		blockText(node)
			.toLowerCase()
			.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]|[\p{L}\p{N}]+/gu) ?? []
	);
}

/** A block reworded keeps this share of its words, counted against the longer of the two. */
const REWORDED_MIN_SHARE = 0.5;
/** How many unclaimed stored blocks a new block is compared with before it is taken for new. */
const REWORDED_CANDIDATES = 8;

function sharedShare(left: readonly string[], right: readonly string[]): number {
	if (!left.length || !right.length) return 0;
	const counts = new Map<string, number>();
	for (const word of left) counts.set(word, (counts.get(word) ?? 0) + 1);
	let shared = 0;
	for (const word of right) {
		const count = counts.get(word) ?? 0;
		if (count) {
			counts.set(word, count - 1);
			shared++;
		}
	}
	return shared / Math.max(left.length, right.length);
}

/**
 * `tree` with an ID on every block, and the next ID its Resource will give. A block of the body `stored` keeps its ID:
 * one that says the same thing, in the order such blocks come, and then one of the same kind that kept at least half
 * its words and still sits between the same two kept blocks. Every other block is new and takes the next number, which
 * is never given twice, so what named a block that is gone names nothing. Numbering the stored body again changes
 * nothing, which is what a retried write does.
 */
export function numberBlocks(tree: Root, stored: Readonly<{ tree: Root; next: number }> | null): { tree: Root; next: number } {
	const before = (stored ? blocksOf(stored.tree) : [])
		.flatMap((node) => {
			const id = storedBlockId(node);
			return id === undefined ? [] : [{ node, id }];
		})
		.map((block, place) => ({ ...block, place }));
	const blocks = blocksOf(tree);
	const kept = new Map<Nodes, (typeof before)[number]>();
	const taken = new Set<number>();
	const keep = (node: Nodes, old: (typeof before)[number]) => {
		kept.set(node, old);
		taken.add(old.id);
	};
	// The same block, said the same way.
	const same = new Map<string, (typeof before)[number][]>();
	for (const old of before) same.set(sameBlockKey(old.node), [...(same.get(sameBlockKey(old.node)) ?? []), old]);
	for (const node of blocks) {
		const old = same.get(sameBlockKey(node))?.shift();
		if (old) keep(node, old);
	}
	// A block reworded, where it was: between the kept blocks on either side of it.
	const after = blocks.map(() => Infinity);
	for (let index = blocks.length - 1, next = Infinity; index >= 0; index--) {
		after[index] = next;
		next = kept.get(blocks[index]!)?.place ?? next;
	}
	const wordsOf = new Map<Nodes, string[]>();
	const words = (node: Nodes) => wordsOf.get(node) ?? wordsOf.set(node, blockWords(node)).get(node)!;
	let previous = -1;
	for (const [index, node] of blocks.entries()) {
		const place = kept.get(node)?.place;
		if (place !== undefined) {
			previous = place;
			continue;
		}
		// `before` is in place order, and a block reworded is one of the first still unclaimed after the last kept one.
		let tried = 0;
		for (let at = previous + 1; at < before.length && before[at]!.place < after[index]! && tried < REWORDED_CANDIDATES; at++) {
			const old = before[at]!;
			if (taken.has(old.id)) continue;
			tried++;
			if (old.node.type !== node.type || sharedShare(words(old.node), words(node)) < REWORDED_MIN_SHARE) continue;
			keep(node, old);
			previous = old.place;
			break;
		}
	}
	let next = Math.max(stored?.next ?? 1, ...before.map(({ id }) => id + 1));
	const ids = new Map<Nodes, number>(blocks.map((node) => [node, kept.get(node)?.id ?? next++]));
	const numbered = <T extends Nodes>(node: T): T => {
		const id = ids.get(node);
		const copy = 'children' in node ? { ...node, children: node.children.map(numbered) } : { ...node };
		return (id === undefined ? copy : { ...copy, id }) as T;
	};
	return { tree: numbered(tree), next };
}
