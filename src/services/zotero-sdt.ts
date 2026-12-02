import { hash } from 'node:crypto';
import { type Schema, Validator } from '@cfworker/json-schema';
import type { BlockContent, Heading, PhrasingContent, Root } from 'mdast';
import type {
	ContentBlockNode,
	ListItemNode,
	ParagraphNode,
	OutlineItem as SdtOutlineItem,
	RefPath as SdtRefPath,
	TextNode as SdtTextNode,
	StructuredDocumentText,
	TableCellNode,
	TableRowNode,
} from 'structured-document-text/schema';
import SDT_SCHEMA from 'structured-document-text/schema.json';
import { getFulltextFromStructuredText } from 'structured-document-text/src/fulltext.js';
import {
	getLogicalBlockText,
	getPartBoundarySeparator,
	getPartChain,
	shouldDropHardHyphenAtPartBoundary,
} from 'structured-document-text/src/parts.js';
// @ts-expect-error SDT's PDF decoder has no declarations; validate its runs below.
import { parseTextMap } from 'structured-document-text/src/pdf/decode.js';
import { isLeafBlock, refKey, sameRef } from 'structured-document-text/src/range.js';
import { mergeTextNodes } from 'structured-document-text/src/text.js';
import { citeOf, cleanText, resourceBody, tableOf } from '../contracts/markdown';
import { paperIdentityFromText } from '../contracts/paper-identity';
import { parseReferenceCitation } from '../contracts/reference-citation';

const MAX_DOCUMENT_NODES = 100_000;
const MAX_DOCUMENT_TEXT_CHARS = 2_000_000;
const MAX_REFERENCES = 1_000;
const MAX_CITATION_MARKER_CHARS = 128;
const MAX_CITATION_MARKERS = 3_000;
/** A cropped table's or figure's text is all the body keeps of it; the longest table seen runs to 3,631 characters. */
const MAX_SOURCE_CROP_ALT_CHARS = 4_000;
const MAX_SOURCE_CROPS = 64;
const MAX_REF_PATH_DEPTH = 16;
const PRINTED_MARKER = /^(?:[[(]?[\d\s,;–-]+[\])]?|[*†‡§¶]+)$/u;
export const ZOTERO_SDT_ARTIFACT_VERSION = 'commonplot-zotero-sdt-v2-a8bab24c';

type RefPath = readonly number[];

type SdtBlockNode = ContentBlockNode | ListItemNode | TableRowNode | TableCellNode;

type SdtNode = SdtBlockNode | SdtTextNode;

export type StructuredPdfDocument = StructuredDocumentText & { metadata: { processor: { type: 'pdf' } } };

/**
 * Zotero's official schema, minus two checks its PDF processor does not meet:
 * `additionalProperties: false` (it emits unlisted fields such as `rightMostWords` on math blocks)
 * and `format: 'uri'` (link targets copy a PDF's own link, e.g. `www.example.com`). Unlisted fields
 * are ignored and every link goes through `safeHttpUrl`.
 */
function relaxedSchema(schema: unknown): unknown {
	if (Array.isArray(schema)) return schema.map(relaxedSchema);
	if (typeof schema !== 'object' || schema === null) return schema;
	return Object.fromEntries(
		Object.entries(schema)
			.filter(([key, value]) => !(key === 'additionalProperties' && value === false) && !(key === 'format' && value === 'uri'))
			.map(([key, value]) => [key, relaxedSchema(value)]),
	);
}

const SDT_VALIDATOR = new Validator(relaxedSchema(SDT_SCHEMA) as Schema, '2020-12', false);

/** The schema has no size limits; bound the tree before anything walks it recursively. */
function assertBoundedContent(nodes: unknown, state: { characters: number; nodes: number }, depth = 1): void {
	if (!Array.isArray(nodes) || !nodes.length) return;
	if (depth > MAX_REF_PATH_DEPTH) throw new Error(`Zotero SDT exceeded ${MAX_REF_PATH_DEPTH} node path depth`);
	for (const node of nodes as { content?: unknown; text?: unknown }[]) {
		if (++state.nodes > MAX_DOCUMENT_NODES) throw new Error(`Zotero SDT exceeded ${MAX_DOCUMENT_NODES} nodes`);
		if (typeof node?.text === 'string') state.characters += node.text.length;
		if (state.characters > MAX_DOCUMENT_TEXT_CHARS) throw new Error(`Zotero SDT exceeded ${MAX_DOCUMENT_TEXT_CHARS} text characters`);
		assertBoundedContent(node?.content, state, depth + 1);
	}
}

function assertBoundedOutline(items: unknown, depth = 0): void {
	if (!Array.isArray(items)) return;
	if (depth > MAX_REF_PATH_DEPTH) throw new Error('Zotero SDT outline is too deep');
	for (const item of items as { children?: unknown }[]) assertBoundedOutline(item?.children, depth + 1);
}

