import type { WorkflowStep } from 'cloudflare:workers';
import { NonRetryableError } from 'cloudflare:workflows';
import type { Element as HastElement } from 'hast';
import { toText } from 'hast-util-to-text';
import { DOMParser } from 'linkedom';
import type { FootnoteDefinition, Nodes, Parents, PhrasingContent, Root } from 'mdast';
import { toString } from 'mdast-util-to-string';
import { keyImageOwner } from '../contracts/image-mapping';
import { type Container, captionedFigure, carried, citeOf, cleanText, htmlToMdast, resourceBody } from '../contracts/markdown';
import { paperIdentityFromText } from '../contracts/paper-identity';
import { parseReferenceCitation } from '../contracts/reference-citation';
import { crawlerUserAgent } from '../services/response';
import { errorMessage, fetchOk, limitByteStream } from '../services/response';
import { stepJson } from '../services/workflow-step';
import { hostPdfFigures, MAX_PDF_BYTES } from '../services/zotero-sdt-service.ts';

const ARXIV_HTML_STEP = { retries: { limit: 2, delay: '10 seconds', backoff: 'exponential' }, timeout: '120 seconds' } as const;
const ARXIV_HTML_TIMEOUT_MS = 60_000;
const ARXIV_HTML_MAX_BYTES = 40 * 1024 * 1024;
const ARXIV_USER_AGENT = crawlerUserAgent();
const MIN_ARXIV_BODY_CHARS = 2_000;
const MAX_REFERENCES = 1_000;
const MAX_FIGURE_ALT_CHARS = 500;
const MIN_PICTURE_PIXELS = 24;
/** A drawing is a box of text when one of its pieces of text is this long and this share of all it holds. */
const BOXED_TEXT_MIN_CHARS = 100;
const BOXED_TEXT_MIN_SHARE = 0.75;
/** The PDF is parsed and its figures drawn by a container that may be starting. */
const PDF_FIGURES_STEP = { retries: { limit: 2, delay: '10 seconds', backoff: 'exponential' }, timeout: '300 seconds' } as const;
/** Front matter the paper's metadata already describes, and LaTeXML conversion residue. */
const REMOVED_SELECTORS = [
	'h1.ltx_title_document',
	'.ltx_authors',
	'.ltx_dates',
	'.ltx_classification',
	'.ltx_keywords',
	'.ltx_TOC',
	'.ltx_ERROR',
	'.ltx_note_frontmatter',
	'.ltx_bibliography',
	'.ltx_pagination',
	'.ltx_rule',
	// A drawing LaTeX made, its text astray in the page; one that only frames text is already that text
	// (`unboxText`). linkedom also writes an empty <span> inside <svg> as self-closing, which HTML parsers read as
	// open: the <svg> never ends, and every section after it would vanish with the figure.
	'svg',
	'script',
	'style',
	'button',
].join(', ');

type Dom = ReturnType<DOMParser['parseFromString']>;
type DomElement = NonNullable<ReturnType<Dom['querySelector']>>;

/**
 * A formula's TeX. LaTeXML keeps the `$…$` that a unit macro such as siunitx's opens inside it
 * (`1\,$\mathrm{m}\mathrm{i}\mathrm{n}$`), which KaTeX cannot read; inside a formula they only toggle a mode, so
 * they are dropped.
 */
function mathTex(math: DomElement): string {
	const tex = cleanText(math.getAttribute('alttext') ?? math.querySelector('annotation[encoding="application/x-tex"]')?.textContent);
	return tex.replace(/(?<!\\)\$/g, '');
}

/** An inline span the Markdown conversion turns into one math or footnote node; spans keep the spaces around them. */
function markerElement(document: Dom, attributes: Record<string, string>) {
	const element = document.createElement('span', {});
	for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, value);
	// An empty span would let whitespace collapsing join the words on either side of it.
	element.textContent = '·';
	return element;
}

