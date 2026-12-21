import { Buffer } from 'node:buffer';
import { hash } from 'node:crypto';
import { NonRetryableError } from 'cloudflare:workflows';
import type { BlockContent, Heading, Image, Nodes, Paragraph, PhrasingContent, Root, RootContent } from 'mdast';
import { toString } from 'mdast-util-to-string';
import { SKIP, visit } from 'unist-util-visit';
import { z } from 'zod';
import { citeOf, cleanText, parseMarkdown } from '../../contracts/markdown';
import { paperIdentityFromText } from '../../contracts/paper-identity';
import { fetchJson } from '../../lib/response';
import type { AcquiredResource } from '../types';

/** A named version, so a PDF reads the same until this changes; `mistral-ocr-latest` moves without notice. */
const OCR_MODEL = 'mistral-ocr-4-1';
/** What a cached OCR result was made by: a result made otherwise is made again. */
export const OCR_ARTIFACT_VERSION = `${OCR_MODEL}-v1`;
const OCR_URL = 'https://api.mistral.ai/v1/ocr';
const OCR_TIMEOUT_MS = 240_000;
export const MAX_OCR_RESPONSE_BYTES = 32 * 1024 * 1024;
const MAX_PDF_PICTURES = 64;
/** Raster pixels: a box smaller than this on either side is a mark (a logo, an icon), not a figure. */
const MIN_PICTURE_PIXELS = 24;
/** Of a page's side: Mistral's boxes are tight, and a figure's outermost labels sit on their edge. */
const PICTURE_MARGIN = 0.006;
const CROP_RECIPE = 'ocr-v1';
const MAX_REFERENCES = 1_000;
const MAX_TITLE_CHARS = 500;
const MAX_CAPTION_CHARS = 2_000;
const MAX_RANGE = 50;

const OcrImage = z.object({
	id: z.string(),
	top_left_x: z.number(),
	top_left_y: z.number(),
	bottom_right_x: z.number(),
	bottom_right_y: z.number(),
});

const OcrPage = z.object({
	index: z.number().int().nonnegative(),
	markdown: z.string(),
	// Drop unboxed images (null coordinates) at the boundary so downstream only sees valid boxes.
	images: z
		.array(z.unknown())
		.default([])
		.transform((items) =>
			items.flatMap((item) => {
				const parsed = OcrImage.safeParse(item);
				return parsed.success ? [parsed.data] : [];
			}),
		),
	/** The raster the page was read from, in pixels: its boxes are measured on it. */
	dimensions: z.object({ width: z.number().positive(), height: z.number().positive() }).nullish(),
	header: z.string().nullish(),
	footer: z.string().nullish(),
});

/** What Core keeps of Mistral's answer: each page's Markdown, picture boxes, running header and footer. */
const MAX_OCR_PAGES = 5_000;
export const OcrDocumentSchema = z.object({ pages: z.array(OcrPage).max(MAX_OCR_PAGES) });
export type OcrDocument = z.infer<typeof OcrDocumentSchema>;

/** Every page but `skipped`, as Mistral's ranges: a range past the last page ends at it. */
function pagesBut(skipped: readonly number[]): string {
	const ranges: string[] = [];
	let from = 0;
	for (const page of [...new Set(skipped)].sort((a, b) => a - b)) {
		if (page > from) ranges.push(`${from}-${page - 1}`);
		from = page + 1;
	}
	ranges.push(`${from}-${MAX_OCR_PAGES - 1}`);
	return ranges.join(',');
}

/** The page, counted from 0, holding a picture too large for Mistral to read: its refusal names it, counted from 1. */
export function pageTooLarge(error: unknown): number | null {
	const message = error instanceof Error ? error.message : '';
	const page = message.includes('document_parser_image_too_large') ? /on page (\d+)/.exec(message)?.[1] : undefined;
	return page ? Number(page) - 1 : null;
}