export function parseStructuredPdfDocumentJson(json: string): StructuredPdfDocument {
	const value = JSON.parse(json) as { catalog?: { outline?: unknown }; content?: unknown; metadata?: { processor?: { type?: unknown } } };
	assertBoundedContent(value?.content, { characters: 0, nodes: 0 });
	assertBoundedOutline(value?.catalog?.outline);
	const result = SDT_VALIDATOR.validate(value);
	if (!result.valid) {
		const error = result.errors.reduce((deepest, candidate) =>
			candidate.instanceLocation.length > deepest.instanceLocation.length ? candidate : deepest,
		);
		throw new Error(`Zotero SDT ${error.instanceLocation} is invalid: ${error.error}`);
	}
	if (value.metadata?.processor?.type !== 'pdf') throw new Error('Zotero SDT PDF source metadata is invalid');
	return value as StructuredPdfDocument;
}

function cleanPdfText(value: string): string {
	return cleanText(value.replaceAll('\0', ''));
}

function boundedText(value: string, maxChars: number): string {
	return value.length > maxChars ? `${value.slice(0, maxChars - 1).trimEnd()}…` : value;
}

function nodeText(node: SdtNode): string {
	return 'text' in node ? node.text : node.content.map(nodeText).join('');
}

function cropAltText(node: SdtNode): string {
	return boundedText(cleanPdfText(nodeText(node)), MAX_SOURCE_CROP_ALT_CHARS);
}

function noteFootnoteId(key: string): string {
	return `sdt-note-${key.replaceAll(',', '-')}`;
}

function mergeParagraphParts(chain: readonly { block: ParagraphNode }[]): ParagraphNode {
	const first = chain[0]!.block;
	const content: SdtTextNode[] = [...first.content];
	for (let index = 1; index < chain.length; index += 1) {
		const previous = chain[index - 1]!.block;
		const next = chain[index]!.block;
		if (shouldDropHardHyphenAtPartBoundary(previous, next)) {
			const lastIndex = content.length - 1;
			const last = content[lastIndex];
			if (last && 'text' in last) content[lastIndex] = { ...last, text: last.text.slice(0, -1) };
		}
		const separator = getPartBoundarySeparator(previous, next);
		if (separator) content.push({ text: separator });
		content.push(...next.content);
	}
	return { ...first, content };
}

function walkNodes(nodes: readonly SdtNode[], parentPath: RefPath = []): Array<{ node: SdtNode; path: number[] }> {
	return nodes.flatMap((node, index) => {
		if ('flowClass' in node && node.flowClass === 'excluded') return [];
		const path = [...parentPath, index];
		return [{ node, path }, ...('content' in node ? walkNodes(node.content, path) : [])];
	});
}

function referenceLabelAndText(value: string) {
	const text = cleanPdfText(value);
	const match = /^(?:\[([^\]]{1,64})\]|(\d{1,6})[.)])\s*/u.exec(text);
	const label = cleanPdfText(match?.[1] ?? match?.[2] ?? '') || null;
	const body = (match && text.slice(match[0].length).trim()) || text;
	const { doi = null, arxivId = null } = paperIdentityFromText(body) ?? {};
	return { doi, arxivId, label, text: body, ...parseReferenceCitation(body) };
}

function headingLevels(outline: readonly SdtOutlineItem[], depth = 2, levels = new Map<string, number>()): Map<string, number> {
	for (const item of outline) {
		if (item.ref) levels.set(refKey(item.ref), Math.min(depth, levels.get(refKey(item.ref)) ?? 6));
		if (item.children) headingLevels(item.children, depth + 1, levels);
	}
	return levels;
}

function safeHttpUrl(value: string | undefined): string | null {
	if (!value || value.length > 2_048) return null;
	const url = URL.parse(value);
	if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) return null;
	return url.toString();
}

function statisticalReferenceNodes(nodes: readonly SdtNode[], referenceKeyByPath: ReadonlyMap<string, string>): ReadonlySet<SdtTextNode> {
	const ignored = new Set<SdtTextNode>();
	const targetSignature = (node: SdtTextNode) =>
		[...new Set((node.refs ?? []).flatMap((path) => referenceKeyByPath.get(refKey(path)) ?? []))].sort().join('\0');
	for (let index = 1; index < nodes.length; index += 1) {
		const previous = nodes[index - 1];
		const open = nodes[index];
		if (!previous || !('text' in previous) || !/(?:^|[^\p{L}])(?:[tfz]|χ(?:2|²)?)\s*$/iu.test(previous.text)) continue;
		if (!open || !('text' in open) || open.text.trim() !== '(') continue;
		const signature = targetSignature(open);
		if (!signature) continue;
		const run: SdtTextNode[] = [];
		for (const node of nodes.slice(index)) {
			if (!('text' in node) || targetSignature(node) !== signature) break;
			run.push(node);
			if (node.text.trim() === ')') break;
		}
		if (!/^\(\s*\d+(?:\s*,\s*\d+)*\s*\)$/u.test(run.map(({ text }) => text).join('')) || !run.some(({ style }) => style?.monospace))
			continue;
		for (const node of run) ignored.add(node);
	}
	return ignored;
}

