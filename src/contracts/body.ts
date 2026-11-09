// A Resource body or translation as stored: its mdast tree (see `markdown.ts` for the nodes).
import type { Nodes, Parents, PhrasingContent, Root } from 'mdast';
import { type Cite, parseMarkdown, stringifyMarkdown } from './markdown';

/** The tree stored for a body or translation written as `markdown`, in the dialect Web renders. */
export function bodyTree(markdown: string): Root {
	const tree = parseMarkdown(markdown);
	stripPositions(tree);
	return tree;
}

/**
 * A body an adapter built as a tree, as stored: adjacent citations as one `citeGroup`, and `content`, the Markdown
 * generated from it. Generating adds GFM's autolinks to the tree, so the stored tree has them too.
 */
export function resourceBody(tree: Root): { tree: Root; content: string } {
	stripPositions(tree);
	groupCites(tree);
	return { tree, content: stringifyMarkdown(tree).trim() };
}

/** Plain text as a body: one paragraph per blank-line-separated block, its single line breaks kept as written. */
export function plainTextTree(text: string): Root {
	return paragraphsTree(text.split(/\n\s*\n/).map((block) => block.trim()));
}

/** One paragraph per text, never split, so a list of lines keeps one block per line. */
export function paragraphsTree(texts: readonly string[]): Root {
	return {
		type: 'root',
		children: texts.filter(Boolean).map((value) => ({ type: 'paragraph', children: [{ type: 'text', value }] })),
	};
}

/** A citation of the `resource_references` row whose ordinal is `ordinal`. */
export function citeOf(ordinal: number): Cite {
	return { type: 'cite', kind: 'parenthetical', identifier: String(ordinal), label: String(ordinal) };
}

function stripPositions(node: Nodes): void {
	delete node.position;
	if ('children' in node) for (const child of node.children) stripPositions(child);
}

/** Adjacent `cite` nodes become one `citeGroup`. */
function groupCites(node: Parents): void {
	const children: Nodes[] = [];
	let run: Cite[] = [];
	const flush = () => {
		const [only] = run;
		if (only) children.push(run.length > 1 ? { type: 'citeGroup', kind: 'parenthetical', children: run } : only);
		run = [];
	};
	for (const child of node.children as Nodes[]) {
		if (child.type === 'cite') {
			run.push(child);
			continue;
		}
		flush();
		if ('children' in child && child.type !== 'citeGroup') groupCites(child);
		children.push(child);
	}
	flush();
	node.children = children as PhrasingContent[];
}