/** The request's JSON around the PDF's base64, streamed so a large PDF is never held whole as text. */
function ocrRequestBody(pdf: ReadableStream<Uint8Array>, byteLength: number, skipped: readonly number[]) {
	const pages = skipped.length ? `"pages":"${pagesBut(skipped)}",` : '';
	const prefix = `{"model":"${OCR_MODEL}",${pages}"include_image_base64":false,"extract_header":true,"extract_footer":true,"document":{"type":"document_url","document_url":"data:application/pdf;base64,`;
	const suffix = '"}}';
	const encoder = new TextEncoder();
	let carry = new Uint8Array(0);
	const body = pdf.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			start: (controller) => controller.enqueue(encoder.encode(prefix)),
			transform(chunk, controller) {
				const bytes = carry.length ? Buffer.concat([carry, chunk]) : chunk;
				// Base64 encodes three bytes at a time; the rest waits for the next chunk.
				const whole = bytes.length - (bytes.length % 3);
				controller.enqueue(encoder.encode(Buffer.from(bytes.buffer, bytes.byteOffset, whole).toString('base64')));
				carry = bytes.slice(whole);
			},
			flush: (controller) => controller.enqueue(encoder.encode(`${Buffer.from(carry).toString('base64')}${suffix}`)),
		}),
	);
	return body.pipeThrough(new FixedLengthStream(prefix.length + Math.ceil(byteLength / 3) * 4 + suffix.length));
}

/** Reads a PDF of exactly `byteLength` bytes with Mistral OCR, all but the `skipped` pages (counted from 0). */
export async function recognizePdf(
	apiKey: string,
	pdf: ReadableStream<Uint8Array>,
	byteLength: number,
	skipped: readonly number[] = [],
): Promise<OcrDocument> {
	const key = apiKey?.trim();
	if (!key) {
		await pdf.cancel('MISTRAL_API_KEY is not configured');
		throw new NonRetryableError('MISTRAL_API_KEY is not configured');
	}
	return fetchJson(OCR_URL, OcrDocumentSchema, {
		label: 'Mistral OCR request',
		timeoutMs: OCR_TIMEOUT_MS,
		// An unreadable, oversized, unsupported or unauthenticated request stays so.
		permanent: [400, 401, 403, 413, 415, 422],
		maxBytes: MAX_OCR_RESPONSE_BYTES,
		permanentLimit: true,
		// Mistral says why it refused a PDF.
		errorBody: true,
		method: 'POST',
		headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
		body: ocrRequestBody(pdf, byteLength, skipped),
	});
}

/** One picture of the body: the boxes Markdown sets side by side (a figure's panels) drawn as one. */
export type PdfPictureCrop = Readonly<{
	id: string;
	page: number;
	box: readonly [number, number, number, number];
}>;

const IMAGE_MARKER = /!\[[^\]]*\]\(([^)\s]+)\)/g;
const MARKER = String.raw`!\[[^\]]*\]\([^)\s]+\)`;
/** A panel's letter alone on its line (`B`, `(c)`): it is printed inside the figure, whose box takes it in. */
const PANEL = String.raw`(?:^|(?<=\n))[ \t]*\(?[A-Za-z]\)?[ \t]*\n\s*`;
/** Pictures with nothing but whitespace and panel letters between them: one figure's panels. */
const IMAGE_RUN = new RegExp(`(?:${PANEL})?${MARKER}(?:\\s+(?:${PANEL})?${MARKER})*`, 'g');

/**
 * Each page's Markdown with every run of pictures put as `place` writes its crop, or taken out when it is not drawn
 * (nothing boxed, too small, past `MAX_PDF_PICTURES`). The crops are named by their page and box, in reading order:
 * planning them and writing the body read the runs this one way.
 */
function placePictures(document: OcrDocument, place: (crop: PdfPictureCrop) => string): string[] {
	const ids = new Set<string>();
	return document.pages.map((page) => {
		if (!page.dimensions) return page.markdown.replace(IMAGE_RUN, '');
		const boxes = new Map(page.images.map((image) => [image.id, image]));
		const { width, height } = page.dimensions;
		const side = (value: number, length: number, margin: number) =>
			Math.round(Math.min(1, Math.max(0, value / length + margin)) * 1e4) / 1e4;
		return page.markdown.replace(IMAGE_RUN, (run) => {
			const members = [...run.matchAll(IMAGE_MARKER)].flatMap(([, id]) => boxes.get(id!) ?? []);
			if (!members.length || ids.size >= MAX_PDF_PICTURES) return '';
			const box = [
				side(Math.min(...members.map((image) => image.top_left_x)), width, -PICTURE_MARGIN),
				side(Math.min(...members.map((image) => image.top_left_y)), height, -PICTURE_MARGIN),
				side(Math.max(...members.map((image) => image.bottom_right_x)), width, PICTURE_MARGIN),
				side(Math.max(...members.map((image) => image.bottom_right_y)), height, PICTURE_MARGIN),
			] as const;
			// Measured on the page, as a box past its edge is cut to it.
			if ((box[2] - box[0]) * width < MIN_PICTURE_PIXELS || (box[3] - box[1]) * height < MIN_PICTURE_PIXELS) return '';
			const id = `p${page.index}-${hash('sha256', `${CROP_RECIPE}:${page.index}:${box.join(',')}`).slice(0, 12)}`;
			if (ids.has(id)) return '';
			ids.add(id);
			return place({ id, page: page.index, box });
		});
	});
}