type PdfRect = [number, number, number, number];
type PageRect = [number, number, number, number, number];
const SOURCE_CROP_RECIPE_VERSION = 'caption-regions-v2';
/** Rows of one figure's panels sit this close, in PDF points; a caption between two figures is taller. */
const PANEL_ROW_GAP = 24;

export type StructuredPdfSourceCrop = Readonly<{
	altText: string;
	blockPath: string;
	figureId: string | null;
	id: string;
	pageIndex: number;
	placement: 'before' | 'replace';
	rect: PdfRect;
	source: 'semantic' | 'caption-region';
	suppressedBlockPaths: readonly string[];
}>;

/** A crop as it is hosted: its address and, when known, its size. */
export type CropPicture = Readonly<{ url: string; width: number | null; height: number | null }>;

type MissingFigure = Readonly<{ figureId: string; reason: string }>;

function pageRects(node: SdtNode): PageRect[] {
	const rects = node.anchor && 'pageRects' in node.anchor ? node.anchor.pageRects : [];
	return (rects ?? []).filter((rect): rect is PageRect => Number.isInteger(rect[0]) && rect[3] > rect[1] && rect[4] > rect[2]);
}

/** Text-map runs, unlike block bounds, do not include nearby unrecognized graphics. */
function textRects(node: SdtNode): PageRect[] {
	if ('content' in node) return node.content.flatMap(textRects);
	const rects: PageRect[] = [];
	const runs: unknown[] = parseTextMap(node.anchor && 'textMap' in node.anchor ? node.anchor.textMap : undefined);
	for (const run of runs) {
		if (!Array.isArray(run) || run.length < 6 || !run.slice(0, 6).every((part) => typeof part === 'number' && Number.isFinite(part)))
			continue;
		const [, page, x1, y1, x2, y2] = run as number[];
		if (Number.isInteger(page) && x2! > x1! && y2! > y1!) rects.push([page!, x1!, y1!, x2!, y2!]);
	}
	return rects.length ? rects : pageRects(node);
}

function blockRects(node: SdtBlockNode): PageRect[] {
	const rects = pageRects(node);
	return rects.length ? rects : textRects(node);
}

function figureLabel(node: SdtBlockNode): string | null {
	if (node.type !== 'caption' || node.flowClass === 'excluded') return null;
	// A caption's number may run straight into its title ("Figure 10Baseline").
	const match = /^(?:figure|fig\.?)\s*(\d+(?:\.\d+)*)/iu.exec(cleanPdfText(nodeText(node)));
	return match ? `Figure ${match[1]}` : null;
}

function authorTablePaths(document: StructuredPdfDocument): Set<string> {
	const firstBody = document.content.findIndex(
		(node) =>
			node.type === 'caption' ||
			(node.type === 'heading' && /^(?:abstract|(?:1\.?\s+)?introduction)$/iu.test(cleanPdfText(nodeText(node)))),
	);
	if (firstBody < 1) return new Set();
	const front = document.content.slice(0, firstBody);
	const emails = front.filter((node) => /[\w.+-]+@[\w.-]+\.[a-z]{2,}/iu.test(nodeText(node)));
	if (emails.length < 2 || !front.some((node) => /\b(?:university|institute|laborator(?:y|ies))\b/iu.test(nodeText(node))))
		return new Set();
	return new Set(
		front.flatMap((node, index) => {
			const rects = blockRects(node);
			return node.type === 'table' &&
				isLeafBlock(node) &&
				cleanPdfText(nodeText(node)).length <= 240 &&
				rects.length &&
				rects.every(([page, , y1, , y2]) => page === 0 && y2 - y1 <= 50)
				? [String(index)]
				: [];
		}),
	);
}

function horizontalOverlap(a: PdfRect, b: PdfRect): number {
	return Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0]));
}

function isChartLabels(node: SdtBlockNode, caption: PageRect): boolean {
	if (node.type !== 'paragraph') return false;
	const value = cleanPdfText(nodeText(node));
	if (value.length > 700 || !/\d/u.test(value) || /[.!?]\s+[A-Z]/u.test(value) || /[.!?]$/u.test(value)) return false;
	const rects = blockRects(node);
	const rect = rects.length === 1 ? rects[0] : null;
	if (!rect || rect[0] !== caption[0] || rect[2] < caption[4] || rect[2] - caption[4] > 40) return false;
	const area = (rect[3] - rect[1]) * (rect[4] - rect[2]);
	const runs = textRects(node);
	// Labels spread along an axis: down the side (y) or across the bottom (x).
	const spread = (axis: 1 | 2) => new Set(runs.map((run) => Math.round(run[axis] / 10))).size;
	return value.length / area < 0.01 && runs.length >= 3 && Math.max(spread(1), spread(2)) >= 3;
}