function bibliography(document: Dom) {
	const items = [...document.querySelectorAll('.ltx_bibliography li.ltx_bibitem')].slice(0, MAX_REFERENCES);
	return items.flatMap((item) => {
		const id = item.getAttribute('id');
		if (!id) return [];
		const tag = cleanText(item.querySelector('.ltx_tag_bibitem')?.textContent);
		// The column holds 64 characters; a longer tag is not a citation label.
		const bare = tag.replace(/^[[(](.*)[\])]$/u, '$1');
		const label = bare && bare.length <= 64 ? bare : null;
		// The entry itself; LaTeXML appends "External Links:" and back-links to the citing sections ("Cited by: §1").
		const blocks = [...item.querySelectorAll('.ltx_bibblock')].filter(
			(block) => !block.classList.contains('ltx_bib_cited') && !block.querySelector('.ltx_bib_links'),
		);
		const text = cleanText(blocks.map((block) => block.textContent).join(' '));
		if (!text) return [];
		// Only absolute links identify the cited work; a back-link resolves to this paper itself.
		const links = [...item.querySelectorAll('a[href]')].flatMap((link) => {
			const url = link.closest('.ltx_bib_cited') ? null : URL.parse(link.getAttribute('href') ?? '');
			return url && /^https?:$/u.test(url.protocol) ? [url.toString()] : [];
		});
		const identity = paperIdentityFromText([text, ...links].join(' '));
		const marked = (selector: string) => cleanText(item.querySelector(selector)?.textContent) || undefined;
		return [
			{
				id,
				label,
				text,
				doi: identity?.doi ?? null,
				arxivId: identity?.arxivId ?? null,
				...parseReferenceCitation(text, { authors: marked('.ltx_bib_author'), title: marked('.ltx_bib_title'), year: tag }),
			},
		];
	});
}

/** Typewriter text set a word a span reads as one run of code, not a row of them. */
function joinCode(node: Parents): void {
	const children: Nodes[] = [];
	for (const child of node.children as Nodes[]) {
		const previous = children.at(-1);
		const before = children.at(-2);
		if (child.type === 'inlineCode' && previous?.type === 'inlineCode') previous.value += child.value;
		else if (child.type === 'inlineCode' && previous?.type === 'text' && !previous.value.trim() && before?.type === 'inlineCode') {
			before.value += previous.value + child.value;
			children.pop();
		} else {
			if ('children' in child) joinCode(child);
			children.push(child);
		}
	}
	node.children = children as typeof node.children;
}

function arxivMdast(html: string): Root {
	const tree = htmlToMdast(html, {
		handlers: {
			figure: captionedFigure,
			span(state, node: HastElement) {
				const { dataMath, dataDisplay, dataCites, dataNote } = node.properties;
				if (typeof dataMath === 'string') return { type: dataDisplay === 'block' ? 'math' : 'inlineMath', value: dataMath };
				if (typeof dataCites === 'string') return dataCites.split(' ').map((ordinal) => carried(citeOf(Number(ordinal))));
				if (typeof dataNote === 'string') return { type: 'footnoteReference', identifier: dataNote };
				// LaTeXML sets \textbf, \textit and \texttt as classes on a span.
				const fonts = Array.isArray(node.properties.className) ? node.properties.className : [];
				if (fonts.includes('ltx_font_typewriter') && !node.children.some((child) => child.type === 'element'))
					return { type: 'inlineCode', value: toText(node) };
				// A font holds until a span inside sets it back: a caption is one bold span whose every sentence after the
				// first is `ltx_font_medium`, so each child takes the font only while it does not undo it.
				const styled = (type: 'strong' | 'emphasis', undone: string) =>
					node.children.flatMap((child): PhrasingContent[] => {
						const converted = state.all({ ...node, children: [child] }) as PhrasingContent[];
						const plain =
							(child.type === 'element' && Array.isArray(child.properties.className) && child.properties.className.includes(undone)) ||
							!converted.some((part) => part.type !== 'text' || part.value.trim());
						return plain ? converted : [{ type, children: converted }];
					});
				if (fonts.includes('ltx_font_bold')) return styled('strong', 'ltx_font_medium');
				if (fonts.includes('ltx_font_italic')) return styled('emphasis', 'ltx_font_upright');
				return state.all(node);
			},
		},
	});
	joinCode(tree);
	return tree;
}

/** Visible text with math as its TeX source, for image descriptions. */
function readableText(element: DomElement | null | undefined): string {
	if (!element) return '';
	const copy = element.cloneNode(true) as DomElement;
	for (const marked of copy.querySelectorAll('span[data-math], span[data-cites], span[data-note]')) {
		const tex = marked.getAttribute('data-math');
		if (tex) marked.textContent = tex;
		else marked.remove();
	}
	return cleanText(copy.textContent);
}

