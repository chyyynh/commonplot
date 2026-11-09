// Core's one Markdown dialect (math, GFM, CJK-friendly emphasis): the Markdown written beside every
// stored tree for search, enrichment and LLM reads, and the parser for sources that arrive as Markdown.
import type { Element, ElementContent } from 'hast';
import { fromHtml } from 'hast-util-from-html';
import { toHtml } from 'hast-util-to-html';
import { type Handle, type Options as ToMdastOptions, toMdast } from 'hast-util-to-mdast';
import { toText } from 'hast-util-to-text';
import type { BlockContent, Image, Node, Nodes, Parent, Parents, PhrasingContent, Root, Table } from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown, gfmToMarkdown } from 'mdast-util-gfm';
import { mathFromMarkdown, mathToMarkdown } from 'mdast-util-math';
import { type Options as ToHastOptions, toHast } from 'mdast-util-to-hast';
import { toMarkdown } from 'mdast-util-to-markdown';
import { cjkFriendlyToMarkdown } from 'mdast-util-to-markdown-cjk-friendly';
import { cjkFriendlyGfmStrikethroughToMarkdown } from 'mdast-util-to-markdown-cjk-friendly-gfm-strikethrough';
import { cjkFriendlyExtension } from 'micromark-extension-cjk-friendly';
import { gfmStrikethroughCjkFriendly } from 'micromark-extension-cjk-friendly-gfm-strikethrough';
import { gfm } from 'micromark-extension-gfm';
import { math } from 'micromark-extension-math';

/*
 * A Resource body is this mdast tree. Beyond mdast and its GFM, math and footnote
 * extensions, citations, captioned figures and tables, and super- and subscripts use MyST's node
 * names and fields (https://mystmd.org/spec), and table cells take MyST's spans. A body holds no
 * raw HTML. What neither defines (where a
 * figure was cropped from its PDF) goes in a node's `data`.
 */
declare module 'mdast' {
	interface RootContentMap {
		cite: Cite;
		citeGroup: CiteGroup;
		container: Container;
		caption: Caption;
		superscript: Superscript;
		subscript: Subscript;
	}
	interface PhrasingContentMap {
		cite: Cite;
		citeGroup: CiteGroup;
		superscript: Superscript;
		subscript: Subscript;
	}
	interface BlockContentMap {
		container: Container;
	}
	interface TableCell {
		header?: boolean;
		colspan?: number;
		rowspan?: number;
	}
	interface Data {
		/** The 1-based PDF page a figure was cropped from, and its box there in PDF points. */
		page?: number;
		bbox?: [x0: number, y0: number, x1: number, y1: number];
	}
}

/** A citation of the body's `resource_references` row whose ordinal is `identifier`. */
export interface Cite extends Node {
	type: 'cite';
	kind: 'parenthetical' | 'narrative';
	identifier: string;
	label: string;
	/** The number the paper prints for it, when that is not the ordinal. */
	enumerator?: string;
}

/** Adjacent citations, `[19–21, 23]`. */
export interface CiteGroup extends Parent {
	type: 'citeGroup';
	kind: 'parenthetical' | 'narrative';
	children: Cite[];
}

export interface Superscript extends Parent {
	type: 'superscript';
	children: PhrasingContent[];
}

export interface Subscript extends Parent {
	type: 'subscript';
	children: PhrasingContent[];
}

/** A figure or table with its caption. */
export interface Container extends Parent {
	type: 'container';
	kind: 'figure' | 'table';
	children: Array<Caption | Image | BlockContent>;
}

export interface Caption extends Parent {
	type: 'caption';
	children: BlockContent[];
}

const CJK_MARKDOWN = cjkFriendlyToMarkdown();

/** Collapse each whitespace run to one space and trim the ends. */
export function cleanText(value: string | null | undefined): string {
	return (value ?? '').replace(/\s+/gu, ' ').trim();
}

/** Markdown as a body's tree: no raw HTML and no source positions. */
export function parseMarkdown(markdown: string): Root {
	const tree = fromMarkdown(markdown, {
		extensions: [math(), gfm(), cjkFriendlyExtension(), gfmStrikethroughCjkFriendly()],
		mdastExtensions: [mathFromMarkdown(), ...gfmFromMarkdown()],
	});
	return withoutRawHtml(tree);
}