/** Plan semantic crops plus conservative caption-bounded recoveries; never infer an entire page. */
export function structuredPdfVisualPlan(document: StructuredPdfDocument) {
	const crops: StructuredPdfSourceCrop[] = [];
	const missing: MissingFigure[] = [];
	const excludedAuthorTables = authorTablePaths(document);
	const captions = document.content.flatMap((node, index) => {
		const figureId = figureLabel(node);
		return figureId ? [{ node, index, figureId }] : [];
	});
	function addCrop(crop: Omit<StructuredPdfSourceCrop, 'id'>) {
		if (crops.length >= MAX_SOURCE_CROPS) return false;
		const digest = hash(
			'sha256',
			JSON.stringify([
				ZOTERO_SDT_ARTIFACT_VERSION,
				document.schemaVersion,
				document.metadata.processor.version,
				SOURCE_CROP_RECIPE_VERSION,
				crop.blockPath,
				crop.source,
				crop.pageIndex,
				crop.rect,
			]),
			'hex',
		).slice(0, 16);
		crops.push({ ...crop, id: `${crop.blockPath}-p${crop.pageIndex}-${digest}` });
		return true;
	}
	// Like Zotero's Reading Mode, show non-text blocks as rendered from the page.
	function addSemanticCrops(block: SdtBlockNode, blockIndex: number) {
		const rectByPage = new Map<number, PdfRect>();
		for (const [pageIndex, x1, y1, x2, y2] of blockRects(block)) {
			if (pageIndex < 0 || pageIndex >= document.catalog.pages.length) continue;
			const current = rectByPage.get(pageIndex);
			if (current) {
				current[0] = Math.min(current[0], x1);
				current[1] = Math.min(current[1], y1);
				current[2] = Math.max(current[2], x2);
				current[3] = Math.max(current[3], y2);
			} else rectByPage.set(pageIndex, [x1, y1, x2, y2]);
		}
		if (!rectByPage.size) missing.push({ figureId: `block-${blockIndex}`, reason: 'graphic-geometry-unavailable' });
		for (const [pageIndex, rect] of [...rectByPage].sort((left, right) => left[0] - right[0])) {
			const added = addCrop({
				altText: cropAltText(block),
				blockPath: String(blockIndex),
				figureId: null,
				pageIndex,
				placement: 'replace',
				rect,
				source: 'semantic',
				suppressedBlockPaths: [],
			});
			if (!added) missing.push({ figureId: `block-${blockIndex}-p${pageIndex}`, reason: 'crop-budget-exceeded' });
		}
	}
	// Pictures first, then the figures only a caption marks, then tables, then equations: what runs out of the crop
	// budget is what a reader misses least.
	for (const [blockIndex, block] of document.content.entries()) {
		if (block.flowClass !== 'excluded' && block.type === 'image') addSemanticCrops(block, blockIndex);
	}
	if (captions.length > MAX_SOURCE_CROPS)
		missing.push({ figureId: `${captions.length - MAX_SOURCE_CROPS} additional figures`, reason: 'visual-analysis-budget-exceeded' });
	/**
	 * Names the pictures right over a caption as its figure's: those side by side there, and the rows stacked on them,
	 * since a figure of panels is several pictures. False when no unclaimed picture sits there.
	 */
	function labelPanels(figureId: string, pageIndex: number, captionRect: PdfRect): boolean {
		const top = captionRect[3];
		const semantic = crops.filter(
			(crop) =>
				crop.source === 'semantic' &&
				crop.figureId === null &&
				crop.pageIndex === pageIndex &&
				horizontalOverlap(crop.rect, captionRect) >= Math.min(crop.rect[2] - crop.rect[0], captionRect[2] - captionRect[0]) * 0.5 &&
				crop.rect[1] >= top - 1 &&
				crop.rect[1] - top <= 64,
		);
		if (!semantic.length) return false;
		const panels = new Set(semantic);
		for (let grown = true; grown;) {
			grown = false;
			const left = Math.min(...[...panels].map((crop) => crop.rect[0]));
			const right = Math.max(...[...panels].map((crop) => crop.rect[2]));
			const high = Math.max(...[...panels].map((crop) => crop.rect[3]));
			for (const crop of crops) {
				if (panels.has(crop) || crop.source !== 'semantic' || crop.figureId !== null || crop.pageIndex !== pageIndex) continue;
				const gap = crop.rect[1] - high;
				if (gap < -1 || gap > PANEL_ROW_GAP || horizontalOverlap(crop.rect, [left, 0, right, 0]) <= 0) continue;
				panels.add(crop);
				grown = true;
			}
		}
		for (const panel of panels) crops[crops.indexOf(panel)] = { ...panel, figureId };
		return true;
	}
	/** Figures no picture or bounded region was found for; a drawing Zotero read as a table may yet be theirs. */
	const unmatched: { figureId: string; pageIndex: number; captionRect: PdfRect }[] = [];
	const barriers = document.content.map((node) => (node.type === 'paragraph' ? textRects(node) : blockRects(node)));
	for (const { node, index, figureId } of captions.slice(0, MAX_SOURCE_CROPS)) {
		const anchors = blockRects(node);
		if (anchors.length !== 1) {
			missing.push({ figureId, reason: 'caption-geometry-ambiguous' });
			continue;
		}
		const caption = anchors[0]!;
		const [pageIndex, x1, , x2, top] = caption;
		if (pageIndex < 0 || pageIndex >= document.catalog.pages.length) {
			missing.push({ figureId, reason: 'caption-page-unavailable' });
			continue;
		}
		const captionRect: PdfRect = [x1, caption[2], x2, top];
		if (labelPanels(figureId, pageIndex, captionRect)) continue;
		unmatched.push({ figureId, pageIndex, captionRect });
		if (crops.length >= MAX_SOURCE_CROPS) {
			missing.push({ figureId, reason: 'crop-budget-exceeded' });
			continue;
		}
		const view = document.catalog.pages[pageIndex]?.viewRect;
		if (!view || view.length !== 4 || !view.every(Number.isFinite)) {
			missing.push({ figureId, reason: 'page-geometry-unavailable' });
			continue;
		}
		// Axis labels extracted as a paragraph just above the caption belong to the figure.
		// In multi-column layouts other blocks can come between them in reading order.
		const chartPaths = new Set(
			document.content.flatMap((other, otherIndex) => (otherIndex !== index && isChartLabels(other, caption) ? [String(otherIndex)] : [])),
		);
		const left = Math.max(view[0], x1 - 1),
			right = Math.min(view[2], x2 + 1),
			bottom = top + 6;
		let upper = view[3] - 24;
		let intersectsProse = false;
		for (const [otherIndex, otherRects] of barriers.entries()) {
			if (otherIndex === index || chartPaths.has(String(otherIndex))) continue;
			// Image/table boxes are barriers. For paragraphs prefer actual glyph geometry.
			for (const [page, rx1, ry1, rx2, ry2] of otherRects) {
				if (
					page !== pageIndex ||
					horizontalOverlap([left, bottom, right, upper], [rx1, ry1, rx2, ry2]) < Math.min(right - left, rx2 - rx1) * 0.15
				)
					continue;
				if (ry1 >= bottom) upper = Math.min(upper, ry1 - 3);
				else if (ry2 > bottom) intersectsProse = true;
			}
		}
		const height = upper - bottom,
			width = right - left;
		if (
			intersectsProse ||
			height < 48 ||
			width < 60 ||
			height > (view[3] - view[1]) * 0.58 ||
			width * height > (view[2] - view[0]) * (view[3] - view[1]) * 0.6
		) {
			missing.push({ figureId, reason: intersectsProse ? 'region-overlaps-text' : 'region-not-bounded' });
			continue;
		}
		const rect: PdfRect = [left, bottom, right, upper].map((value) => Math.round(value * 100) / 100) as PdfRect;
		if (
			!addCrop({
				altText: cropAltText(node),
				blockPath: String(index),
				figureId,
				pageIndex,
				placement: 'before',
				rect,
				source: 'caption-region',
				suppressedBlockPaths: [...chartPaths],
			})
		)
			missing.push({ figureId, reason: 'crop-budget-exceeded' });
	}
	// A table or an equation is never a figure's picture, so both are planned after the captions are matched. SDT math
	// is extracted glyph text, not TeX.
	for (const [blockIndex, block] of document.content.entries()) {
		if (block.flowClass !== 'excluded' && !excludedAuthorTables.has(String(blockIndex)) && block.type === 'table' && isLeafBlock(block))
			addSemanticCrops(block, blockIndex);
	}
	for (const { figureId, pageIndex, captionRect } of unmatched) {
		const reported = missing.findIndex((entry) => entry.figureId === figureId);
		if (reported >= 0 && labelPanels(figureId, pageIndex, captionRect)) missing.splice(reported, 1);
	}
	for (const [blockIndex, block] of document.content.entries()) {
		if (block.flowClass !== 'excluded' && block.type === 'math') addSemanticCrops(block, blockIndex);
	}
	return { crops, excludedAuthorTables: excludedAuthorTables.size, missing };
}

