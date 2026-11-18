// A body's blocks by name: what a highlight, a comment or a reference to one passage keeps, and finds again after the
// body around the passage changed.
import type { Nodes, Root } from 'mdast';
import { toString } from 'mdast-util-to-string';

/** A block's ID as `blockIds` writes it: its text's hash, and its turn among the blocks that share that text. */
export const BLOCK_ID = /^[0-9a-z]{11}(?:-[0-9]{1,5})?$/;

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
 * The blocks of a translation by their original's IDs: a translation is its original's tree with the prose replaced,
 * so the block in the same place is the same block. Null where the two no longer share a shape (a translation of an
 * earlier text).
 */
export function translatedBlockIds(original: Root, translated: Root): Map<Nodes, string> | null {
	const ids = blockIds(original);
	const placed = new Map<Nodes, string>();
	const walk = (from: Nodes, to: Nodes): boolean => {
		if (from.type !== to.type) return false;
		const id = ids.get(from);
		if (id) placed.set(to, id);
		// Prose is what a translation replaces, so the two differ inside it.
		if (from.type === 'paragraph' || from.type === 'heading' || from.type === 'tableCell' || !('children' in from)) return true;
		const children = 'children' in to ? (to.children as Nodes[]) : [];
		return from.children.length === children.length && from.children.every((child, index) => walk(child, children[index] as Nodes));
	};
	return walk(original, translated) ? placed : null;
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