const GFM_TRANSFORMS = gfmFromMarkdown().flatMap((extension) => extension.transforms ?? []);
const GFM_TO_MARKDOWN = gfmToMarkdown({ tablePipeAlign: false });
const gfmTable = GFM_TO_MARKDOWN.extensions!.find((extension) => extension.handlers?.table)!.handlers!.table!;

const citeText = (cite: Cite) => cite.enumerator ?? cite.label;

/** Markdown cannot span cells or break a line in one, so a table with spans, side headers or line breaks is written as HTML. */
function needsHtmlTable(table: Table): boolean {
	return table.children.some((row, index) =>
		row.children.some(
			(cell) =>
				(cell.colspan ?? 1) > 1 ||
				(cell.rowspan ?? 1) > 1 ||
				(cell.header === true && index > 0) ||
				(cell.header === false && index === 0) ||
				cell.children.some((child) => child.type === 'break'),
		),
	);
}

/** How the body's own nodes become HTML, for the parts of its Markdown written as HTML. */
const TO_HAST_HANDLERS: NonNullable<ToHastOptions['handlers']> = {
	cite: (_state, node: Cite) => ({ type: 'text', value: `[${citeText(node)}]` }),
	citeGroup: (_state, node: CiteGroup) => ({ type: 'text', value: `[${node.children.map(citeText).join(', ')}]` }),
	superscript: (state, node: Superscript) => ({ type: 'element', tagName: 'sup', properties: {}, children: state.all(node) }),
	subscript: (state, node: Subscript) => ({ type: 'element', tagName: 'sub', properties: {}, children: state.all(node) }),
};

function htmlTable(table: Table): string {
	const phrasing = (children: PhrasingContent[]): ElementContent[] =>
		(toHast({ type: 'paragraph', children }, { handlers: TO_HAST_HANDLERS }) as Element).children;
	const rows: Element[] = table.children.map((row) => ({
		type: 'element',
		tagName: 'tr',
		properties: {},
		children: row.children.map((cell) => ({
			type: 'element',
			tagName: cell.header ? 'th' : 'td',
			properties: { colSpan: cell.colspan, rowSpan: cell.rowspan },
			children: phrasing(cell.children),
		})),
	}));
	return toHtml({
		type: 'element',
		tagName: 'table',
		properties: {},
		children: [{ type: 'element', tagName: 'tbody', properties: {}, children: rows }],
	});
}

/** Bare URLs and emails in `tree`'s text become links in place, as GFM reads them from Markdown; links stay as they are. */
export function autolinkLiterals(tree: Nodes): void {
	for (const transform of GFM_TRANSFORMS) transform(tree as Root);
}

/**
 * Serializes `tree`, first turning bare URLs in its text into links in place, as GFM reads them from Markdown; left as
 * text, the serializer escapes them to `https\://` and they stop being links. The linked tree serializes the same, so a body's
 * Markdown, written beside its tree, may be generated again at any step.
 */
export function stringifyMarkdown(tree: Nodes): string {
	autolinkLiterals(tree);
	return toMarkdown(tree, {
		bullet: '-',
		extensions: [mathToMarkdown(), GFM_TO_MARKDOWN, CJK_MARKDOWN, cjkFriendlyGfmStrikethroughToMarkdown()],
		handlers: {
			cite: (node: Cite) => `[${citeText(node)}]`,
			citeGroup: (node: CiteGroup) => `[${node.children.map(citeText).join(', ')}]`,
			container: (node: Container, _parent, state, info) => state.containerFlow(node, info),
			caption: (node: Caption, _parent, state, info) => state.containerFlow(node, info),
			superscript: (node: Superscript, _parent, state, info) =>
				`<sup>${state.containerPhrasing(node, { ...info, before: '>', after: '<' })}</sup>`,
			subscript: (node: Subscript, _parent, state, info) =>
				`<sub>${state.containerPhrasing(node, { ...info, before: '>', after: '<' })}</sub>`,
			table: (node: Table, parent, state, info) => (needsHtmlTable(node) ? htmlTable(node) : gfmTable(node, parent, state, info)),
		},
	}).trim();
}

/**
 * Unwrap bold inside bold and italics inside italics. Editors leave such runs (`<strong><strong>…`); they mean nothing
 * more than one, and their generated Markdown would alternate markers.
 */