/** Where a paper's front matter ends; its title comes before. */
const FRONT_MATTER_END = /^(?:abstract|(?:1\.?\s*)?introduction)/iu;

/**
 * The title a PDF prints: its first heading on the first page before the abstract, joined with the headings of the same
 * height right after it (a title set on two lines), else the PDF's Title property.
 */
function firstPageTitle(document: StructuredPdfDocument): string | null {
	const parts: string[] = [];
	let height = 0;
	for (const block of document.content) {
		const [rect] = pageRects(block);
		if (rect && rect[0] !== 0) break;
		const text = cleanPdfText(nodeText(block));
		if (!rect || block.type !== 'heading' || block.flowClass === 'excluded' || !text) {
			if (parts.length) break;
			continue;
		}
		if (FRONT_MATTER_END.test(text)) break;
		const blockHeight = rect[4] - rect[2];
		if (parts.length && Math.abs(blockHeight - height) > height * 0.1) break;
		parts.push(text);
		height = blockHeight;
	}
	const property = document.metadata.source.properties?.Title;
	const title = parts.join(' ') || (typeof property === 'string' ? cleanPdfText(property) : '');
	return boundedText(title, 500) || null;
}

function firstPageIdentifierText(document: StructuredPdfDocument): string | null {
	const pageText = cleanPdfText(getFulltextFromStructuredText(document, [0]));
	const propertyText = Object.entries(document.metadata.source.properties ?? {})
		.filter(([, value]) => typeof value === 'string')
		.map(([key, value]) => `${key}: ${value}`)
		.join('\n');
	const combined = [propertyText, pageText].filter(Boolean).join('\n').slice(0, 20_000).trim();
	return combined || null;
}

