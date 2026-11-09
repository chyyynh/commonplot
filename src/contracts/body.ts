// A Resource body or translation as stored: its mdast tree (see `markdown.ts` for the nodes).
import type { Nodes, Parents, PhrasingContent, Root, RootContent } from 'mdast';
import { type Cite, parseMarkdown, stringifyMarkdown } from './markdown';
import { referenceOrdinal } from './reference-footnote';

const REFERENCE_MARKER = /\[\^(paper-(?:arxiv|sdt)-[1-9]\d*)\]/g;

/** The tree stored for a body or translation written as `markdown`, in the dialect Web renders. */
export function bodyTree(markdown: string): Root {
	// A footnote marker reads as one only beside a definition; the bodies carry only the markers.
	const markers = new Set(Array.from(markdown.matchAll(REFERENCE_MARKER), (match) => match[1]!));
	return citeTree(
		parseMarkdown(markers.size ? `${markdown}\n\n${Array.from(markers, (id) => `[^${id}]: reference`).join('\n\n')}` : markdown),
	);
}

/**
 * A body an adapter built as a tree, as stored: its citations as `cite` nodes, and `content`, the Markdown generated
 * from it. Generating adds GFM's autolinks to the tree, so the stored tree has them too.
 */
export function resourceBody(tree: Root): { tree: Root; content: string } {
	const body = citeTree(tree);
	return { tree: body, content: stringifyMarkdown(body).trim() };
}

/** The tree without positions, its `[^paper-…]` footnote references as `cite` nodes and without their definitions. */
function citeTree(tree: Root): Root {
	stripPositions(tree);
	citeReferences(tree);
	// A reference is its `resource_references` row, so a definition for one is dropped:
	// stubs added to parse a marker, and the ones bodies stored before 2026-11-08 carry.
	tree.children = tree.children.filter(
		(node: RootContent) => node.type !== 'footnoteDefinition' || referenceOrdinal(node.identifier) === null,
	);
	return tree;
}

function stripPositions(node: Nodes): void {
	delete node.position;
	if ('children' in node) for (const child of node.children) stripPositions(child);
}

/** A `[^paper-sdt-12]` marker becomes a `cite` of reference 12; adjacent ones become one `citeGroup`. */
function citeReferences(node: Parents): void {
	const children: Nodes[] = [];
	let run: Cite[] = [];
	const flush = () => {
		const [only] = run;
		if (only) children.push(run.length > 1 ? { type: 'citeGroup', kind: 'parenthetical', children: run } : only);
		run = [];
	};
	for (const child of node.children as Nodes[]) {
		const ordinal = child.type === 'footnoteReference' ? referenceOrdinal(child.identifier) : null;
		if (ordinal !== null) {
			run.push({ type: 'cite', kind: 'parenthetical', identifier: String(ordinal), label: String(ordinal) });
			continue;
		}
		flush();
		if ('children' in child) citeReferences(child);
		children.push(child);
	}
	flush();
	node.children = children as PhrasingContent[];
}