/** The body's pictures to draw, in reading order. */
export function pdfPictureCrops(document: OcrDocument): PdfPictureCrop[] {
	const crops: PdfPictureCrop[] = [];
	placePictures(document, (crop) => {
		crops.push(crop);
		return '';
	});
	return crops;
}

/** Mistral writes TeX as `\(…\)` and `\[…\]`; the body's Markdown reads `$…$` and fenced `$$`. */
function texDelimiters(markdown: string): string {
	return markdown
		.replace(/(?<!\\)((?:\\\\)*)\\\[([\s\S]+?)(?<!\\)((?:\\\\)*)\\\]/g, (whole, openSlash: string, tex: string, closeSlash: string) =>
			// Markdown-escaped citation brackets (`\[1\]`, `\[1, 2\]`) are not display math.
			!openSlash && !closeSlash && /^\s*\d+(?:\s*[,;–—−-]\s*\d+)*\s*$/u.test(tex)
				? whole
				: `${openSlash}\n\n$$\n${(tex + closeSlash).trim()}\n$$\n\n`,
		)
		.replace(
			/(?<!\\)((?:\\\\)*)\\\(([\s\S]+?)(?<!\\)((?:\\\\)*)\\\)/g,
			(_, openSlash: string, tex: string, closeSlash: string) => `${openSlash}$${(tex + closeSlash).replace(/\s+/g, ' ').trim()}$`,
		)
		.replace(/^[ \t]*\$\$((?:[^$\n]|(?<!\$)\$(?!\$))+?)\$\$[ \t]*$/gm, (_, tex: string) => `$$\n${tex.trim()}\n$$`);
}

/** Lines a page's footer shares with another page's (its journal, its running title), digits aside, are the page's. */
function runningLines(document: OcrDocument): Set<string> {
	const seen = new Map<string, number>();
	for (const page of document.pages)
		for (const line of new Set((page.footer ?? '').split('\n').map(runningKey))) if (line) seen.set(line, (seen.get(line) ?? 0) + 1);
	return new Set([...seen].filter(([, count]) => count > 1).map(([line]) => line));
}

const runningKey = (line: string) =>
	line
		.toLowerCase()
		.replace(/[\d\s]+/g, ' ')
		.trim();

/** A footer's notes, its own lines apart from a page number or a running line; a line in lower case continues the one before. */
function footnotes(footer: string | null | undefined, running: ReadonlySet<string>): string[] {
	const notes: string[] = [];
	for (const raw of (footer ?? '').split('\n')) {
		const line = raw.trim();
		if (line.length < 15 || running.has(runningKey(line))) continue;
		if (notes.length && /^\p{Ll}/u.test(line)) notes[notes.length - 1] += ` ${line}`;
		else notes.push(line);
	}
	return notes.map(texDelimiters);
}

/** A page that ends mid-sentence and a next one that starts in lower case are one paragraph. */
function continues(before: string, after: string): boolean {
	const last = before.slice(before.lastIndexOf('\n') + 1);
	return /^\p{Ll}/u.test(after) && !/^\s*(?:#|\||!\[|\$\$|[-*+] |\d+\. )/u.test(last) && /[\p{L},;–-]$/u.test(last);
}

/** The pages as one Markdown document, pictures named by their hosted address, each page's notes after its text. */
/**
 * A line of nothing but numbers as list markers (`1. 2. 3. … 999.`): a manuscript's line numbers, which the OCR writes
 * as one line and Markdown would nest one list inside another for each of.
 */
const LINE_NUMBERS = /^[ \t]*(?:\d{1,4}[.)][ \t]*){2,}$/gm;

