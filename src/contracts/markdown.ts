// Core's one Markdown dialect (frontmatter, math, GFM, CJK-friendly emphasis): the Markdown written beside every
// stored tree for search, enrichment and LLM reads, and the parser for sources that arrive as Markdown.
import type { Element, ElementContent } from 'hast';
import { fromHtml } from 'hast-util-from-html';
import { toHtml } from 'hast-util-to-html';
import { type Handle, type Options as ToMdastOptions, toMdast } from 'hast-util-to-mdast';
import { toText } from 'hast-util-to-text';
import type { BlockContent, Image, Node, Nodes, Parent, Parents, PhrasingContent, Root, Table } from 'mdast';
import { fromMarkdown, type Options as FromMarkdownOptions } from 'mdast-util-from-markdown';
import { frontmatterFromMarkdown, frontmatterToMarkdown } from 'mdast-util-frontmatter';
import { gfmFromMarkdown, gfmToMarkdown } from 'mdast-util-gfm';
import { mathFromMarkdown, mathToMarkdown } from 'mdast-util-math';
import { toHast } from 'mdast-util-to-hast';
import { toMarkdown } from 'mdast-util-to-markdown';
import { cjkFriendlyToMarkdown } from 'mdast-util-to-markdown-cjk-friendly';
import { cjkFriendlyGfmStrikethroughToMarkdown } from 'mdast-util-to-markdown-cjk-friendly-gfm-strikethrough';
import { cjkFriendlyExtension } from 'micromark-extension-cjk-friendly';
import { gfmStrikethroughCjkFriendly } from 'micromark-extension-cjk-friendly-gfm-strikethrough';
import { frontmatter } from 'micromark-extension-frontmatter';
import { gfm } from 'micromark-extension-gfm';
import { math } from 'micromark-extension-math';

/*
 * A Resource body is this mdast tree. Beyond mdast and its GFM, math, footnote and frontmatter
 * extensions, citations and captioned figures and tables use MyST's node names and fields
 * (https://mystmd.org/spec), and table cells take MyST's spans. What neither defines (where a
 * figure was cropped from its PDF) goes in a node's `data`.
 */
declare module 'mdast' {
	interface RootContentMap {
		toml: Literal & { type: 'toml' };
		cite: Cite;
		citeGroup: CiteGroup;
		container: Container;
		caption: Caption;
	}
	interface PhrasingContentMap {
		cite: Cite;
		citeGroup: CiteGroup;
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

const FRONTMATTER_PRESETS: Array<'toml' | 'yaml'> = ['yaml', 'toml'];
const CJK_MARKDOWN = cjkFriendlyToMarkdown();

/** Collapse each whitespace run to one space and trim the ends. */
export function cleanText(value: string | null | undefined): string {
	return (value ?? '').replace(/\s+/gu, ' ').trim();
}

/** Parse Markdown; `extensions` may only narrow the dialect (e.g. disable raw HTML). */
export function parseMarkdown(markdown: string, extensions: NonNullable<FromMarkdownOptions['extensions']> = []): Root {
	return fromMarkdown(markdown, {
		extensions: [frontmatter(FRONTMATTER_PRESETS), math(), gfm(), cjkFriendlyExtension(), gfmStrikethroughCjkFriendly(), ...extensions],
		mdastExtensions: [frontmatterFromMarkdown(FRONTMATTER_PRESETS), mathFromMarkdown(), ...gfmFromMarkdown()],
	});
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

function htmlTable(table: Table): string {
	const phrasing = (children: PhrasingContent[]): ElementContent[] => {
		const paragraph = toHast(
			{ type: 'paragraph', children },
			{
				handlers: {
					cite: (_state, node: Cite) => ({ type: 'text', value: `[${citeText(node)}]` }),
					citeGroup: (_state, node: CiteGroup) => ({ type: 'text', value: `[${node.children.map(citeText).join(', ')}]` }),
				},
			},
		) as Element;
		return paragraph.children;
	};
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
 * text, the serializer escapes them to `https\://` and they stop being links.
 */
export function stringifyMarkdown(tree: Nodes): string {
	autolinkLiterals(tree);
	return toMarkdown(tree, {
		bullet: '-',
		extensions: [
			frontmatterToMarkdown(FRONTMATTER_PRESETS),
			mathToMarkdown(),
			GFM_TO_MARKDOWN,
			CJK_MARKDOWN,
			cjkFriendlyGfmStrikethroughToMarkdown(),
		],
		handlers: {
			cite: (node: Cite) => `[${citeText(node)}]`,
			citeGroup: (node: CiteGroup) => `[${node.children.map(citeText).join(', ')}]`,
			container: (node: Container, _parent, state, info) => state.containerFlow(node, info),
			caption: (node: Caption, _parent, state, info) => state.containerFlow(node, info),
			table: (node: Table, parent, state, info) => (needsHtmlTable(node) ? htmlTable(node) : gfmTable(node, parent, state, info)),
		},
	}).trimEnd();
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
		nodeHandlers: { comment() {}, ...options.nodeHandlers },
	}) as Root;
	collapseNestedAttention(tree, new Set());
	return tree;
}