/** The pieces of text a drawing sets itself, not those of a drawing inside it. */
function drawnTexts(drawing: DomElement): DomElement[] {
	return [...drawing.querySelectorAll('foreignObject')].filter((text) => text.closest('svg') === drawing);
}

/** A drawing's text as blocks of the page: each piece in turn, a box drawn inside one as its text too. */
function drawnText(document: Dom, drawing: DomElement, tag: 'blockquote' | 'div'): DomElement {
	const box = document.createElement(tag, {});
	// Inside a drawing linkedom writes an empty element as self-closing, which HTML reads as left open unless the
	// element is one that never holds anything.
	box.innerHTML = drawnTexts(drawing)
		.map((text) => `<div>${text.innerHTML.replace(/<(?!(?:br|img|hr|wbr)\b)([a-z][\w-]*)([^<>]*?)\s*\/>/giu, '<$1$2></$1>')}</div>`)
		.join('');
	for (const inner of box.querySelectorAll('svg')) {
		if (!inner.isConnected || inner.parentElement?.closest('svg')) continue;
		unwrapped(inner).replaceWith(drawnText(document, inner, 'div'));
	}
	for (const piece of Array.from(box.children) as DomElement[]) {
		// A line of verbatim text is a paragraph of its own, and an empty one a blank line.
		const lines = [...piece.querySelectorAll('.ltx_p')].filter((line) => !line.parentElement?.closest('.ltx_p'));
		if (lines.length && lines.every((line) => !cleanText(line.textContent) || line.querySelector('.ltx_verbatim'))) {
			const code = document.createElement('code', {});
			code.textContent = lines.map((line) => (line.textContent ?? '').replace(/\s*\n\s*/gu, '').trimEnd()).join('\n');
			const block = document.createElement('pre', {});
			block.append(code);
			piece.replaceWith(block);
			continue;
		}
		// The page sets a box's paragraphs and listings as spans, since they stand inside a drawing.
		for (const [selector, blockTag] of [
			['span.ltx_p', 'p'],
			['span.ltx_listing', 'div'],
		] as const) {
			for (const span of piece.querySelectorAll(selector)) {
				if (span.querySelector(selector)) continue;
				const block = document.createElement(blockTag, {});
				block.className = span.className;
				block.append(...span.childNodes);
				span.replaceWith(block);
			}
		}
	}
	return box;
}

/** The page wraps a drawing in an inline box, which a block of text cannot stand inside. */
function unwrapped(drawing: DomElement): DomElement {
	const wrapper = drawing.parentElement;
	return wrapper?.classList.contains('ltx_inline-block') && wrapper.children.length === 1 ? wrapper : drawing;
}

/**
 * A framed box of text (a prompt, a takeaway, a problem statement) reaches the page as a drawing: the frame, and the
 * text as page markup set inside it. That text is the paper's own, so the box becomes a quotation of it, or a code
 * block where the paper set it verbatim. A diagram's text is many short labels, and stays with its drawing.
 */
function unboxText(document: Dom, article: DomElement): void {
	for (const drawing of article.querySelectorAll('svg')) {
		if (!drawing.isConnected || drawing.parentElement?.closest('svg')) continue;
		const lengths = drawnTexts(drawing).map((text) => cleanText(text.textContent).length);
		const longest = Math.max(0, ...lengths);
		if (longest < BOXED_TEXT_MIN_CHARS || longest < BOXED_TEXT_MIN_SHARE * lengths.reduce((sum, length) => sum + length, 0)) continue;
		const quote = drawnText(document, drawing, 'blockquote');
		const only = quote.children.length === 1 && quote.firstElementChild?.tagName === 'PRE' ? quote.firstElementChild : quote;
		unwrapped(drawing).replaceWith(only);
	}
}