function joinPages(document: OcrDocument, pictures: ReadonlyMap<string, PictureLike>): string {
	const pages = placePictures(document, ({ id }) => {
		const picture = pictures.get(id);
		return picture ? `\n\n![](${picture.url})\n\n` : '';
	});
	const running = runningLines(document);
	let markdown = '';
	let pending: string[] = [];
	for (const [index, page] of document.pages.entries()) {
		const text = texDelimiters(pages[index]!).replace(LINE_NUMBERS, '').trim();
		const notes = pending.length ? `\n\n${pending.join('\n\n')}` : '';
		// A page left unread (`recognizePdf`'s skipped) breaks the text: what is on either side of it is not joined.
		const next = index === 0 || page.index === document.pages[index - 1]!.index + 1;
		if (markdown && text && next && continues(markdown, text)) {
			// The notes of the page before wait until its last paragraph ends.
			const end = text.indexOf('\n\n');
			const first = end < 0 ? text : text.slice(0, end);
			markdown = `${/\p{L}-$/u.test(markdown) ? markdown.slice(0, -1) : `${markdown} `}${first}${notes}${end < 0 ? '' : text.slice(end)}`;
		} else markdown = [markdown, notes.trim(), text].filter(Boolean).join('\n\n');
		pending = footnotes(page.footer, running);
	}
	return [markdown, ...pending].filter(Boolean).join('\n\n');
}

type PictureLike = Readonly<{ url: string; width: number | null; height: number | null }>;

type Reference = NonNullable<AcquiredResource['references']>[number];

const REFERENCES_HEADING =
	/^(?:[\dIVX]+\.?\s*)?(?:references?|bibliography|literature cited|works cited|reference list|參考文獻|参考文献|引用文献)$/iu;
