// A Resource body's tree, and Core's one Markdown dialect (math, GFM, CJK-friendly emphasis): the Markdown a stored
// tree is written out as for search, enrichment and LLM reads, and the parser for sources that arrive as Markdown.
import { decodeNamedCharacterReference } from 'decode-named-character-reference';
import type { Element, ElementContent, Nodes as HastNodes } from 'hast';
import { fromHtml } from 'hast-util-from-html';
import { raw } from 'hast-util-raw';
import { toHtml } from 'hast-util-to-html';
import { type Handle, type Options as ToMdastOptions, toMdast } from 'hast-util-to-mdast';
import { toText } from 'hast-util-to-text';
import { h } from 'hastscript';
import type {
	BlockContent,
	FootnoteReference,
	Heading,
	Image,
	Link,
	Node,
	Nodes,
	Paragraph,
	Parent,
	Parents,
	PhrasingContent,
	Root,
	Table,
	TableCell,
	TableRow,
} from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown, gfmToMarkdown } from 'mdast-util-gfm';
import { gfmTableToMarkdown } from 'mdast-util-gfm-table';
import { type InlineMath, mathFromMarkdown, mathToMarkdown } from 'mdast-util-math';
import { type Handler as ToHastHandler, type Options as ToHastOptions, toHast } from 'mdast-util-to-hast';
import { toMarkdown } from 'mdast-util-to-markdown';
import { cjkFriendlyToMarkdown } from 'mdast-util-to-markdown-cjk-friendly';
import { cjkFriendlyGfmStrikethroughToMarkdown } from 'mdast-util-to-markdown-cjk-friendly-gfm-strikethrough';
import { toString } from 'mdast-util-to-string';
import { cjkFriendlyExtension } from 'micromark-extension-cjk-friendly';
import { gfmStrikethroughCjkFriendly } from 'micromark-extension-cjk-friendly-gfm-strikethrough';
import { gfm } from 'micromark-extension-gfm';
import { math } from 'micromark-extension-math';
import { visit } from 'unist-util-visit';
import { storedBlockId } from './block-ids';
import { isHostedImageUrl } from './image-mapping';

/*
 * A Resource body is this mdast tree. Beyond mdast and its GFM, math and footnote
 * extensions, citations, captioned figures and tables, and super- and subscripts use MyST's node
 * names and fields (https://mystmd.org/spec), and table cells take MyST's spans. An `embed` is the body's own, and so is
 * a `bibliography`: where a paper's list of references stands, whose entries are `resource_content.bibliography`. A body holds no
 * raw HTML, and its nodes no `data`; a stored body's blocks each carry their `id` (`block-ids.ts`), which is no
 * part of the text and so of no Markdown written from it.
 */
declare module 'mdast' {
	interface RootContentMap {
		bibliography: Bibliography;
		cite: Cite;
		citeGroup: CiteGroup;
		container: Container;
		caption: Caption;
		embed: Embed;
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
		embed: Embed;
	}
	interface Image {
		/** Where Core hosts a copy of the picture at `url`; a reader loads this one, and `url` stays what the picture is. */
		hosted?: string;
		/** The picture's size in pixels, so a reader holds its place before it loads. */
		width?: number;
		height?: number;
	}
	interface TableCell {
		/** Whether the cell heads its column or row. A table has no header row of its own: its cells say. */
		header: boolean;
		colspan?: number;
		rowspan?: number;
	}
}

/** Where the body's bibliography stands. It holds no entry: a reader lists them there, and Markdown writes nothing. */
interface Bibliography extends Node {
	type: 'bibliography';
}

/** A citation of the body's `resource_references` row whose ordinal is `identifier`. */
export interface Cite extends Node {
	type: 'cite';
	kind?: 'parenthetical';
	identifier: string;
	label: string;
	/** The number the paper prints for it, when that is not the ordinal. */
	enumerator?: string;
}