/** Convert arXiv's LaTeXML rendering to the document shape PDF parsing produces. */
function arxivHtmlDocument(html: string, url: string) {
	const document = new DOMParser().parseFromString(html, 'text/html');
	const article = document.querySelector('article.ltx_document');
	if (!article) return null;
	const title =
		cleanText(article.querySelector('h1.ltx_title_document')?.textContent) || cleanText(document.querySelector('title')?.textContent);
	// A person block runs name, affiliation, and address together; the name ends at the first line break.
	const authors = [...article.querySelectorAll('.ltx_authors .ltx_personname')].flatMap((person) => {
		let name = '';
		for (const node of person.childNodes) {
			if (node.nodeName.toLowerCase() === 'br') break;
			// Affiliation marks are notes, superscripts, or math.
			if (['math', 'sup'].includes(node.nodeName.toLowerCase()) || (node as DomElement).classList?.contains('ltx_note')) continue;
			name += node.textContent ?? '';
		}
		const author = cleanText(name)
			.replace(/[\d,*†‡§¶∗]+$/u, '')
			.trim();
		return author && author.length <= 80 ? [author] : [];
	});
	const references = bibliography(document);
	// A citation marker carries its reference's ordinal, which the Markdown conversion makes a `cite`.
	const referenceKeys = new Map(references.map(({ id }, index) => [id, String(index + 1)]));
	const notes: { id: string; html: string }[] = [];

	unboxText(document, article);
	for (const element of article.querySelectorAll(REMOVED_SELECTORS)) element.remove();
	// A listing is set a token a span, its lines numbered: its text is one code block, and one set inline is code.
	for (const number of article.querySelectorAll('.ltx_tag_listingline')) number.remove();
	for (const listing of article.querySelectorAll('div.ltx_listing')) {
		const code = document.createElement('code', {});
		// A line's own text is in its spans; what lies between them is the page's indentation.
		code.textContent = [...listing.querySelectorAll('.ltx_listingline')]
			.map((line) => [...line.children].map((token) => token.textContent ?? '').join(''))
			.join('\n');
		const block = document.createElement('pre', {});
		block.append(code);
		listing.replaceWith(block);
	}
	for (const line of article.querySelectorAll('.ltx_listingline')) {
		const code = document.createElement('code', {});
		code.textContent = line.textContent ?? '';
		line.replaceWith(code);
	}
	// LaTeXML prints each item's bullet or number as text, which the list itself already shows; a label an author
	// chose, such as "(a)", stays.
	for (const tag of article.querySelectorAll('li > .ltx_tag_item')) {
		if (/^(?:[•∙◦–\-*]?|\(?\d+[.)]?)$/u.test(cleanText(tag.textContent))) tag.remove();
	}
	for (const heading of article.querySelectorAll('h6.ltx_title_abstract')) {
		const replacement = document.createElement('h2', {});
		replacement.textContent = cleanText(heading.textContent) || 'Abstract';
		heading.replaceWith(replacement);
	}
	// Display equations are tables of cells (of spans, in a box of text); one TeX block per equation keeps its number
	// as \tag.
	for (const table of article.querySelectorAll('.ltx_eqn_table')) {
		const rows = [...table.querySelectorAll('.ltx_eqn_row')]
			.map((row) => [...row.querySelectorAll('math')].map(mathTex).filter(Boolean).join(' '))
			.filter(Boolean);
		const tag = cleanText(table.querySelector('.ltx_tag_equation')?.textContent).replace(/^\((.*)\)$/u, '$1');
		const tex = rows.length > 1 ? `\\begin{gathered}${rows.join(' \\\\ ')}\\end{gathered}` : (rows[0] ?? '');
		if (tex) table.replaceWith(markerElement(document, { 'data-math': tag ? `${tex} \\tag{${tag}}` : tex, 'data-display': 'block' }));
		else table.remove();
	}
	for (const math of article.querySelectorAll('math')) {
		const tex = mathTex(math);
		if (tex) math.replaceWith(markerElement(document, { 'data-math': tex, 'data-display': math.getAttribute('display') ?? 'inline' }));
		else math.remove();
	}
	// A numeric citation becomes its footnote markers; an author-year citation keeps its words.
	for (const cite of article.querySelectorAll('cite.ltx_cite')) {
		const anchors = [...cite.querySelectorAll('a[href^="#bib."]')];
		const keys = anchors.flatMap((anchor) => referenceKeys.get(anchor.getAttribute('href')!.slice(1)) ?? []);
		if (!keys.length) continue;
		const words = cleanText(cite.textContent)
			.replace(/[\d\s[\](),;–-]/gu, '')
			.trim();
		if (!words) {
			cite.replaceWith(markerElement(document, { 'data-cites': [...new Set(keys)].join(' ') }));
			continue;
		}
		for (const anchor of anchors) {
			const key = referenceKeys.get(anchor.getAttribute('href')!.slice(1));
			const text = document.createTextNode(anchor.textContent ?? '');
			anchor.replaceWith(text);
			if (key) text.after(markerElement(document, { 'data-cites': key }));
		}
	}
	for (const note of article.querySelectorAll('.ltx_note.ltx_role_footnote')) {
		const content = note.querySelector('.ltx_note_content');
		for (const mark of content?.querySelectorAll('.ltx_note_mark, .ltx_tag_note') ?? []) mark.remove();
		const text = cleanText(content?.textContent);
		if (!text) {
			note.remove();
			continue;
		}
		const id = `arxiv-note-${notes.length + 1}`;
		notes.push({ id, html: content!.innerHTML });
		note.replaceWith(markerElement(document, { 'data-note': id }));
	}
	// Cross-references point into arXiv's page; only external links survive.
	for (const anchor of article.querySelectorAll('a[href]')) {
		const href = anchor.getAttribute('href') ?? '';
		const external = URL.parse(href, url);
		if (href.startsWith('#') || !external || !['http:', 'https:'].includes(external.protocol)) {
			anchor.replaceWith(document.createTextNode(anchor.textContent ?? ''));
		} else anchor.setAttribute('href', external.toString());
	}
	// arXiv sets a vector figure as an <object> of its SVG file, which is the figure's image.
	for (const object of article.querySelectorAll('object[data]')) {
		const image = document.createElement('img', {});
		image.setAttribute('src', object.getAttribute('data') ?? '');
		for (const side of ['width', 'height']) image.setAttribute(side, object.getAttribute(side) ?? '');
		object.replaceWith(image);
	}
	for (const image of article.querySelectorAll('img')) {
		const source = URL.parse(image.getAttribute('src') ?? '', url);
		// A picture set the size of a letter (a logo, a tick) decorates the words beside it, which say the same; a PDF's
		// parser does not report one either.
		const sides = ['width', 'height'].map((side) => Number.parseFloat(image.getAttribute(side) ?? '')).filter(Number.isFinite);
		if (!source || source.protocol !== 'https:' || (sides.length && Math.max(...sides) < MIN_PICTURE_PIXELS)) {
			image.remove();
			continue;
		}
		image.setAttribute('src', source.toString());
		const alt = cleanText(image.getAttribute('alt'));
		if (!alt || /^(?:Refer to caption|\[?Uncaptioned image\]?)$/u.test(alt))
			image.setAttribute('alt', readableText(image.closest('figure')?.querySelector('figcaption')));
	}
	// Layout tables (author blocks, logos) carry no text of their own.
	for (const table of article.querySelectorAll('table')) {
		if (!cleanText(table.textContent) && !table.querySelector('img, span[data-math]')) table.remove();
	}

	const tree = arxivMdast(article.innerHTML);
	// A citation's entry lives in `references`, not the body: readers add it back beside the text.
	const definitions: FootnoteDefinition[] = notes.map(({ id, html }) => ({
		type: 'footnoteDefinition' as const,
		identifier: id,
		children: arxivMdast(`<p>${html}</p>`).children as FootnoteDefinition['children'],
	}));
	tree.children.push(...definitions);
	const body = resourceBody(tree);
	// A failed rendering keeps only a few paragraphs; the paper is then read from its PDF.
	if (!title || toString(body).length < MIN_ARXIV_BODY_CHARS) return null;
	return { title, authors, tree: body, references: references.map(({ id: _id, ...reference }) => reference) };
}