function collapseNestedAttention(node: Parents, open: ReadonlySet<'strong' | 'emphasis'>): void {
	node.children = (node.children as Nodes[]).flatMap((child): Nodes[] => {
		if (child.type === 'strong' || child.type === 'emphasis') {
			const nested = open.has(child.type);
			collapseNestedAttention(child, nested ? open : new Set([...open, child.type]));
			return nested ? child.children : [child];
		}
		if ('children' in child) collapseNestedAttention(child, open);
		return [child];
	}) as typeof node.children;
}

/** A `<figure>` with a `<figcaption>` as a `container` of its media and `caption`; a table inside makes it a table's. */
export const captionedFigure: Handle = (state, node) => {
	const caption = node.children.find((child) => child.type === 'element' && child.tagName === 'figcaption');
	const media = state.toFlow(state.all({ ...node, children: node.children.filter((child) => child !== caption) }));
	if (caption?.type !== 'element' || !toText(caption).trim()) return media;
	// Publishers often italicize the whole caption; the reader styles captions itself.
	const [only, ...rest] = caption.children.filter((child) => child.type !== 'text' || child.value.trim());
	const wrapper = !rest.length && only?.type === 'element' && (only.tagName === 'em' || only.tagName === 'i') ? only : caption;
	const container: Container = {
		type: 'container',
		kind: media.some((child) => child.type === 'table') ? 'table' : 'figure',
		children: [...(media as BlockContent[]), { type: 'caption', children: state.toFlow(state.all(wrapper)) as BlockContent[] }],
	};
	return container as unknown as ReturnType<Handle>;
};

/** An HTML fragment as mdast. HTML comments are invisible implementation metadata, never content. */
export function htmlToMdast(html: string, options: ToMdastOptions = {}): Root {
	const tree = toMdast(fromHtml(html, { fragment: true }), {
		...options,
		handlers: {
			sup: (state, node) => ({ type: 'superscript', children: state.all(node) }) as unknown as ReturnType<Handle>,
			sub: (state, node) => ({ type: 'subscript', children: state.all(node) }) as unknown as ReturnType<Handle>,
			...options.handlers,
		},
		nodeHandlers: { comment() {}, ...options.nodeHandlers },
	}) as Root;
	collapseNestedAttention(tree, new Set());
	return tree;
}