/** Adjacent citations, `[19–21, 23]`. */
interface CiteGroup extends Parent {
	type: 'citeGroup';
	kind?: 'parenthetical';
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

/**
 * A post or a video the body embeds where its page showed a player or a quoted post: a Resource of its own, named by
 * its canonical URL, with the title the page gave it. The body says what is embedded; a reader decides how it looks.
 */
export interface Embed extends Node {
	type: 'embed';
	url: string;
	title?: string;
}

/** An embed where only words can go, and as the Markdown agents read: a link to it. */
const embedLink = (embed: Embed): Link => ({ type: 'link', url: embed.url, children: [{ type: 'text', value: embed.title ?? embed.url }] });

/** A block whose children are prose: what a translation replaces, the rest of its tree being its original's. */
export type ProseBlock = Heading | Paragraph | TableCell;

export function isProseBlock(node: Nodes): node is ProseBlock {
	return node.type === 'heading' || node.type === 'paragraph' || node.type === 'tableCell';
}

/**
 * Each prose block of `source` with the block in the same place in `translated`. A translation is its source's tree
 * with the prose replaced, so the two share a shape; null where they do not (a translation of an earlier version of
 * the source), which leaves the translation to read on its own.
 */
export function alignProseBlocks(source: Root, translated: Root): [ProseBlock, ProseBlock][] | null {
	const pairs: [ProseBlock, ProseBlock][] = [];
	const walk = (from: Nodes, to: Nodes): boolean => {
		if (from.type !== to.type) return false;
		if (isProseBlock(from)) {
			pairs.push([from, to as ProseBlock]);
			return true;
		}
		if (!('children' in from)) return true;
		const children = (to as Parent).children;
		return from.children.length === children.length && from.children.every((child, index) => walk(child, children[index] as Nodes));
	};
	return walk(source, translated) ? pairs : null;
}

const CJK_MARKDOWN = cjkFriendlyToMarkdown();

/** Collapse each whitespace run to one space and trim the ends. */
export function cleanText(value: string | null | undefined): string {
	return (value ?? '').replace(/\s+/gu, ' ').trim();
}

/**
 * Text with its HTML character references read: a headline taken from a page's metadata keeps them (`India&#8217;s`),
 * since nothing parsed it as HTML. A reference HTML does not define stays as written.
 */
export function decodeCharacterReferences(text: string): string {
	return text.replace(/&(#x[\da-f]+|#\d+|[a-z][a-z\d]*);/giu, (reference, code: string) => {
		if (!code.startsWith('#')) return decodeNamedCharacterReference(code) || reference;
		const point = code[1]?.toLowerCase() === 'x' ? Number.parseInt(code.slice(2), 16) : Number.parseInt(code.slice(1), 10);
		return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : reference;
	});
}

/** A Markdown table's first row is its header, which its cells say, as every table's do. */
function withMarkdownHeaders(tree: Nodes): void {
	visit(tree, 'table', (table) => {
		for (const [index, row] of table.children.entries()) for (const cell of row.children) cell.header ??= index === 0;
	});
}

/** Markdown as a body's tree: no raw HTML and no source positions. */
export function parseMarkdown(markdown: string): Root {
	const tree = fromMarkdown(markdown, {
		extensions: [math(), gfm(), cjkFriendlyExtension(), gfmStrikethroughCjkFriendly()],
		mdastExtensions: [mathFromMarkdown(), ...gfmFromMarkdown()],
	});
	withMarkdownHeaders(tree);
	return withoutRawHtml(tree);
}

const FLOW_PARENTS: ReadonlySet<string> = new Set([
	'list',
	'listItem',
	'blockquote',
	'container',
	'caption',
	'footnoteDefinition',
	'table',
	'tableRow',
	'tableCell',
]);

/** A cell's content as the phrasing a cell holds: each block after the first starts on a new line. */
function cellPhrasing(content: readonly Nodes[]): PhrasingContent[] {
	const lines: PhrasingContent[][] = [];
	let open = false;
	const line = (children: PhrasingContent[]) => {
		lines.push(children);
		open = false;
	};
	const add = (node: Nodes) => {
		if (node.type === 'paragraph' || node.type === 'heading') line([...node.children]);
		else if (node.type === 'math') line([{ type: 'inlineMath', value: node.value }]);
		else if (node.type === 'code') line([{ type: 'inlineCode', value: node.value }]);
		else if (FLOW_PARENTS.has(node.type)) {
			open = false;
			for (const child of (node as Parent).children as Nodes[]) add(child);
			open = false;
		} else if (node.type !== 'thematicBreak' && node.type !== 'definition') {
			if (!open) line([]);
			lines.at(-1)!.push(node as PhrasingContent);
			open = true;
		}
	};
	for (const node of content) add(node);
	return lines
		.map((children) => {
			const first = children[0];
			if (first?.type === 'text') children[0] = { ...first, value: first.value.trimStart() };
			const last = children.at(-1);
			if (last?.type === 'text') children[children.length - 1] = { ...last, value: last.value.trimEnd() };
			return children.filter((child) => child.type !== 'text' || child.value);
		})
		.filter((children) => children.length)
		.flatMap((children, index) => (index ? [{ type: 'break' as const }, ...children] : children));
}

/** A cell as its source describes it: whether it heads, what it spans, and the blocks it holds. */
type TableCellSource = Readonly<{ header: boolean; colspan?: number; rowspan?: number; content: readonly Nodes[] }>;

/** A table of these rows. The one way a table is built, so every source's tables have one shape. */
function tableOf(rows: readonly (readonly TableCellSource[])[]): Table {
	return {
		type: 'table',
		children: rows.map((cells) => ({
			type: 'tableRow',
			children: cells.map(({ header, colspan = 1, rowspan = 1, content }) => ({
				type: 'tableCell',
				header,
				...(colspan > 1 ? { colspan } : {}),
				...(rowspan > 1 ? { rowspan } : {}),
				children: cellPhrasing(content),
			})),
		})),
	};
}

const GFM_TRANSFORMS = gfmFromMarkdown().flatMap((extension) => extension.transforms ?? []);
const GFM_TO_MARKDOWN = gfmToMarkdown({ tablePipeAlign: false });
const MATH_TO_MARKDOWN = mathToMarkdown();
const inlineMath = MATH_TO_MARKDOWN.handlers!.inlineMath!;
const gfmTable = gfmTableToMarkdown({ tablePipeAlign: false }).handlers!.table!;

const citeText = (cite: Cite) => cite.enumerator ?? cite.label;

const headsEvery = (row: TableRow | undefined) => !!row?.children.length && row.children.every((cell) => cell.header);

/**
 * Markdown cannot span cells or break a line in one, and only its first row heads: a table with spans, line breaks,
 * or header cells anywhere but a whole first row is written as HTML.
 */
function needsHtmlTable(table: Table): boolean {
	const [first] = table.children;
	return (
		(!headsEvery(first) && !!first?.children.some((cell) => cell.header)) ||
		table.children.some((row, index) =>
			row.children.some(
				(cell) =>
					(cell.colspan ?? 1) > 1 ||
					(cell.rowspan ?? 1) > 1 ||
					(cell.header && index > 0) ||
					cell.children.some((child) => child.type === 'break'),
			),
		)
	);
}

/** A table as Markdown writes one: a table without a header row gets the empty one Markdown requires. */
function markdownTable(table: Table): Table {
	const [first] = table.children;
	if (!first || headsEvery(first)) return table;
	const columns = Math.max(...table.children.map((row) => row.children.length));
	const header: TableRow = {
		type: 'tableRow',
		children: Array.from({ length: columns }, () => ({ type: 'tableCell', header: true, children: [] })),
	};
	return { ...table, children: [header, ...table.children] };
}

/**
 * How the nodes HTML has no element for become HTML, for the parts of a body's Markdown written as HTML: the body's
 * own, and a formula and a footnote mark as the Markdown that says them.
 */
const TO_HAST_HANDLERS: NonNullable<ToHastOptions['handlers']> = {
	inlineMath: (_state, node: InlineMath) => ({ type: 'text', value: `$${node.value}$` }),
	footnoteReference: (_state, node: FootnoteReference) => ({ type: 'text', value: `[^${node.label ?? node.identifier}]` }),
	cite: (_state, node: Cite) => ({ type: 'text', value: `[${citeText(node)}]` }),
	citeGroup: (_state, node: CiteGroup) => ({ type: 'text', value: `[${node.children.map(citeText).join(', ')}]` }),
	superscript: (state, node: Superscript) => h('sup', state.all(node)),
	subscript: (state, node: Subscript) => h('sub', state.all(node)),
	embed: (state, node: Embed) => h('p', state.all({ type: 'paragraph', children: [embedLink(node)] })),
};

function htmlTable(table: Table): string {
	const phrasing = (children: PhrasingContent[]): ElementContent[] =>
		(toHast({ type: 'paragraph', children }, { handlers: TO_HAST_HANDLERS }) as Element).children;
	const rows = table.children.map((row) =>
		h(
			'tr',
			row.children.map((cell) => h(cell.header ? 'th' : 'td', { colSpan: cell.colspan, rowSpan: cell.rowspan }, phrasing(cell.children))),
		),
	);
	return toHtml(h('table', [h('tbody', rows)]));
}

/** Bare URLs and emails in `tree`'s text become links in place, as GFM reads them from Markdown; links stay as they are. */
export function autolinkLiterals(tree: Nodes): void {
	for (const transform of GFM_TRANSFORMS) transform(tree as Root);
}

/**
 * `tree` as Markdown, leaving it as it is. A bare URL in its text is escaped to `https\://`, so a body has its own
 * linked already (`resourceBody`).
 */
export function stringifyMarkdown(tree: Nodes): string {
	return toMarkdown(tree, {
		bullet: '-',
		extensions: [MATH_TO_MARKDOWN, GFM_TO_MARKDOWN, CJK_MARKDOWN, cjkFriendlyGfmStrikethroughToMarkdown()],
		// Nothing is written for a bibliography, so no blank line sets it apart.
		join: [(left, right) => (left.type === 'bibliography' || right.type === 'bibliography' ? 0 : undefined)],
		handlers: {
			bibliography: () => '',
			cite: (node: Cite) => `[${citeText(node)}]`,
			citeGroup: (node: CiteGroup) => `[${node.children.map(citeText).join(', ')}]`,
			container: (node: Container, _parent, state, info) => state.containerFlow(node, info),
			caption: (node: Caption, _parent, state, info) => state.containerFlow(node, info),
			embed: (node: Embed, parent, state, info) => state.handle(embedLink(node), parent, state, info),
			// A table's row is one line and its cells end at a pipe, which a formula cannot escape: in a cell, a formula's
			// line ends are the spaces TeX reads them as, and its bars are written `\vert`, which draws the same bar.
			inlineMath: (node: InlineMath, parent, state, info) => {
				const written = inlineMath(node, parent, state, info);
				if (!state.stack.includes('tableCell')) return written;
				return written.replace(/\s*\n\s*/gu, ' ').replace(/(\\.)|\|/gsu, (_bar, escaped?: string) => escaped ?? '\\vert ');
			},
			superscript: (node: Superscript, _parent, state, info) =>
				`<sup>${state.containerPhrasing(node, { ...info, before: '>', after: '<' })}</sup>`,
			subscript: (node: Subscript, _parent, state, info) =>
				`<sub>${state.containerPhrasing(node, { ...info, before: '>', after: '<' })}</sub>`,
			table: (node: Table, parent, state, info) =>
				needsHtmlTable(node) ? htmlTable(node) : gfmTable(markdownTable(node), parent, state, info),
		},
	}).trim();
}

/**
 * Unwrap carried custom inline nodes, collapse bold inside bold / italics inside italics (editors leave
 * `<strong><strong>…` runs whose Markdown alternates markers), and strip parser positions and `data` in one walk.
 */
function normalizeHastMdast(node: Parents, open: ReadonlySet<'strong' | 'emphasis'> = new Set()): void {
	delete node.position;
	delete node.data;
	node.children = (node.children as Nodes[]).flatMap((rawChild): Nodes[] => {
		const child = (rawChild.type === 'footnoteReference' && (rawChild as Partial<Carrier>).data?.carried) || rawChild;
		if (child.type === 'strong' || child.type === 'emphasis') {
			const nested = open.has(child.type);
			normalizeHastMdast(child, nested ? open : new Set([...open, child.type]));
			return nested ? child.children : [child];
		}
		if ('children' in child) normalizeHastMdast(child, open);
		else {
			delete child.position;
			delete child.data;
		}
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

type Carrier = FootnoteReference & { data: { carried: PhrasingContent } };

/**
 * One of the body's own inline nodes, as an HTML handler returns it. The converter keeps a sentence together only
 * across the phrasing mdast defines, so in a list item or a caption a `superscript` or `cite` would break its sentence
 * into blocks: it crosses as a footnote reference carrying it, which `htmlToMdast` puts back.
 */
export function carried(node: PhrasingContent): FootnoteReference {
	const carrier: Carrier = { type: 'footnoteReference', identifier: '', data: { carried: node } };
	return carrier;
}

/** A table's rows in reading order, with whether each is in its `<thead>`; a nested table's rows are its own. */
function tableRowElements(node: Element, head = false): { row: Element; head: boolean }[] {
	return node.children.flatMap((child) => {
		if (child.type !== 'element' || child.tagName === 'table') return [];
		return child.tagName === 'tr' ? [{ row: child, head }] : tableRowElements(child, head || child.tagName === 'thead');
	});
}

/**
 * An HTML table as the body's: each cell says whether it heads and what it spans, and holds its blocks as lines; a
 * `<caption>` makes it a captioned `container`. The stock conversion writes for Markdown instead, padding spans with
 * empty cells, inventing a header row and dropping the caption.
 */
const htmlTableHandle: Handle = (state, node) => {
	// A table inside a cell is that cell's text.
	if (state.inTable) return { type: 'text', value: toText(node) };
	state.inTable = true;
	const rowElements = tableRowElements(node);
	const rows = rowElements.map(({ row, head }) =>
		row.children.flatMap((cell): TableCellSource[] =>
			cell.type === 'element' && (cell.tagName === 'th' || cell.tagName === 'td')
				? [
						{
							header: head || cell.tagName === 'th',
							colspan: Number(cell.properties.colSpan) || 1,
							rowspan: Number(cell.properties.rowSpan) || 1,
							content: state.all(cell) as Nodes[],
						},
					]
				: [],
		),
	);
	const caption = node.children.find((child) => child.type === 'element' && child.tagName === 'caption');
	const title = caption?.type === 'element' && toText(caption).trim() ? (state.toFlow(state.all(caption)) as BlockContent[]) : [];
	state.inTable = false;
	const table = tableOf(rows.filter((cells) => cells.length));
	if (!table.children.length) return undefined;
	const align = (rowElements[0]?.row.children ?? []).flatMap((cell) => {
		if (cell.type !== 'element' || (cell.tagName !== 'th' && cell.tagName !== 'td')) return [];
		const value = String(cell.properties.align ?? '');
		return Array.from({ length: Number(cell.properties.colSpan) || 1 }, () =>
			value === 'left' || value === 'right' || value === 'center' ? value : null,
		);
	});
	if (align.some(Boolean)) table.align = align;
	if (!title.length) return table;
	const container: Container = { type: 'container', kind: 'table', children: [table, { type: 'caption', children: title }] };
	return container as unknown as ReturnType<Handle>;
};

/** A hast tree as mdast. HTML comments are invisible implementation metadata, never content. */
function hastToMdast(hast: HastNodes, options: ToMdastOptions = {}): Root {
	const tree = toMdast(hast, {
		...options,
		handlers: {
			sup: (state, node) => carried({ type: 'superscript', children: state.all(node) as PhrasingContent[] }),
			sub: (state, node) => carried({ type: 'subscript', children: state.all(node) as PhrasingContent[] }),
			table: htmlTableHandle,
			// Defuddle reduces every site's rendered math (KaTeX, MathJax) to MathML carrying its TeX.
			math(_state, node) {
				const tex = String(node.properties.dataLatex ?? '').trim();
				if (!tex) return undefined;
				return node.properties.display === 'block' ? { type: 'math', value: tex } : { type: 'inlineMath', value: tex };
			},
			...options.handlers,
		},
		nodeHandlers: { comment() {}, ...options.nodeHandlers },
	}) as Root;
	normalizeHastMdast(tree);
	return tree;
}

/** An HTML fragment as mdast. */
export function htmlToMdast(html: string, options: ToMdastOptions = {}): Root {
	return hastToMdast(fromHtml(html, { fragment: true }), options);
}

const HTML_TAG = /<\/?([a-z][\w-]*)\b[^>]*>/giu;
/** Elements a body's HTML may carry. Any other tag, like `<think>`, is text its author wrote. */
const HTML_ELEMENTS = new Set(
	'a abbr b bdi bdo blockquote br caption center cite code dd del details dfn div dl dt em figcaption figure font h1 h2 h3 h4 h5 h6 hr i img ins kbd li mark ol p picture pre q s samp small source span strike strong sub summary sup table tbody td tfoot th thead tr u ul var video wbr'.split(
		' ',
	),
);

/**
 * Nodes that hold raw HTML, as mdast without it: the HTML is parsed where it stands among them, so a tag Markdown
 * split from its content is paired with it again, and a tag HTML does not define stays the text its author wrote.
 * Nodes HTML cannot carry (math, footnote references, citations) cross as placeholders and come back as they were.
 */
function withHtmlParsed(nodes: Nodes[], options: ToMdastOptions = {}): Root {
	const kept: PhrasingContent[] = [];
	// The placeholder holds a character: around an empty element the spaces on its two sides would collapse into one.
	const keep: ToHastHandler = (_state, node) => h('data', { value: String(kept.push(node) - 1) }, '​');
	const hast = toHast(
		{ type: 'root', children: nodes as Root['children'] },
		{ handlers: { ...TO_HAST_HANDLERS, inlineMath: keep, footnoteReference: keep, cite: keep, citeGroup: keep }, allowDangerousHtml: true },
	);
	visit(hast, 'raw', (html) => {
		html.value = html.value.replace(HTML_TAG, (tag, name: string) =>
			HTML_ELEMENTS.has(name.toLowerCase()) ? tag : tag.replace('<', '&lt;'),
		);
	});
	return hastToMdast(raw(hast), {
		...options,
		handlers: { ...options.handlers, data: (_state, node) => carried(kept[Number(node.properties.value)]!) },
	});
}

const hasHtml = (nodes: readonly Nodes[]): boolean =>
	nodes.some((node) => node.type === 'html' || ('children' in node && hasHtml(node.children)));

/** Phrasing with raw HTML in it. */
function phrasingWithoutHtml(children: PhrasingContent[]): PhrasingContent[] {
	if (!hasHtml(children)) return children;
	return withHtmlParsed([{ type: 'paragraph', children }]).children.flatMap((block) => (block.type === 'paragraph' ? block.children : []));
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
		// A figure's tags are nodes of their own around its Markdown media and caption: read the run as one HTML figure.
		const end = /^\s*<figure\b/iu.test(node.value)
			? children.findIndex((candidate, at) => at >= index && candidate.type === 'html' && /<\/figure>/iu.test(candidate.value))
			: index;
		const run = children.slice(index, end < 0 ? index + 1 : end + 1);
		flow.push(...withHtmlParsed(run, { handlers: { figure: captionedFigure } }).children);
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
	withoutSourceData(tree);
	return tree;
}

/**
 * A body keeps neither source positions, which describe the HTML or Markdown it was read from, nor a parser's hints
 * for rendering a node (a formula's `hName` and `hChildren`), which repeat the node.
 */
function withoutSourceData(tree: Nodes): void {
	visit(tree, (node) => {
		delete node.position;
		delete node.data;
	});
}

// A Resource body or translation as stored: its tree, built by an adapter.

/** Where a link may lead and what an image may load; a URL without a scheme is relative to its page. */
const LINK_SCHEMES = new Set(['http', 'https', 'mailto']);
const IMAGE_SCHEMES = new Set(['http', 'https']);

function allowedUrl(url: string, schemes: ReadonlySet<string>): boolean {
	// A browser reads a scheme through the whitespace and control characters written into it.
	const written = [...url].filter((character) => character > ' ').join('');
	const colon = written.indexOf(':');
	const path = written.search(/[/?#]/u);
	return colon < 0 || (path >= 0 && path < colon) || schemes.has(written.slice(0, colon).toLowerCase());
}

/**
 * A body's links and images are a page's own, and a page may write one that runs script where it is opened
 * (`javascript:`) or carries its bytes (`data:`). A link that leads anywhere else than the web or a mailbox stays as
 * its words, and an image from anywhere else than the web is left out, so a body is safe wherever it is shown.
 */
/** A picture's hosted copy is one of Core's, and its size a pair of whole pixels; anything else written there is dropped. */
function safeImage(image: Image): Image {
	if (image.hosted !== undefined && !(typeof image.hosted === 'string' && isHostedImageUrl(image.hosted))) delete image.hosted;
	const sized = [image.width, image.height].every((side) => Number.isSafeInteger(side) && (side as number) > 0);
	if (!sized) {
		delete image.width;
		delete image.height;
	}
	return image;
}

function withSafeUrls(node: Parents): void {
	node.children = (node.children as Nodes[]).flatMap((child): Nodes[] => {
		if (child.type === 'link') withSafeUrls(child);
		if (child.type === 'link') return allowedUrl(child.url, LINK_SCHEMES) ? [child] : child.children;
		if (child.type === 'definition') return allowedUrl(child.url, LINK_SCHEMES) ? [child] : [];
		if (child.type === 'image') return allowedUrl(child.url, IMAGE_SCHEMES) ? [safeImage(child)] : [];
		if (child.type === 'embed') return allowedUrl(child.url, LINK_SCHEMES) ? [child] : [];
		if (!('children' in child)) return [child];
		const held = child.children.length;
		withSafeUrls(child);
		// A paragraph that was only such an image has nothing left to say.
		return child.type === 'paragraph' && held && !child.children.length ? [] : [child];
	}) as typeof node.children;
}

/**
 * `tree` as a body may be shown: without what a parser left on its nodes, which a renderer would take for the
 * element to draw, and with only links and images of the web. A stored body is already so; a reader applies it again
 * to whatever tree it is handed.
 */
export function safeBody(tree: Root): Root {
	withoutSourceData(tree);
	withSafeUrls(tree);
	return tree;
}

/**
 * A body an adapter built as a tree, as stored: safe to show, adjacent citations as one `citeGroup`, and bare URLs
 * as links.
 */
export function resourceBody(tree: Root): Root {
	safeBody(tree);
	groupCites(tree);
	autolinkLiterals(tree);
	return tree;
}

/** Plain text as a body: one paragraph per blank-line-separated block, its single line breaks kept as written. */
export function plainTextTree(text: string): Root {
	return paragraphsTree(text.split(/\n\s*\n/).map((block) => block.trim()));
}

/**
 * A transcript as a body holds it: a paragraph per line and a heading per chapter, each also saying when it starts
 * (`start`, in seconds), and a line whether a new speaker begins it (`turn`). Like a block's ID, neither is part of
 * its text.
 */
type Timed = { start: number; turn?: true };

/** One of a transcript's blocks, in the body's order, with its block's ID. */
export type TranscriptBlock = Readonly<{ block: string | null; startTime: number; text: string }> &
	(Readonly<{ kind: 'chapter' }> | Readonly<{ kind: 'line'; speakerTurn: boolean }>);

/**
 * A transcript as a body: one paragraph per line, so a highlight, a reference or a translation names one line, and each
 * chapter's title as a heading before the first line at or after its start (a chapter no line reaches closes the body).
 */
export function transcriptTree(
	lines: readonly Readonly<{ text: string; startTime: number; speakerTurn: boolean }>[],
	chapters: readonly Readonly<{ title: string; startTime: number }>[],
): Root {
	const blocks: ((Paragraph | Heading) & Timed)[] = [];
	const titled = chapters.filter(({ title }) => title);
	let next = 0;
	const headingsUpTo = (time: number) => {
		for (; next < titled.length && titled[next]!.startTime <= time; next++) {
			const { title, startTime } = titled[next]!;
			blocks.push({ type: 'heading', depth: 2, start: startTime, children: [{ type: 'text', value: title }] });
		}
	};
	for (const { text, startTime, speakerTurn } of lines) {
		if (!text) continue;
		headingsUpTo(startTime);
		blocks.push({
			type: 'paragraph',
			start: startTime,
			...(speakerTurn ? { turn: true as const } : {}),
			children: [{ type: 'text', value: text }],
		});
	}
	headingsUpTo(Infinity);
	return { type: 'root', children: blocks };
}

/** A body's transcript, in order; none for a body that is no transcript. */
export function transcriptOf(tree: Root): TranscriptBlock[] {
	return tree.children.flatMap((node): TranscriptBlock[] => {
		const { start, turn } = node as Partial<Timed>;
		if ((node.type !== 'paragraph' && node.type !== 'heading') || typeof start !== 'number') return [];
		const id = storedBlockId(node);
		const block = id === undefined ? null : String(id);
		return node.type === 'heading'
			? [{ kind: 'chapter', block, startTime: start, text: toString(node) }]
			: [{ kind: 'line', block, startTime: start, speakerTurn: turn === true, text: toString(node) }];
	});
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

const EXCERPT_MAX_CHARS = 280;

/** Clips plain prose to at most `maxChars`, without splitting a trailing Latin word. */
export function clipExcerpt(text: string | null | undefined, maxChars = EXCERPT_MAX_CHARS): string | null {
	const cleaned = cleanText(text);
	if (!cleaned) return null;
	if (cleaned.length <= maxChars) return cleaned;
	const slice = cleaned.slice(0, maxChars);
	const trimmed = /[\p{Script=Latin}\p{Nd}]$/u.test(slice) ? slice.replace(/\s+\S*$/, '') || slice : slice;
	return `${trimmed.replace(/[\s,;:—–-]+$/, '')}…`;
}

/** Opening plain prose of a body tree, skipping headings, figures, embeds and code blocks. */
export function excerptOf(tree: Root, maxChars = EXCERPT_MAX_CHARS): string | null {
	const parts: string[] = [];
	let length = 0;
	for (const block of tree.children) {
		if (block.type !== 'paragraph' && block.type !== 'blockquote') continue;
		const text = cleanText(toString(block, { includeImageAlt: false }));
		if (!text) continue;
		parts.push(text);
		length += text.length + 1;
		if (length > maxChars) break;
	}
	return clipExcerpt(parts.length ? parts.join(' ') : toString(tree, { includeImageAlt: false }), maxChars);
}
