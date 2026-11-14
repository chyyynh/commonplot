// A drawing LaTeXML set in an arXiv page (TikZ, pgfplots) as a file of its own. LaTeXML writes the drawing's text as
// HTML inside <foreignObject>, laid out by arXiv's stylesheet; an image host keeps only SVG's own elements, so each
// text box is written again as SVG text where TeX placed it.
import type { Element, ElementContent, Root } from 'hast';
import { fromHtml } from 'hast-util-from-html';
import { toHtml } from 'hast-util-to-html';

/** arXiv's root font size, and the size its stylesheet gives a drawing's text that sets none. */
const ROOT_PX = 16;
const DEFAULT_TEXT_EM = 0.82;
const LEADING = 1.2;
/** A drawing narrower than this is a mark in a line of text, not a figure. */
const MIN_DRAWING_WIDTH = 60;

type Font = Readonly<{ size: number; fill: string; bold?: boolean; italic?: boolean; family?: string; shift?: number }>;
type Run = Font & { text: string };
type Line = Readonly<{ runs: Run[]; anchor: 'start' | 'middle' | 'end' }>;

const classed = (node: Element, name: string) => Array.isArray(node.properties.className) && node.properties.className.includes(name);

function declarations(node: Element): Record<string, string> {
	return Object.fromEntries(
		String(node.properties.style ?? '')
			.split(';')
			.map((declaration) => declaration.split(/:(.*)/su).map((part) => part.trim()))
			.filter(([property, value]) => property && value),
	);
}

/** A CSS length in pixels, an `em` or `%` against `em`. */
function pixels(value: string | undefined, em: number): number | null {
	const match = /^(-?[\d.]+)(pt|px|em|%)?$/u.exec(value ?? '');
	if (!match) return null;
	const amount = Number(match[1]);
	return match[2] === 'pt' ? (amount * 4) / 3 : match[2] === 'em' ? amount * em : match[2] === '%' ? (amount / 100) * em : amount;
}