async function fetchArxivHtml(arxivId: string) {
	// A 404 is a paper arXiv has no HTML rendering for.
	const response = await fetchOk(`https://arxiv.org/html/${arxivId}`, {
		label: 'arXiv HTML request',
		timeoutMs: ARXIV_HTML_TIMEOUT_MS,
		permanent: [400, 403, 410],
		missing: [404],
		headers: { Accept: 'text/html', 'User-Agent': ARXIV_USER_AGENT },
	});
	if (!response) return null;
	const body =
		response.body &&
		limitByteStream(response.body, ARXIV_HTML_MAX_BYTES, () => new NonRetryableError(`arXiv HTML exceeded ${ARXIV_HTML_MAX_BYTES} bytes`));
	return arxivHtmlDocument(await new Response(body).text(), response.url || `https://arxiv.org/html/${arxivId}`);
}

/** The body's numbered figures that hold a caption and nothing to look at, by the name a PDF's figures go by. */
function figuresWithoutPictures(tree: Root): Map<string, Container> {
	const figures = new Map<string, Container>();
	const shown = (node: Nodes): boolean =>
		['image', 'table', 'code', 'math', 'blockquote'].includes(node.type) || ('children' in node && node.children.some(shown));
	const visit = (node: Nodes) => {
		if (node.type === 'container' && node.kind === 'figure') {
			const caption = node.children.find((child) => child.type === 'caption');
			const number = /^(?:figure|fig\.?)\s*(\d+(?:\.\d+)*)/iu.exec(caption ? cleanText(toString(caption)) : '')?.[1];
			if (number && !figures.has(`Figure ${number}`) && !shown({ ...node, children: node.children.filter((child) => child !== caption) }))
				figures.set(`Figure ${number}`, node);
			// A figure's panels are part of it, not figures to fill themselves.
			return;
		}
		if ('children' in node) for (const child of node.children) visit(child);
	};
	visit(tree);
	return figures;
}