const HTML_COMMENT = /^<!--[\s\S]*-->$/u;
const HTML_TAG = /<\/?([a-z][\w-]*)\b[^>]*>/giu;
const HAS_HTML_TAG = /<\/?[a-z][\w-]*\b[^>]*>/iu;
const SINGLE_HTML_TAG = /^<(\/?)([a-z][\w-]*)\b([^>]*)>$/iu;
/** Elements a body's HTML may carry. Any other tag, like `<think>`, is text its author wrote. */
const HTML_ELEMENTS = new Set(
	'a abbr b bdi bdo blockquote br caption center cite code dd del details dfn div dl dt em figcaption figure font h1 h2 h3 h4 h5 h6 hr i img ins kbd li mark ol p picture pre q s samp small source span strike strong sub summary sup table tbody td tfoot th thead tr u ul var video wbr'.split(
		' ',
	),
);
/** Inline tags Markdown leaves as separate nodes around their content, and the node each makes of it. */
const PHRASING_TAGS: Record<string, (children: PhrasingContent[], open: string) => PhrasingContent[]> = {
	sup: (children) => [{ type: 'superscript', children }],
	sub: (children) => [{ type: 'subscript', children }],
	b: (children) => [{ type: 'strong', children }],
	strong: (children) => [{ type: 'strong', children }],
	i: (children) => [{ type: 'emphasis', children }],
	em: (children) => [{ type: 'emphasis', children }],
	del: (children) => [{ type: 'delete', children }],
	s: (children) => [{ type: 'delete', children }],
	strike: (children) => [{ type: 'delete', children }],
	a: (children, open) => {
		const url = /\bhref\s*=\s*["']?([^"'\s>]+)/iu.exec(open)?.[1];
		return url ? [{ type: 'link', url, children }] : children;
	},
};

const isAuthorText = (html: string) => [...html.matchAll(HTML_TAG)].some(([, name]) => !HTML_ELEMENTS.has(name!.toLowerCase()));

function phrasingWithoutHtml(children: PhrasingContent[]): PhrasingContent[] {
	const root: PhrasingContent[] = [];
	const open: { name: string; tag: string; children: PhrasingContent[] }[] = [];
	const current = () => open.at(-1)?.children ?? root;
	const close = (index: number) => {
		const [frame, ...inner] = open.splice(index);
		const content = [...frame!.children, ...inner.flatMap((unclosed) => unclosed.children)];
		current().push(...(PHRASING_TAGS[frame!.name]?.(content, frame!.tag) ?? content));
	};
	for (const node of children) {
		if (node.type !== 'html') {
			if ('children' in node) node.children = phrasingWithoutHtml(node.children as PhrasingContent[]) as never;
			current().push(node);
			continue;
		}
		const value = node.value.trim();
		if (HTML_COMMENT.test(value)) continue;
		if (isAuthorText(value) || !HAS_HTML_TAG.test(value)) {
			current().push({ type: 'text', value: node.value });
			continue;
		}
		const tag = SINGLE_HTML_TAG.exec(value);
		if (!tag) {
			const blocks = htmlToMdast(value).children;
			current().push(...blocks.flatMap((block) => (block.type === 'paragraph' ? block.children : [])));
			continue;
		}
		const [, closing, rawName, attributes] = tag;
		const name = rawName!.toLowerCase();
		if (name === 'br') current().push({ type: 'break' });
		else if (name === 'img') {
			const blocks = htmlToMdast(value).children;
			current().push(...blocks.flatMap((block) => (block.type === 'paragraph' ? block.children : [])));
		} else if (!closing && !attributes!.trim().endsWith('/')) open.push({ name, tag: value, children: [] });
		else if (closing) {
			const index = open.map((frame) => frame.name).lastIndexOf(name);
			if (index >= 0) close(index);
		}
	}
	while (open.length) close(open.length - 1);
	return root;
}

function flowWithoutHtml(children: Nodes[]): Nodes[] {
	const flow: Nodes[] = [];
	for (let index = 0; index < children.length; index++) {
		const node = children[index]!;
		if (node.type !== 'html') {
			if (node.type === 'paragraph' || node.type === 'heading' || node.type === 'tableCell')
				node.children = phrasingWithoutHtml(node.children);
			else if ('children' in node) node.children = flowWithoutHtml(node.children) as never;
			flow.push(node);
			continue;
		}
		const value = node.value.trim();
		if (HTML_COMMENT.test(value)) continue;
		if (isAuthorText(value) || !HAS_HTML_TAG.test(value)) {
			flow.push({ type: 'paragraph', children: [{ type: 'text', value: node.value }] });
			continue;
		}
		// A figure's tags are nodes of their own around its Markdown media and caption: read the run as one HTML figure.
		const end = /^<figure\b/iu.test(value)
			? children.findIndex((candidate, at) => at >= index && candidate.type === 'html' && /<\/figure>/iu.test(candidate.value))
			: index;
		const html = children
			.slice(index, end < 0 ? index + 1 : end + 1)
			.map((part) =>
				part.type === 'html'
					? part.value
					: toHtml(toHast(part, { handlers: TO_HAST_HANDLERS, allowDangerousHtml: true }), { allowDangerousHtml: true }),
			)
			.join('\n');
		flow.push(...htmlToMdast(html, { handlers: { figure: captionedFigure } }).children);
		if (end > index) index = end;
	}
	return flow;
}

/**
 * Replaces the raw HTML Markdown left in `tree` with the nodes it means: a figure's tags and the media between them
 * become a `container`, inline tags their phrasing, comments nothing, and a tag HTML does not define (`<think>`) the
 * text its author wrote.
 */
export function withoutRawHtml(tree: Root): Root {
	tree.children = flowWithoutHtml(tree.children) as Root['children'];
	withoutPositions(tree);
	return tree;
}

/** A body keeps no source positions: they describe the HTML or Markdown it was read from, not the tree. */
export function withoutPositions(node: Nodes): void {
	delete node.position;
	if ('children' in node) for (const child of node.children) withoutPositions(child);
}

// A Resource body or translation as stored: its tree, built by an adapter.

/** A body an adapter built as a tree, as stored: no positions, and adjacent citations as one `citeGroup`. */
export function resourceBody(tree: Root): Root {
	withoutPositions(tree);
	groupCites(tree);
	return tree;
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
