// Core's one Markdown dialect. It is the dialect Web renders (frontmatter, math, GFM,
// CJK-friendly emphasis), so every writer emits what Web reads and translation can
// round-trip any stored body through the same parser and serializer.
import type { Element, ElementContent } from 'hast';
import { fromHtml } from 'hast-util-from-html';
import { toHtml } from 'hast-util-to-html';
import { type Options as ToMdastOptions, toMdast } from 'hast-util-to-mdast';
import type { BlockContent, Image, Node, Nodes, Parent, Parents, PhrasingContent, Root, Table } from 'mdast';
import { fromMarkdown, type Options as FromMarkdownOptions } from 'mdast-util-from-markdown';
import { frontmatterFromMarkdown, frontmatterToMarkdown } from 'mdast-util-frontmatter';
import { gfmFromMarkdown, gfmToMarkdown } from 'mdast-util-gfm';
import { mathFromMarkdown, mathToMarkdown } from 'mdast-util-math';
import { type Raw, toHast } from 'mdast-util-to-hast';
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

/** Markdown cannot span cells, so a table with spans or side headers is written as HTML. */
function spansCells(table: Table): boolean {
	return table.children.some((row, index) =>
		row.children.some((cell) => (cell.colspan ?? 1) > 1 || (cell.rowspan ?? 1) > 1 || (cell.header === true && index > 0)),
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

/**
 * Serializes `tree`, first turning bare URLs in its text into links in place, as GFM reads them from Markdown; left as
 * text, the serializer escapes them to `https\://` and they stop being links.
 */
export function stringifyMarkdown(tree: Nodes): string {
	for (const transform of GFM_TRANSFORMS) transform(tree as Root);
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
			table: (node: Table, parent, state, info) => (spansCells(node) ? htmlTable(node) : gfmTable(node, parent, state, info)),
		},
	}).trimEnd();
}

/** Plain text as one paragraph each, escaped by the shared serializer. */
export function paragraphsMarkdown(texts: readonly string[]): string {
	return stringifyMarkdown({
		type: 'root',
		children: texts.map((value) => ({ type: 'paragraph', children: [{ type: 'text', value }] })),
	});
}

/**
 * Unwrap bold inside bold and italics inside italics. Editors leave such runs (`<strong><strong>…`), Markdown cannot
 * express them, and the alternating markers they serialize to do not parse back to the same tree.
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

/** An HTML fragment as mdast. HTML comments are invisible implementation metadata, never content. */
export function htmlToMdast(html: string, options: ToMdastOptions = {}): Root {
	const tree = toMdast(fromHtml(html, { fragment: true }), {
		...options,
		nodeHandlers: { comment() {}, ...options.nodeHandlers },
	}) as Root;
	collapseNestedAttention(tree, new Set());
	return tree;
}

/** Markdown blocks inside an HTML element (e.g. a merged table cell); blank lines let Markdown resume. */
export function markdownHtmlContent(tree: Root): Raw {
	return { type: 'raw', value: `\n\n${stringifyMarkdown(tree)}\n\n` };
}