const isReferencesHeading = (text: string) => REFERENCES_HEADING.test(cleanText(text.replace(/[*_#]/g, '')));
const REFERENCE_LABEL = /^(?:\[([^\]]{1,64})\]|(\d{1,4})[.)]?)\s+/u;
const LEGEND = /^(?:fig(?:ure)?\.?|table|supplementary (?:fig(?:ure)?|table))\s*S?\d/iu;
/** Surnames that start in lower case (`van den Berg`), which begin an entry rather than continue one. */
const NAME_PARTICLE = /^(?:van|von|de|der|den|del|della|da|das|di|do|dos|du|la|le|ten|ter)\s/u;
const MIN_REFERENCE_CHARS = 20;
/** A year as a bibliography prints it, not the start of an arXiv id or a page range. */
const YEAR = /(?<![\d.:/\p{L}])((?:19|20)\d{2})(\p{Ll})?(?!\d|\.\d)/u;

/** A bibliography line as plain text: no list marker, emphasis or escapes. */
function referenceLine(line: string): string {
	return cleanText(
		line
			.replace(/^\s*[-*+]\s+/, '')
			.replace(/\*\*|__/g, '')
			.replace(/(?<![\p{L}\d])[*_](\S[^*_]*?)[*_](?![\p{L}\d])/gu, '$1')
			.replace(/\\([[\]_*()])/g, '$1'),
	);
}

/**
 * The entries under the document's bibliography heading, up to the next heading. Most are one line each; a line without
 * a label among labelled ones, a line in lower case, and the line after an unlabelled one that names only its authors
 * (no year, ending in a full stop) continue the entry before. `body` is the Markdown without the lines that became
 * entries, so a line is in one of the two: what is no entry stays where the paper set it.
 */
function bibliography(markdown: string): { references: Reference[]; body: string } {
	const lines = markdown.split('\n');
	const start = lines.findIndex((line) => /^#{1,6}\s/.test(line) && isReferencesHeading(line));
	if (start < 0) return { references: [], body: markdown };
	const rest = lines.slice(start + 1);
	// A bibliography at the end of a paper may run on into its figures' legends.
	const end = rest.findIndex((line) => /^#{1,6}\s/.test(line) || LEGEND.test(referenceLine(line)));
	const entries = (end < 0 ? rest : rest.slice(0, end))
		// A picture among the entries is the body's.
		.map((line, index) => ({ text: /^\s*!\[/.test(line) ? '' : referenceLine(line), lines: [start + 1 + index] }))
		.filter((entry) => entry.text);
	const labelled = entries.filter((entry) => REFERENCE_LABEL.test(entry.text)).length * 2 >= entries.length;
	const merged: typeof entries = [];
	for (const entry of entries) {
		const previous = merged.at(-1);
		const continuation =
			previous !== undefined &&
			((labelled && !REFERENCE_LABEL.test(entry.text)) ||
				(/^\p{Ll}/u.test(entry.text) && !NAME_PARTICLE.test(entry.text)) ||
				(!labelled && !YEAR.test(previous.text) && previous.text.endsWith('.')));
		if (!continuation) merged.push(entry);
		else {
			previous.text = `${previous.text} ${entry.text}`;
			previous.lines.push(...entry.lines);
		}
	}
	const references: Reference[] = [];
	const taken = new Set<number>();
	for (const entry of merged) {
		if (references.length === MAX_REFERENCES) break;
		const match = REFERENCE_LABEL.exec(entry.text);
		const label = cleanText(match?.[1] ?? match?.[2] ?? '') || null;
		const text = (match && entry.text.slice(match[0].length).trim()) || entry.text;
		// A panel letter or a stray line is not an entry: one names its year, or at least its label and a title.
		if (text.length < MIN_REFERENCE_CHARS || (!label && !YEAR.test(text))) continue;
		const { doi = null, arxivId = null } = paperIdentityFromText(text) ?? {};
		references.push({ label, text, doi, arxivId, title: null, year: null, authors: null, venue: null });
		for (const line of entry.lines) taken.add(line);
	}
	return { references, body: lines.filter((_, index) => !taken.has(index)).join('\n') };
}

const fold = (value: string) => value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();

/** How the body's citations find their entries: by printed label, and by an author's surname and year. */
function citationIndex(references: readonly Reference[]) {
	const byLabel = new Map<string, number>();
	const byYear = new Map<string, { ordinal: number; suffix: string; authors: string }[]>();
	references.forEach((reference, index) => {
		const ordinal = index + 1;
		if (reference.label && !byLabel.has(reference.label)) byLabel.set(reference.label, ordinal);
		const year = YEAR.exec(reference.text);
		if (!year) return;
		const entries = byYear.get(year[1]!) ?? [];
		entries.push({ ordinal, suffix: year[2] ?? '', authors: fold(reference.text.slice(0, year.index)) });
		byYear.set(year[1]!, entries);
	});
	/** The entry a surname and year name: the one whose author list puts that surname first, if only one does. */
	const authorYear = (surname: string, year: string, suffix: string): number | null => {
		const name = new RegExp(`(?<!\\p{L})${fold(surname).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?!\\p{L})`, 'u');
		let best: { ordinal: number; suffix: string }[] = [];
		let first = Infinity;
		for (const entry of byYear.get(year) ?? []) {
			const at = entry.authors.search(name);
			if (at < 0 || at > first) continue;
			if (at < first) best = [];
			first = at;
			best.push(entry);
		}
		if (best.length > 1 && suffix) best = best.filter((entry) => entry.suffix === suffix);
		return best.length === 1 ? best[0]!.ordinal : null;
	};
	/** The entries a printed marker names (`12`, `3–5, 9`, `Aba16`), or null unless every part names one. */
	const labels = (marker: string): number[] | null => {
		const ordinals: number[] = [];
		for (const part of marker.split(/\s*[,;]\s*/u)) {
			const range = /^(\d{1,4})\s*[–—−-]\s*(\d{1,4})$/u.exec(part);
			const [from, to] = range ? [Number(range[1]), Number(range[2])] : [];
			if (from !== undefined && to !== undefined && to > from && to - from <= MAX_RANGE) {
				for (let number = from; number <= to; number++) {
					const ordinal = byLabel.get(String(number));
					if (!ordinal) return null;
					ordinals.push(ordinal);
				}
				continue;
			}
			const ordinal = byLabel.get(part.trim());
			if (!ordinal) return null;
			ordinals.push(ordinal);
		}
		return ordinals.length ? ordinals : null;
	};
	return { authorYear, labels };
}

type CitationIndex = ReturnType<typeof citationIndex>;

const BRACKET_MARKER = /\[([^[\]\n]{1,80})\]/g;
const AUTHOR_YEAR =
	/(?<![\p{L}])(\p{Lu}[\p{L}'’-]+)(?:\s+et\s+al\.?|\s+(?:and|&)\s+\p{Lu}[\p{L}'’-]+)?,?\s*(?:\(((?:19|20)\d{2})(\p{Ll})?\)|((?:19|20)\d{2})(\p{Ll})?)(?!\d)/gu;
const SUPERSCRIPT_MARKER = /^\s*\^\s*\{?\s*(\d[\d\s,–—−-]*?)\s*\}?\s*$/u;

/** A text's printed citations as `cite`s: a bracketed marker is replaced by them, an author and year are followed by one. */
function citeText(value: string, index: CitationIndex): PhrasingContent[] | null {
	const out: PhrasingContent[] = [];
	let changed = false;
	let rest = '';
	const flush = () => {
		let last = 0;
		for (const match of rest.matchAll(AUTHOR_YEAR)) {
			const year = match[2] ?? match[4];
			const suffix = match[3] ?? match[5] ?? '';
			const ordinal = index.authorYear(match[1]!, year!, suffix);
			if (!ordinal) continue;
			const end = match.index + match[0].length;
			out.push({ type: 'text', value: rest.slice(last, end) }, citeOf(ordinal));
			last = end;
			changed = true;
		}
		if (last < rest.length) out.push({ type: 'text', value: rest.slice(last) });
		rest = '';
	};
	let last = 0;
	for (const match of value.matchAll(BRACKET_MARKER)) {
		const ordinals = index.labels(match[1]!);
		if (!ordinals) continue;
		rest += value.slice(last, match.index);
		flush();
		out.push(...ordinals.map(citeOf));
		last = match.index + match[0].length;
		changed = true;
	}
	rest += value.slice(last);
	flush();
	return changed ? out : null;
}

/** A superscript in TeX alone (`$^{12}$`) is a citation; one opening a paragraph marks a note or an affiliation. */
const superscriptOf = (node: Nodes) => (node.type === 'inlineMath' ? (SUPERSCRIPT_MARKER.exec(node.value)?.[1] ?? null) : null);

/** Names with an affiliation's superscript every word or two are an author list, not prose citing its sources. */
function isAuthorList(block: RootContent): boolean {
	if (block.type !== 'paragraph') return false;
	if (block.children[0] && superscriptOf(block.children[0])) return true;
	const marks = block.children.filter((child) => superscriptOf(child)).length;
	return marks >= 3 && toString(block).split(/\s+/).length / marks < 6;
}

/** The body's printed citations, outside its headings and author lists, become `cite`s of their entries. */
function linkCitations(tree: Root, references: readonly Reference[]): number {
	if (!references.length) return 0;
	const index = citationIndex(references);
	let cites = 0;
	for (const block of tree.children) {
		if (block.type === 'heading' || isAuthorList(block)) continue;
		visit(block, (node, position, parent) => {
			if (!parent || position === undefined || node.type === 'link' || node.type === 'inlineCode')
				return node.type === 'link' ? SKIP : undefined;
			// A superscript set against a capital (`$^{13}$C`) is an isotope or a unit, not a citation.
			const next = parent.children[position + 1];
			const marker = next?.type === 'text' && /^\p{Lu}/u.test(next.value) ? null : superscriptOf(node);
			const replacement =
				node.type === 'text' ? citeText(node.value, index) : marker !== null ? (index.labels(marker)?.map(citeOf) ?? null) : null;
			if (!replacement) return undefined;
			cites += replacement.filter((child) => child.type === 'cite').length;
			(parent.children as PhrasingContent[]).splice(position, 1, ...replacement);
			return [SKIP, position + replacement.length];
		});
	}
	return cites;
}

/** A caption, which a page may print as a heading of its own. */
const isCaption = (block: RootContent | undefined, kind: 'figure' | 'table'): block is Paragraph | Heading =>
	(block?.type === 'paragraph' || block?.type === 'heading') &&
	(kind === 'figure' ? FIGURE_CAPTION : TABLE_CAPTION).test(cleanText(toString(block))) &&
	toString(block).length <= MAX_CAPTION_CHARS;
const FIGURE_CAPTION = /^(?:(?:fig(?:ure)?\.?|chart|plate|scheme|extended data fig(?:ure)?\.?)\s*S?\d|\([a-z]\)\s)/iu;
const TABLE_CAPTION = /^(?:table|extended data table)\s*S?[\dIVX]/iu;

/**
 * Each picture's size, so the reader holds its place, and a figure or a table with the caption the page printed below
 * it (or a table's above it) as one captioned `container`, as a web page's `<figure>` is.
 */
function captionFigures(tree: Root, pictures: ReadonlyMap<string, PictureLike>): void {
	const byUrl = new Map([...pictures.values()].map((picture) => [picture.url, picture]));
	const blocks: RootContent[] = [];
	const children = tree.children;
	for (let index = 0; index < children.length; index++) {
		const block = children[index]!;
		const [image] = block.type === 'paragraph' ? block.children : [];
		const figure = block.type === 'paragraph' && block.children.length === 1 && image?.type === 'image';
		if (figure) {
			const picture = byUrl.get(image.url);
			if (picture?.width && picture.height) Object.assign(image, { width: picture.width, height: picture.height } satisfies Partial<Image>);
		}
		const kind = figure ? 'figure' : block.type === 'table' ? 'table' : null;
		const next = children[index + 1];
		const previous = blocks.at(-1);
		// A figure's caption is printed below it. A table's is above it as often, and one above is its own where one
		// below may be the next table's.
		const above = kind === 'table' && isCaption(previous, 'table') ? previous : undefined;
		const caption = above ?? (kind && isCaption(next, kind) ? next : undefined);
		if (caption === next) index++;
		else if (caption) blocks.pop();
		if (!kind || !caption) blocks.push(block);
		else
			blocks.push({
				type: 'container',
				kind,
				children: [block as BlockContent, { type: 'caption', children: [{ type: 'paragraph', children: caption.children }] }],
			});
	}
	tree.children = blocks;
}

/** A PDF's own outline, the bookmarks its typesetter wrote, in reading order: each entry's title and how deep it sits, from 0. */
export const PdfOutlineSchema = z.array(z.object({ depth: z.number().int().nonnegative(), title: z.string() })).max(2_000);
export type PdfOutline = z.infer<typeof PdfOutlineSchema>;

/** A section's number as a paper prints it before the title: `5`, `5.2`, `4.4.1.`, and an appendix's `A.1`. */
const SECTION_NUMBER = /^(\d{1,2}(?:\.\d{1,2})*|[A-Z](?:\.\d{1,2})+)\.?\s+\S/u;
/** A section numbered in roman numerals, whose parts are lettered and numbered anew under each. */
const ROMAN_SECTION = /^[IVXL]+\.\s+\S/u;
/** Any number or letter a heading is listed by, which an outline's entry may leave out or print otherwise. */
const LISTED_BY = /^(?:\d{1,3}(?:\.\d{1,2})*\.?|[A-Z](?:\.\d{1,2})+\.?|[IVXL]+\.|[A-Z]\.)\s+(?=\S)/u;
/** Fewer headings ranked than this are not an outline to go by. */
const OUTLINE_SECTIONS = 3;

/** A heading's words alone, as its page and its PDF's outline both give them: without its number, case, marks or spacing. */
function headingWords(text: string): string {
	const plain = text
		.normalize('NFKC')
		.replace(/[\u200B-\u200D\uFEFF\u00AD]/gu, '')
		.trim();
	const words = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
	return words(plain.replace(LISTED_BY, '')) || words(plain);
}

/**
 * How deep the PDF's own outline sets each heading it names, by the heading's place among `texts`. The headings and the
 * entries that match are the longest run of both that names the same things in the same order, so a title repeated
 * ("Conclusions" under each part) is the entry at its own place. A section is the least depth that two matched
 * entries share, ranked 2: an entry above it, the document's title over all the rest, is ranked less. Null when the
 * outline names too few headings to go by, as one of a slide deck's slides or a journal's figures does.
 */
function outlineRanks(texts: readonly string[], outline: PdfOutline): Map<number, number> | null {
	if (outline.length < OUTLINE_SECTIONS || texts.length > 2_000) return null;
	const headings = texts.map(headingWords);
	const entries = outline.map(({ title }) => headingWords(title));
	const same = (heading: number, entry: number) => headings[heading] !== '' && headings[heading] === entries[entry];
	const width = entries.length + 1;
	// run[heading * width + entry]: the longest run among the headings and entries from these on.
	const run = new Uint16Array((headings.length + 1) * width);
	for (let heading = headings.length - 1; heading >= 0; heading--) {
		for (let entry = entries.length - 1; entry >= 0; entry--) {
			run[heading * width + entry] = same(heading, entry)
				? run[(heading + 1) * width + entry + 1]! + 1
				: Math.max(run[(heading + 1) * width + entry]!, run[heading * width + entry + 1]!);
		}
	}
	if (run[0]! < OUTLINE_SECTIONS) return null;
	const depths = new Map<number, number>();
	for (let heading = 0, entry = 0; heading < headings.length && entry < entries.length;) {
		if (same(heading, entry)) depths.set(heading++, outline[entry++]!.depth);
		else if (run[(heading + 1) * width + entry]! >= run[heading * width + entry + 1]!) heading++;
		else entry++;
	}
	const matched = [...depths.values()];
	const shared = matched.filter((depth, index) => matched.indexOf(depth) !== index);
	const section = Math.min(...(shared.length ? shared : matched));
	return new Map([...depths].map(([heading, depth]) => [heading, depth - section + 2]));
}

/**
 * How deep its section number sets each numbered heading (`5` a section, `5.2` under it), where the numbers run as one
 * outline, from the first section up and never back. Null for a body numbered otherwise: in roman numerals, or anew
 * under each part.
 */
function numberRanks(texts: readonly string[]): Map<number, number> | null {
	const numbers = texts.map((text) => SECTION_NUMBER.exec(text)?.[1]);
	const sections = numbers.flatMap((number) => (number && /^\d/.test(number) ? [Number.parseInt(number, 10)] : []));
	const outline =
		sections.length >= OUTLINE_SECTIONS &&
		new Set(sections).size > 1 &&
		(sections[0] ?? 0) <= 2 &&
		sections.every((section, index) => section >= (sections[index - 1] ?? 0)) &&
		texts.filter((text) => ROMAN_SECTION.test(text)).length < OUTLINE_SECTIONS;
	if (!outline) return null;
	return new Map(numbers.flatMap((number, index) => (number ? [[index, number.split('.').length + 1]] : [])));
}

/**
 * Sets headings as deep as the document itself says. The OCR ranks a heading by how it looks on its own page, so one
 * page's `5.2` is read as a section and another's `References` as the title. The PDF's own outline says how deep each
 * heading it names sits; a PDF without one, or with one of something else, is ranked by its section numbers. A heading
 * neither names moves as the ranked heading before it did, never above a section, and what comes before the first
 * ranked heading stays as read. An outline names every heading down to some depth, so one it leaves out also stays
 * inside the section that the named headings on both sides of it share: between two parts of a section it is under
 * that section, and after the last section it may be one. Numbers leave out whole sections, an appendix or the
 * references, so they say no such thing. A heading the outline sets over the sections, the title, stays a title where
 * it was read as one and is otherwise no deeper than a section. A body with neither keeps the OCR's ranks.
 */
function rankHeadings(tree: Root, outline: PdfOutline) {
	const headings = tree.children.filter((block): block is Heading => block.type === 'heading');
	const texts = headings.map((heading) => toString(heading).trim());
	const named = outlineRanks(texts, outline);
	const ranks = named ?? numberRanks(texts);
	if (!ranks) return;
	// The rank of the ranked heading after each: a section's, after the last.
	const after: number[] = [];
	for (let index = headings.length - 1, next = 2; index >= 0; index--) {
		after[index] = next;
		next = Math.max(2, ranks.get(index) ?? next);
	}
	let before: { rank: number; moved: number } | null = null;
	for (const [index, heading] of headings.entries()) {
		const rank = ranks.get(index);
		if (rank === undefined && !before) continue;
		const shared = named && before ? Math.min(before.rank + 1, after[index] ?? 2) : 2;
		const within = Math.max(heading.depth + (before?.moved ?? 0), shared);
		const ranked = Math.min(rank === undefined ? within : Math.max(rank, Math.min(heading.depth, 2)), 6) as Heading['depth'];
		if (rank !== undefined) before = { rank: ranked, moved: ranked - heading.depth };
		heading.depth = ranked;
	}
}

/** The body says where its bibliography stands: under its heading, where the entries were. */
function placeBibliography(tree: Root) {
	const heading = tree.children.findIndex((block) => block.type === 'heading' && isReferencesHeading(toString(block)));
	tree.children.splice(heading < 0 ? tree.children.length : heading + 1, 0, { type: 'bibliography' });
}

/** The first page's first heading that is not a section of its own. */
function firstPageTitle(document: OcrDocument): string | null {
	for (const line of document.pages[0]?.markdown.split('\n') ?? []) {
		if (!/^#{1,6}\s/.test(line)) continue;
		const heading = parseMarkdown(texDelimiters(line)).children[0] as Heading | undefined;
		const text = cleanText(heading ? toString(heading) : '');
		if (text && !/^(?:abstract|summary|introduction|contents|open access|article|research article|\d)/iu.test(text))
			return text.slice(0, MAX_TITLE_CHARS);
	}
	return null;
}

/**
 * A PDF's OCR as a body: its pages joined, pictures at their hosted addresses with their captions, headings as deep as
 * the PDF's `outline` or their numbers say, TeX as math, footnotes after their page's text, and printed citations as
 * `cite`s of its bibliography. The bibliography's entries are `references` alone: the body marks where they stood.
 */
export function normalizeOcrPdf(document: OcrDocument, pictures: ReadonlyMap<string, PictureLike>, outline: PdfOutline) {
	const { references, body } = bibliography(joinPages(document, pictures));
	const tree = parseMarkdown(body);
	rankHeadings(tree, outline);
	if (references.length) placeBibliography(tree);
	captionFigures(tree, pictures);
	const cites = linkCitations(tree, references);
	const first = document.pages[0];
	const paperIdentifierText = [first?.header, first?.markdown, first?.footer].filter(Boolean).join('\n').slice(0, 20_000).trim() || null;
	return {
		tree,
		references,
		title: firstPageTitle(document),
		paperIdentifierText,
		parse: { pages: document.pages.length, pictures: pictures.size, references: references.length, cites },
	};
}