/**
 * arXiv's HTML does not draw every figure: a picture LaTeX itself draws (TikZ, pgfplots) comes out as markup of the
 * page with its text astray, which is not kept. Those figures take their pictures from the paper's PDF, where they are
 * as the authors set them. Without the PDF they stay a caption alone.
 */
async function stagePdfFigures(env: CoreEnv, step: WorkflowStep, arxivId: string, tree: Root): Promise<void> {
	const figures = figuresWithoutPictures(tree);
	if (!figures.size) return;
	try {
		const hosted = await stepJson(step, 'arxiv-pdf-figures-v2', PDF_FIGURES_STEP, async () => {
			const response = await fetchOk(`https://arxiv.org/pdf/${arxivId}`, {
				label: 'arXiv PDF request',
				timeoutMs: ARXIV_HTML_TIMEOUT_MS,
				permanent: [400, 403, 404, 410],
				headers: { Accept: 'application/pdf', 'User-Agent': ARXIV_USER_AGENT },
			});
			if (!response.body) throw new Error('arXiv PDF response has no body');
			const body = limitByteStream(response.body, MAX_PDF_BYTES, () => new NonRetryableError(`arXiv PDF exceeded ${MAX_PDF_BYTES} bytes`));
			// The paper is known here by its arXiv id alone, so that is who the figures are kept for.
			return hostPdfFigures(
				env,
				keyImageOwner('arxiv', arxivId),
				await new Response(body).arrayBuffer(),
				[...figures.keys()],
				`arXiv PDF ${arxivId}`,
			);
		});
		for (const [name, figure] of figures) {
			const picture = hosted[name];
			if (!picture) continue;
			const { url, width, height } = picture;
			const caption = figure.children.find((child) => child.type === 'caption');
			const alt = caption ? cleanText(toString(caption)).slice(0, MAX_FIGURE_ALT_CHARS) : name;
			// The picture is Core's own, so its address is the hosted one.
			figure.children.unshift({
				type: 'paragraph',
				children: [{ type: 'image', url, alt, ...(width && height ? { width, height } : {}) }],
			});
		}
	} catch (error) {
		console.warn({ tag: 'PAPER_CONTENT', event: 'arxiv_pdf_figures_failed', arxiv_id: arxivId, error: errorMessage(error) });
	}
}

/** arXiv's own HTML rendering of the paper, as a paper's full text; null when arXiv has none. */
export async function stageArxivHtmlAcquisition(env: CoreEnv, step: WorkflowStep, arxivId: string) {
	const document = await stepJson(step, 'acquire-arxiv-html-v8', ARXIV_HTML_STEP, () => fetchArxivHtml(arxivId));
	if (!document) return null;
	await stagePdfFigures(env, step, arxivId, document.tree);
	const { authors, ...fullText } = document;
	return { ...fullText, creators: authors.map((literal) => ({ role: 'author' as const, literal })) };
}