/** The PDF's body, references and what identifies it. `pictures` holds every planned crop as it is hosted, by the crop's id. */
export function normalizeStructuredPdf(document: StructuredPdfDocument, pictures: ReadonlyMap<string, CropPicture>) {
	const entries = walkNodes(document.content);
	const referenceEntries = entries.filter(
		(entry): entry is { node: SdtBlockNode; path: number[] } => 'reference' in entry.node && entry.node.reference === true,
	);
	if (referenceEntries.length > MAX_REFERENCES) throw new Error(`Zotero SDT returned more than ${MAX_REFERENCES} references`);
	const referenceKeyByPath = new Map<string, string>();
	const visitedReferencePaths = new Set<string>();
	const references: Array<ReturnType<typeof referenceLabelAndText>> = [];
	const referencePaths = new Set(referenceEntries.map(({ path }) => refKey(path)));
	const includeReferencePart = (path: SdtRefPath, value: unknown) =>
		referencePaths.has(refKey(path)) && !visitedReferencePaths.has(refKey(path)) && isLeafBlock(value);
	for (const { node, path } of referenceEntries) {
		if (visitedReferencePaths.has(refKey(path))) continue;
		const candidate = getPartChain(document, path as SdtRefPath, { include: includeReferencePart });
		const chain = candidate.some((part) => sameRef(part.ref, path)) ? candidate : [];
		const parts = chain.length ? chain : [{ block: node, ref: path }];
		const parsed = referenceLabelAndText(
			chain.length ? getLogicalBlockText(document, chain[0]!.ref, { include: includeReferencePart }) : nodeText(node),
		);
		const key = String(references.length + 1);
		for (const part of parts) {
			const partKey = refKey(part.ref);
			visitedReferencePaths.add(partKey);
			if (parsed.text) referenceKeyByPath.set(partKey, key);
		}
		if (parsed.text) references.push(parsed);
	}
	const headingLevelByPath = headingLevels(document.catalog.outline);
	const properties = document.metadata.source.properties ?? {};
	const author = typeof properties.Author === 'string' ? cleanPdfText(properties.Author) : '';
	const firstSection = Math.min(...[...headingLevelByPath.keys()].map((path) => Number(path.split(',')[0])));
	const noteByPath = new Map(
		entries.flatMap(({ node, path }) =>
			!('text' in node) && node.type === 'note' && !node.reference ? [[refKey(path), { node, path }] as const] : [],
		),
	);
	const linkedNotes = new Map<string, Set<string>>();
	const visualPlan = structuredPdfVisualPlan(document);
	const suppressedBlockPaths = new Set<string>();
	const sourceCropsByBlock = new Map<string, Array<{ altText: string; placement: 'before' | 'replace'; picture: CropPicture }>>();
	for (const crop of visualPlan.crops) {
		const picture = pictures.get(crop.id);
		if (!picture) throw new Error(`Structured PDF crop ${crop.id} is not hosted`);
		const entry = { altText: crop.altText, placement: crop.placement, picture };
		for (const path of crop.suppressedBlockPaths) suppressedBlockPaths.add(path);
		const existing = sourceCropsByBlock.get(crop.blockPath);
		if (existing) existing.push(entry);
		else sourceCropsByBlock.set(crop.blockPath, [entry]);
	}
	for (const { node, path: sourcePath } of entries) {
		if (!('text' in node) || !node.text.trim()) continue;
		const ancestors = sourcePath.slice(0, -1).map((_, index) => refKey(sourcePath.slice(0, index + 1)));
		if (ancestors.some((key) => suppressedBlockPaths.has(key) || sourceCropsByBlock.get(key)?.[0]?.placement === 'replace')) continue;
		for (const path of node.refs ?? []) {
			const key = refKey(path);
			if (!noteByPath.has(key)) continue;
			const markers = linkedNotes.get(key) ?? new Set<string>();
			markers.add(cleanPdfText(node.text));
			linkedNotes.set(key, markers);
		}
	}
	const renderedPartPaths = new Set<string>();
	let citationMarkers = 0;
	function inline(nodes: readonly SdtNode[], inheritedItalic = false): PhrasingContent[] {
		const children: PhrasingContent[] = [];
		const ignoredReferences = statisticalReferenceNodes(nodes, referenceKeyByPath);
		let plain: SdtTextNode[] = [];
		function flush() {
			// PDF glyph runs have different anchors. Once projected to prose, let SDT
			// merge equal styles/links so adjacent emphasis delimiters cannot collide.
			for (const node of mergeTextNodes(plain)) {
				let child: PhrasingContent = { type: 'text', value: node.text };
				if (node.style?.bold) child = { type: 'strong', children: [child] };
				if (node.style?.italic) child = { type: 'emphasis', children: [child] };
				if (node.target?.url && node.text.trim()) child = { type: 'link', url: node.target.url, children: [child] };
				// Keep SDT's super- and subscripts like Zotero's reader (x_ij, R², an unlinked note marker).
				const script = node.style?.sup ? 'superscript' : node.style?.sub ? 'subscript' : null;
				const previous = children.at(-1);
				if (script && node.text.trim()) children.push({ type: script, children: [child] });
				else if (child.type === 'emphasis' && previous?.type === 'emphasis') previous.children.push(...child.children);
				else children.push(child);
			}
			plain = [];
		}
		for (const node of nodes) {
			if (!('text' in node)) continue;
			const value = node.text.replaceAll('\0', '').replace(/\s+/gu, ' ');
			const markerText = value.trim();
			const noteKeys = [...new Set((node.refs ?? []).map(refKey).filter((key) => linkedNotes.has(key)))];
			const targetKeys = ignoredReferences.has(node) ? [] : (node.refs ?? []).flatMap((path) => referenceKeyByPath.get(refKey(path)) ?? []);
			let identifiers: string[] = [];
			let cites = false;
			if (markerText && noteKeys.length) identifiers = noteKeys.map(noteFootnoteId);
			else if (
				targetKeys.length &&
				markerText &&
				markerText.length <= MAX_CITATION_MARKER_CHARS &&
				citationMarkers < MAX_CITATION_MARKERS
			) {
				citationMarkers++;
				identifiers = [...new Set(targetKeys)];
				cites = true;
			}
			const url = safeHttpUrl(node.target?.url);
			const text = (part: string) => ({
				text: part,
				style: {
					bold: !!node.style?.bold,
					italic: !inheritedItalic && !!node.style?.italic,
					sup: !!node.style?.sup,
					sub: !!node.style?.sub,
				},
				...(url ? { target: { url } } : {}),
			});
			if (identifiers.length) {
				// A printed marker ("[12]", "³", "*") only points at its note, so the footnote
				// replaces it; an author-year citation ("Mattern (2020") is also prose and stays.
				const printedMarker = !!node.style?.sup || PRINTED_MARKER.test(markerText);
				if (printedMarker) {
					flush();
					if (value.startsWith(' ')) children.push({ type: 'text', value: ' ' });
				} else {
					plain.push(text(value.trimEnd()));
					flush();
				}
				for (const identifier of identifiers) children.push(cites ? citeOf(Number(identifier)) : { type: 'footnoteReference', identifier });
				if (value.endsWith(' ')) children.push({ type: 'text', value: ' ' });
			} else if (value) plain.push(text(value));
		}
		flush();
		return children;
	}
	function blocks(nodes: readonly SdtNode[], path: RefPath): BlockContent[] {
		const children: BlockContent[] = [];
		let phrasing: SdtTextNode[] = [];
		function flush() {
			if (phrasing.length) children.push({ type: 'paragraph', children: inline(phrasing) });
			phrasing = [];
		}
		for (const [index, node] of nodes.entries()) {
			if ('text' in node) phrasing.push(node);
			else {
				flush();
				children.push(...toBlock(node, [...path, index]));
			}
		}
		flush();
		return children;
	}
	function toBlock(node: SdtBlockNode, path: RefPath): BlockContent[] {
		if (('flowClass' in node && node.flowClass === 'excluded') || renderedPartPaths.has(refKey(path))) return [];
		if (linkedNotes.has(refKey(path))) return [];
		const parentPath = path.slice(0, -1);
		const parts = getPartChain(document, path as SdtRefPath, {
			include: (partPath, value) => {
				const part = value as Partial<SdtBlockNode>;
				return (
					sameRef(partPath.slice(0, -1), parentPath) &&
					!renderedPartPaths.has(refKey(partPath)) &&
					part.type === 'paragraph' &&
					part.flowClass !== 'excluded' &&
					isLeafBlock(part)
				);
			},
		});
		if (parts.length >= 2 && sameRef(parts[0]!.ref, path)) {
			node = mergeParagraphParts(parts as Array<{ block: ParagraphNode }>);
			for (const part of parts.slice(1)) renderedPartPaths.add(refKey(part.ref));
		}
		renderedPartPaths.add(refKey(path));
		if (suppressedBlockPaths.has(refKey(path))) return [];
		const crops = sourceCropsByBlock.get(refKey(path));
		if (crops?.length) {
			const images: BlockContent[] = crops.map(({ altText, picture: { url, width, height } }) => ({
				type: 'paragraph',
				// Its size is known, so the reader holds its place before it loads.
				children: [{ type: 'image', alt: altText, url, ...(width && height ? { width, height } : {}) }],
			}));
			if (crops[0]?.placement === 'before')
				images.push({ type: 'paragraph', children: [{ type: 'emphasis', children: inline(node.content, true) }] });
			return images;
		}
		if (node.type === 'heading') {
			// Native outline boundaries and explicit author metadata/ORCID links distinguish
			// front-matter authors from sections without guessing from font size or names.
			if (
				Number.isFinite(firstSection) &&
				path[0]! < firstSection &&
				!headingLevelByPath.has(refKey(path)) &&
				((author && cleanPdfText(nodeText(node)) === author) ||
					node.content.some((child) => 'text' in child && safeHttpUrl(child.target?.url)?.startsWith('https://orcid.org/')))
			)
				return [{ type: 'paragraph', children: inline(node.content) }];
			return [{ type: 'heading', depth: (headingLevelByPath.get(refKey(path)) ?? 2) as Heading['depth'], children: inline(node.content) }];
		}
		if (node.type === 'preformatted') return [{ type: 'code', lang: 'text', value: nodeText(node).replaceAll('\0', '').trimEnd() }];
		if (node.type === 'blockquote') return [{ type: 'blockquote', children: blocks(node.content, path) }];
		if (node.type === 'list') {
			return [
				{
					type: 'list',
					ordered: node.ordered ?? false,
					...(node.ordered ? { start: node.startIndex ?? 1 } : {}),
					children: node.content.map((item, index) => ({ type: 'listItem', children: blocks(item.content, [...path, index]) })),
				},
			];
		}
		// SDT already describes a parsed table's headers, spans and cell blocks; the body's table keeps them.
		if (node.type === 'table' && !isLeafBlock(node)) {
			return [
				tableOf(
					node.content.flatMap((row, rowIndex) =>
						'text' in row
							? []
							: [
									row.content.map((cell, cellIndex) => ({
										header: !!cell.header,
										colspan: cell.colspan,
										rowspan: cell.rowspan,
										content: toBlock(cell, [...path, rowIndex, cellIndex]),
									})),
								],
					),
				),
			];
		}
		if (!isLeafBlock(node)) return blocks(node.content, path);
		const children = inline(node.content, node.type === 'caption');
		// A math block without a crop keeps its extracted text; do not invent TeX.
		return children.length ? [{ type: 'paragraph', children: node.type === 'caption' ? [{ type: 'emphasis', children }] : children }] : [];
	}
	const tree: Root = { type: 'root', children: blocks(document.content, []) };
	for (const [key, markers] of linkedNotes) {
		const note = noteByPath.get(key)!;
		const children = blocks(note.node.content, note.path);
		const first = children[0];
		const leading = first?.type === 'paragraph' ? first.children[0] : undefined;
		if (leading?.type === 'text') {
			// Strip only the exact printed label supplied by a linked marker.
			for (const marker of markers) {
				if (leading.value.startsWith(marker) && /^\s/u.test(leading.value.slice(marker.length))) {
					leading.value = leading.value.slice(marker.length).trimStart();
					break;
				}
			}
		}
		tree.children.push({ type: 'footnoteDefinition', identifier: noteFootnoteId(key), children });
	}
	// A citation becomes a `cite` of its `references` entry.
	const body = resourceBody(tree);
	const visual = {
		planned: visualPlan.crops.length,
		missing: visualPlan.missing,
		inferred: visualPlan.crops.filter(({ source }) => source === 'caption-region').length,
		excludedAuthorTables: visualPlan.excludedAuthorTables,
	};
	return {
		tree: body,
		paperIdentifierText: firstPageIdentifierText(document),
		title: firstPageTitle(document),
		parse: {
			visual,
			parserVersion: `zotero-pdf-${document.metadata.processor.version}/sdt-${document.schemaVersion}`,
			totalPages: document.catalog.pages.length,
		},
		references,
	};
}