/** A character's advance in em, near enough to break a line where a browser would. */
function advance(character: string): number {
	if (/[⺀-鿿豈-﫿＀-￯]/u.test(character)) return 1;
	if (/[ilI.,:;'|!\s]/u.test(character)) return 0.3;
	if (/[mwMW@]/u.test(character)) return 0.85;
	return /[A-Z]/u.test(character) ? 0.65 : 0.52;
}

const widthOf = (runs: readonly Run[]) =>
	runs.reduce((width, run) => width + [...run.text].reduce((sum, character) => sum + advance(character), 0) * run.size, 0);

const ACCENTS: Record<string, string> = { '^': '̂', ˆ: '̂', '¯': '̄', '‾': '̄', '~': '̃', '˜': '̃', '→': '⃗', '˙': '̇' };
const elements = (node: Element) => node.children.filter((child): child is Element => child.type === 'element');

/** The text of inline HTML or MathML as runs, each with its font. */
function inlineRuns(node: ElementContent, font: Font, runs: Run[]): Run[] {
	if (node.type === 'text') {
		const text = node.value.replace(/\s+/gu, ' ');
		if (text) runs.push({ ...font, text });
		return runs;
	}
	if (node.type !== 'element') return runs;
	const style = declarations(node);
	// A strut or phantom holds room for text it does not show; an annotation repeats the formula as TeX.
	if (classed(node, 'ltx_phantom') || classed(node, 'ltx_rule') || style.visibility === 'hidden' || node.tagName.startsWith('annotation'))
		return runs;
	const own: Font = {
		...font,
		...(style['--ltx-fg-color'] ? { fill: style['--ltx-fg-color'] } : {}),
		...(style['font-size'] ? { size: pixels(style['font-size'], font.size) ?? font.size } : {}),
		...(classed(node, 'ltx_font_bold') ? { bold: true } : {}),
		...(classed(node, 'ltx_font_italic') ? { italic: true } : {}),
		...(classed(node, 'ltx_font_typewriter') ? { family: 'monospace' } : {}),
		...(node.tagName === 'mi' && node.properties.mathVariant !== 'normal' && [...elementText(node)].length === 1 ? { italic: true } : {}),
	};
	if (node.tagName === 'mover' || node.tagName === 'munder') {
		const [base, mark] = elements(node);
		if (base) inlineRuns(base, own, runs);
		const accent = mark && ACCENTS[elementText(mark).trim()];
		const last = runs.at(-1);
		if (accent && last) last.text += accent;
		return runs;
	}
	if (node.tagName === 'msub' || node.tagName === 'msup' || node.tagName === 'msubsup') {
		const [base, first, second] = elements(node);
		if (base) inlineRuns(base, own, runs);
		const script = { ...own, size: own.size * 0.7 };
		const [sub, sup] = node.tagName === 'msup' ? [undefined, first] : [first, second];
		if (sub) inlineRuns(sub, { ...script, shift: (own.shift ?? 0) + own.size * 0.25 }, runs);
		if (sup) inlineRuns(sup, { ...script, shift: (own.shift ?? 0) - own.size * 0.4 }, runs);
		return runs;
	}
	for (const child of node.children) inlineRuns(child, own, runs);
	// The cells of a row would otherwise run together.
	if (classed(node, 'ltx_td') || classed(node, 'ltx_th') || classed(node, 'ltx_tikzmatrix_col')) runs.push({ ...font, text: '  ' });
	return runs;
}

function elementText(node: Element): string {
	return node.children.map((child) => (child.type === 'text' ? child.value : child.type === 'element' ? elementText(child) : '')).join('');
}

const BLOCK_CLASSES = ['ltx_p', 'ltx_para', 'ltx_minipage', 'ltx_parbox', 'ltx_tr', 'ltx_tikzmatrix_row'];
const isBlock = (node: Element) => node.tagName === 'p' || node.tagName === 'div' || BLOCK_CLASSES.some((name) => classed(node, name));
const holdsBlock = (node: Element): boolean => elements(node).some((child) => isBlock(child) || holdsBlock(child));

/** The lines a text box stacks: its paragraphs, table rows and forced breaks. */
function stackedLines(node: Element, font: Font, anchor: Line['anchor'], lines: Line[]): Line[] {
	let runs: Run[] = [];
	const flush = () => {
		if (runs.some((run) => run.text.trim())) lines.push({ runs, anchor });
		runs = [];
	};
	for (const child of node.children) {
		if (child.type === 'element' && (child.tagName === 'br' || classed(child, 'ltx_break'))) flush();
		else if (child.type === 'element' && (isBlock(child) || holdsBlock(child))) {
			flush();
			const style = declarations(child);
			const centered = classed(child, 'ltx_align_center') || classed(child, 'ltx_centering');
			stackedLines(
				child,
				{
					...font,
					...(style['--ltx-fg-color'] ? { fill: style['--ltx-fg-color'] } : {}),
					...(classed(child, 'ltx_font_bold') ? { bold: true } : {}),
				},
				centered ? 'middle' : classed(child, 'ltx_align_right') ? 'end' : anchor,
				lines,
			);
		} else if (child.type !== 'element' || (child.tagName !== 'img' && child.tagName !== 'svg')) inlineRuns(child, font, runs);
	}
	flush();
	return lines;
}

function wrapped(line: Line, width: number): Line[] {
	if (!width || widthOf(line.runs) <= width) return [line];
	const lines: Run[][] = [[]];
	let used = 0;
	for (const run of line.runs) {
		for (const word of run.text.split(/(?<=\s)/u)) {
			const piece = { ...run, text: word };
			const length = widthOf([piece]);
			if (used + length > width && lines.at(-1)!.length) {
				lines.push([]);
				used = 0;
			}
			lines.at(-1)!.push(piece);
			used += length;
		}
	}
	return lines.map((runs) => ({ runs, anchor: line.anchor }));
}

const escaped = (text: string) => text.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;');
const attribute = (text: string) => escaped(text).replace(/"/gu, '&quot;');

function spans(runs: readonly Run[]): string {
	let shift = 0;
	const written = runs.map((run) => {
		const dy = (run.shift ?? 0) - shift;
		shift = run.shift ?? 0;
		const attributes = [
			dy ? `dy="${dy.toFixed(2)}"` : '',
			`font-size="${run.size.toFixed(2)}"`,
			`fill="${attribute(run.fill)}"`,
			run.bold ? 'font-weight="bold"' : '',
			run.italic ? 'font-style="italic"' : '',
			run.family ? `font-family="${run.family}"` : '',
		];
		// A space at a run's edge is a no-break one: a host that reformats the file trims an ordinary one away.
		return `<tspan ${attributes.filter(Boolean).join(' ')}>${escaped(run.text.replace(/^ | $/gu, '\u00A0'))}</tspan>`;
	});
	return written.join('') + (shift ? `<tspan dy="${(-shift).toFixed(2)}"></tspan>` : '');
}

/** A text box as SVG text in the box's own coordinates: one line on the baseline TeX gave it, several down from its top. */
function boxText(box: Element): string {
	const style = declarations(box);
	const size = pixels(style['font-size'], ROOT_PX) ?? ROOT_PX * DEFAULT_TEXT_EM;
	const height = Number(box.properties.height) || 0;
	const width = pixels(style['--ltx-fo-width'], size) ?? (Number(box.properties.width) || 0);
	const depth = pixels(style['--ltx-fo-depth'], size) ?? 0;
	const lines = stackedLines(box, { size, fill: '#000000' }, 'start', []).flatMap((line) => wrapped(line, width * 1.02));
	if (!lines.length) return '';
	const first = lines.length === 1 ? height - depth : Math.min(size * 0.95, height);
	// Every run carries its own size and the line itself none: a host that indents the file puts white space between
	// the runs, which then has no width.
	const text = lines.map(({ runs, anchor }, index) => {
		const x = anchor === 'middle' ? width / 2 : anchor === 'end' ? width : 0;
		return `<text x="${x.toFixed(2)}" y="${(first + index * size * LEADING).toFixed(2)}" text-anchor="${anchor}" font-family="sans-serif" font-size="0" stroke="none">${spans(runs)}</text>`;
	});
	const transform = typeof box.properties.transform === 'string' ? ` transform="${attribute(box.properties.transform)}"` : '';
	return `<g${transform}>${text.join('')}</g>`;
}

const DROPPED = new Set(['script', 'style', 'iframe', 'object', 'embed', 'audio', 'video']);

function standalone(svg: Element): string {
	const drawing = structuredClone(svg);
	const texts: string[] = [];
	const rewrite = (node: Element) => {
		node.children = node.children.flatMap((child): ElementContent[] => {
			if (child.type !== 'element') return child.type === 'text' ? [child] : [];
			if (child.tagName === 'foreignObject') return [{ type: 'comment', value: `text:${texts.push(boxText(child)) - 1}` }];
			if (DROPPED.has(child.tagName)) return [];
			rewrite(child);
			// A link's drawing stays; the link, like every class, id-less script hook and custom property, means nothing in a file.
			if (child.tagName === 'a') return child.children;
			const { className: _className, style, ...properties } = child.properties;
			const kept = String(style ?? '')
				.split(';')
				.filter((declaration) => declaration.trim() && !declaration.trim().startsWith('--'))
				.join(';');
			child.properties = Object.fromEntries(
				Object.entries({ ...properties, ...(kept ? { style: kept } : {}) }).filter(([name]) => !/^on/iu.test(name)),
			);
			return [child];
		});
	};
	rewrite(drawing);
	const { width, height, viewBox } = drawing.properties;
	drawing.properties = { xmlns: 'http://www.w3.org/2000/svg', width, height, viewBox, overflow: 'visible' };
	// A drawing is made for a white page; a reader's dark surface would swallow its black lines.
	drawing.children.unshift({
		type: 'element',
		tagName: 'rect',
		properties: { width: '100%', height: '100%', fill: '#ffffff' },
		children: [],
	});
	return toHtml(drawing, { space: 'svg', closeSelfClosing: true, closeEmptyElements: true }).replace(
		/<!--text:(\d+)-->/gu,
		(_match, index: string) => texts[Number(index)] ?? '',
	);
}

/**
 * Each drawing of an arXiv page's article in document order, as a standalone SVG file, or null for one too small to be
 * a figure. The page is read with the HTML parser the standard describes, which keeps SVG's own element names.
 */
export function latexmlDrawings(html: string): (string | null)[] {
	const drawings: (string | null)[] = [];
	const visit = (node: Root | Element, inArticle: boolean) => {
		for (const child of node.children) {
			if (child.type !== 'element') continue;
			if (inArticle && child.tagName === 'svg' && classed(child, 'ltx_picture')) {
				drawings.push(Number(child.properties.width) >= MIN_DRAWING_WIDTH ? standalone(child) : null);
				continue;
			}
			visit(child, inArticle || (child.tagName === 'article' && classed(child, 'ltx_document')));
		}
	};
	visit(fromHtml(html), false);
	return drawings;
}
