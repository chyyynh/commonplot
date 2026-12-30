import type { WorkflowStep } from 'cloudflare:workers';
import { NonRetryableError } from 'cloudflare:workflows';
import Defuddle from 'defuddle';
import { fromHtml } from 'hast-util-from-html';
import { toHtml } from 'hast-util-to-html';
import { defaultHandlers } from 'hast-util-to-mdast';
import { DOMParser } from 'linkedom';
import type { PhrasingContent, Root } from 'mdast';
import { z } from 'zod';
import { externalMediaUrl, LOOP_VIDEO_PATH, normalizedResourceImageUrl } from '../contracts/image-mapping';
import { captionedFigure, carried, cleanText, decodeCharacterReferences, htmlToMdast, stringifyMarkdown } from '../contracts/markdown';
import { normalizeArxivId, normalizeDoi } from '../contracts/paper-identity';
import { type ResolvedResourceUrl, resolveResourceUrl } from '../contracts/resource-url';
import { PDF_MIME } from '../contracts/storage-keys';
import { fetchPage } from '../lib/page-fetcher';
import { BROWSER_USER_AGENT, errorMessage, readBoundedBytes, readBoundedResponseText, statusError } from '../lib/response';
import { FETCH_STEP_RETRIES, stepJson } from '../lib/workflow-step';
import { readDiscourseTopic } from './discourse';
import { embedOf } from './links';
import { withoutPageHeading } from './normalize';
import { stagePdfDocument, storePublicPdfResponse } from './pdf';
import type { ExtractionResult, ReadDocument } from './types';

/** How sites turn a bot away, which a browser may still get past. */
const REFUSED_STATUSES: readonly number[] = [403, 405, 419];
const GENERIC_FETCH_TIMEOUT_MS = 8_000;
const BROWSER_RENDER_TIMEOUT_MS = 30_000;
const GENERIC_HTML_MAX_BYTES = 5 * 1024 * 1024;
/** A page only a browser could open that shows less text than this is a bot check or an app's controls, not an article. */
const BROWSER_ARTICLE_MIN_CHARS = 500;
const BrowserContentResponseSchema = z.discriminatedUnion('success', [
	z.object({
		success: z.literal(true),
		result: z.string(),
		meta: z.object({ status: z.number(), finalUrl: z.string().optional() }),
	}),
	z.object({
		success: z.literal(false),
		errors: z.array(z.object({ message: z.string() })).default([]),
	}),
]);
const FOOTNOTE_TARGET = /^#fn:(.+)$/;
const FOOTNOTE_ID = /^fn:(.+)$/;
// Defuddle strips a site name it knows; pages without one keep it on the <title>
// ("Site: Headline", "Headline − example.org"). A page h1 that is most of that
// title is the headline itself, and a trailing segment naming the host is the site.
function articleTitle(extracted: string, h1: string, url: string): string {
	const title = cleanText(decodeCharacterReferences(extracted));
	const heading = cleanText(h1);
	if (heading && title !== heading && title.includes(heading) && heading.length >= title.length * 0.6) return heading;
	const host = new URL(url).hostname.replace(/^www\./, '').toLowerCase();
	const suffix = title.match(/\s+[-–—−|·:]\s+([^-–—−|·:]+)$/);
	const name = suffix?.[1].trim().toLowerCase();
	if (suffix && name && (name === host || name === host.split('.')[0])) return title.slice(0, suffix.index).trim();
	return title;
}

/** The candidate with the largest width (or density) descriptor; a URL may itself contain commas. */
function widestSrcsetCandidate(srcset: string): string | null {
	let widest: { url: string; size: number } | null = null;
	for (const [, url, size] of srcset.matchAll(/\s*(\S+?),?\s+(\d+(?:\.\d+)?)[wx](?:,|$)/g)) {
		if (url && (!widest || Number(size) > widest.size)) widest = { url, size: Number(size) };
	}
	return widest?.url ?? null;
}

/** The language a highlighter's class names: `language-js`, `highlight-source-js`, `brush: js`, or `src-js` beside `src`. */
const CODE_LANGUAGE_CLASS = /(?:^|\s)(?:language-|highlight-(?:source|text)-|brush:\s*|src\s+src-)([a-z0-9+#]+)/i;

function htmlDocument(html: string, url: string) {
	// linkedom does not imply the <head>/<body> that HTML lets pages omit, and Defuddle
	// needs <body>. Serialize the spec parser's tree so linkedom reads the implied structure.
	const document = new DOMParser().parseFromString(toHtml(fromHtml(html)), 'text/html');
	// Linkedom resolves baseURI from <base>; Defuddle resolves relative links and images against it.
	const base = document.createElement('base', {});
	base.setAttribute('href', url);
	document.head.prepend(base);
	return document;
}

type PageDocument = ReturnType<typeof htmlDocument>;

/**
 * A post or a video a page embeds, written as the frame it is once its script has run, at the address that names
 * it: X's embed is a quotation of the post ending in its link until then, and a player may keep its address aside
 * until it is scrolled to. The frame of a Resource becomes the body's `embed`.
 */
function frameEmbeddedResources(document: PageDocument, pageUrl: string): void {
	for (const frame of document.querySelectorAll('noscript iframe')) frame.closest('noscript')?.remove();
	for (const embed of document.querySelectorAll('iframe, blockquote.twitter-tweet')) {
		const post = embed.tagName !== 'IFRAME';
		const href = post
			? [...embed.querySelectorAll('a[href]')].at(-1)?.getAttribute('href')
			: ['src', 'data-src', 'data-lazy-src'].map((name) => embed.getAttribute(name)).find((src) => src && src !== 'about:blank');
		const resolved = resolveResourceUrl(URL.parse(href ?? '', pageUrl)?.toString());
		if (!resolved?.resourcePlatform) continue;
		const frame = document.createElement('iframe', {});
		frame.setAttribute('src', resolved.normalizedUrl);
		// A frame is titled after its video, or after the player every embed of it shares.
		const title = post ? '' : decodeCharacterReferences(embed.getAttribute('title') ?? '');
		if (title && !/^\s*youtube video( player)?\s*$/i.test(title)) frame.setAttribute('title', title);
		// A player is a block, where its page may have written it inside a paragraph's markup.
		const paragraph = embed.closest('p');
		embed.replaceWith(frame);
		paragraph?.after(frame);
	}
}

/**
 * MathJax draws a formula's symbols from its stylesheet, so its elements hold little of its text; some sites keep the TeX as the drawing's
 * label, a few with every backslash doubled. A label in words is the formula read aloud, not its TeX.
 */
function restoreDrawnMath(document: PageDocument): void {
	for (const drawing of document.querySelectorAll('mjx-container[aria-label]')) {
		const label = decodeCharacterReferences(drawing.getAttribute('aria-label') ?? '').trim();
		if (!label || (!label.includes('\\') && /[a-z]{2,}\s/i.test(label))) continue;
		const math = document.createElement('math', {});
		math.setAttribute('data-latex', /(?<!\\)\\(?:\\\\)*(?!\\)/.test(label) ? label : label.replaceAll('\\\\', '\\'));
		if (drawing.getAttribute('display') === 'true') math.setAttribute('display', 'block');
		drawing.replaceWith(math);
	}
}

/**
 * The work a page declares itself to be, in the `citation_*` tags publishers and preprint sites write for Google Scholar.
 * Scholar asks for the date beside the title, so a title without it or an identifier is only an article's own.
 */
function printedWork(document: PageDocument): ReadDocument['printed'] {
	const meta = (name: string) => document.querySelector(`meta[name="${name}"]`)?.getAttribute('content')?.trim() || null;
	const doi = normalizeDoi(meta('citation_doi'));
	const arxivId = normalizeArxivId(meta('citation_arxiv_id'));
	const title = meta('citation_title');
	const dated = ['citation_publication_date', 'citation_date', 'citation_online_date', 'citation_year'].some(meta);
	if (!doi && !arxivId && !(title && dated)) return undefined;
	return { ...(doi ? { doi } : {}), ...(arxivId ? { arxivId } : {}), title };
}

async function acquireHtmlArticle(html: string, url: string, bodyHtml?: string): Promise<ReadDocument & { tree: Root }> {
	const document = htmlDocument(html, url);
	if (bodyHtml) document.body.innerHTML = `<article>${toHtml(fromHtml(bodyHtml, { fragment: true }))}</article>`;
	// A <br> separates lines but leaves no text, so a byline like "by Name<br>Date" would read as one string.
	for (const br of document.querySelectorAll('br')) if (!br.closest('pre')) br.before('\n');
	// Defuddle takes a block's language from data-language as written, but from a class only when
	// it knows the name (not "py" or "console") and the shape (not GitHub's "highlight-source-js",
	// SyntaxHighlighter's "brush: js;" or Org's "src-c"). So the language a block's own markup
	// names, on it, its <code> or the wrappers a highlighter gives that one block, is written as
	// data-language on each of them, since Defuddle reads whichever it takes for the block.
	for (const pre of document.querySelectorAll('pre')) {
		const parent = pre.parentElement;
		const own = [pre.querySelector('code'), pre, parent, parent?.parentElement].filter(
			(element) => element != null && (element === pre || element.querySelectorAll('pre').length <= 1),
		);
		if (own.some((element) => element.hasAttribute('data-language') || element.hasAttribute('data-lang'))) continue;
		const language = own.map((element) => element.getAttribute('class')?.match(CODE_LANGUAGE_CLASS)?.[1]).find(Boolean);
		if (language) for (const element of own) element.setAttribute('data-language', language.toLowerCase());
	}

	// Defuddle removes aria-hidden images. Preserve the narrow case where
	// the parent figure carries the image's accessible description instead.
	for (const figure of document.querySelectorAll('figure[role="img"][aria-label]')) {
		const label = figure.getAttribute('aria-label')?.trim();
		if (!label) continue;
		for (const image of figure.querySelectorAll('img[aria-hidden="true"]')) {
			if (!image.getAttribute('alt')?.trim()) image.setAttribute('alt', label);
			image.removeAttribute('aria-hidden');
		}
	}

	// Markdown has no <video>. Muted autoplay loops are a page's animated figures (what GIFs
	// used to be), so each becomes a Markdown image of its light-theme file for the reader to
	// loop. Lazy players keep the URL in data-src until their script runs; their <noscript>
	// copy parses as a second player here.
	for (const video of document.querySelectorAll('noscript video')) video.closest('noscript')?.remove();
	for (const video of document.querySelectorAll('video[autoplay][loop][muted]')) {
		const source = [video, ...video.querySelectorAll('source')].find(
			(candidate) =>
				candidate.getAttribute('data-theme') !== 'dark' &&
				!/dark/.test(candidate.getAttribute('media') ?? '') &&
				(candidate.getAttribute('src') || candidate.getAttribute('data-src')),
		);
		const src = externalMediaUrl(source?.getAttribute('src') || source?.getAttribute('data-src'), url);
		if (!src || !LOOP_VIDEO_PATH.test(src.pathname)) continue;
		src.hash = '';
		const image = document.createElement('img', {});
		image.setAttribute('src', src.toString());
		image.setAttribute('alt', video.getAttribute('aria-label')?.trim() ?? '');
		// The image replaces its player chrome (wrappers, posters) up to the first text or other media,
		// so no media-classed wrapper is left for the extractor to judge as page chrome.
		let player: typeof video | NonNullable<typeof video.parentElement> = video;
		for (let parent = player.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
			const media = parent.querySelectorAll('img:not([aria-hidden="true"]), picture, video, iframe, svg');
			const text = parent.textContent?.replace(video.textContent ?? '', '').trim();
			if (text || media.length > 1) break;
			player = parent;
		}
		player.replaceWith(image);
	}

	// Defuddle sets a <picture>'s image to the first candidate of its <source> srcset, which
	// is usually the smallest. Each image instead keeps the widest candidate it offers.
	for (const image of document.querySelectorAll('img')) {
		// A file's name describes nothing, and Defuddle takes neighbours that share a description for one image.
		if (/^[^/]+\.(png|jpe?g|gif|webp|avif)$/i.test(image.getAttribute('alt')?.trim() ?? '')) image.removeAttribute('alt');
		const picture = image.closest('picture');
		const sources = picture
			? [...picture.querySelectorAll('source')].filter((source) => !/dark/.test(source.getAttribute('media') ?? ''))
			: [];
		const widest = widestSrcsetCandidate([image, ...sources].map((candidate) => candidate.getAttribute('srcset') ?? '').join(','));
		if (widest) image.setAttribute('src', widest);
		if (!image.getAttribute('src')) continue;
		image.removeAttribute('srcset');
		for (const source of picture?.querySelectorAll('source') ?? []) source.remove();
	}

	frameEmbeddedResources(document, url);
	restoreDrawnMath(document);

	const printed = printedWork(document);
	// Pull quotes repeat a sentence of the body as decoration.
	for (const quote of document.querySelectorAll('.pullquote, .pull-quote')) quote.remove();
	// LessWrong and its sister forums: under a post that is only a link, the comments would read as the article.
	for (const comment of document.querySelectorAll('.CommentsItem-root')) comment.remove();
	const article = new Defuddle(document as unknown as ConstructorParameters<typeof Defuddle>[0], { url }).parse();
	// On table-laid-out pages the content root can be the layout cell itself, which
	// Markdown conversion would read as a table cell and flatten into one line.
	const articleHtml = article.content.trim().replace(/^<(td|th)\b[^>]*>([\s\S]*)<\/\1>$/, '<div>$2</div>');
	if (!articleHtml) throw new NonRetryableError('No readable article content found');
	const siteName = article.site.trim() || new URL(url).hostname;
	const title = articleTitle(article.title, document.querySelector('h1')?.textContent ?? '', url);
	if (!title) throw new NonRetryableError('Extracted article has no title');
	const author = article.author.trim();
	const authors = author ? [author] : [];

	const body = htmlToMdast(articleHtml, {
		handlers: {
			// linkedom keeps the newline after <pre> that HTML parsing drops.
			pre(state, node) {
				const code = defaultHandlers.pre(state, node);
				code.value = code.value.replace(/^\n+/, '');
				return code;
			},
			figure: captionedFigure,
			// A frame is a player, not text: one of a Resource is the body's embed of it, and any other is left out.
			iframe: (_state, node) => embedOf(String(node.properties.src ?? ''), String(node.properties.title ?? '')),
			// Defuddle rewrites every site's footnotes to one shape: <sup><a href="#fn:N"> markers and
			// a <div id="footnotes"> list whose items end in a "↩" back-link. Markdown footnotes keep them notes.
			sup(state, node) {
				const [link, ...rest] = node.children;
				const target = !rest.length && link?.type === 'element' && link.tagName === 'a' ? String(link.properties.href ?? '') : '';
				const identifier = FOOTNOTE_TARGET.exec(target)?.[1];
				return identifier
					? { type: 'footnoteReference', identifier, label: identifier }
					: carried({ type: 'superscript', children: state.all(node) as PhrasingContent[] });
			},
			div(state, node) {
				if (node.properties.id !== 'footnotes') return defaultHandlers.div(state, node);
				return node.children.flatMap((list) =>
					list.type === 'element' && list.tagName === 'ol'
						? list.children.flatMap((item) => {
								const identifier =
									item.type === 'element' && item.tagName === 'li' ? FOOTNOTE_ID.exec(String(item.properties.id))?.[1] : undefined;
								if (item.type !== 'element' || !identifier) return [];
								const children = state.toFlow(state.all(item));
								return [{ type: 'footnoteDefinition' as const, identifier, label: identifier, children }];
							})
						: [],
				);
			},
			a(state, node) {
				const className = node.properties.className;
				return Array.isArray(className) && className.includes('footnote-backref') ? undefined : defaultHandlers.a(state, node);
			},
		},
	});
	const tree = withoutPageHeading(body);
	// Markup without text, such as an app's empty shell, is no article: failing here lets a browser read the page.
	if (!stringifyMarkdown(tree)) throw new NonRetryableError('No readable article content found');
	return {
		url,
		...(printed ? { printed } : {}),
		title,
		tree,
		source: siteName,
		publishedDate: article.published.trim() || null,
		// Defuddle reads publisher metadata only, never a body excerpt.
		summary: article.description.trim() || null,
		creators: authors.map((literal) => ({ literal })),
		previewImageUrl: normalizedResourceImageUrl(article.image, url),
	};
}

/** A page that moved to a platform's or a paper's URL, which acquisition reads in its place. */
type Redirect = { redirect: string };

function decoderFor(label: string | undefined) {
	try {
		return label ? new TextDecoder(label) : null;
	} catch {
		return null;
	}
}

/**
 * Decodes a page the way a browser picks its encoding: a byte order mark, then the header's charset, then a meta
 * charset in the first 1024 bytes. A page that declares none is UTF-8 when it decodes as UTF-8, and windows-1252
 * otherwise, as older sites written on Windows are.
 */
function decodeHtml(bytes: Uint8Array, contentType: string): string {
	const bom = [
		[[0xef, 0xbb, 0xbf], 'utf-8'],
		[[0xff, 0xfe], 'utf-16le'],
		[[0xfe, 0xff], 'utf-16be'],
	] as const;
	const marked = bom.find(([mark]) => mark.every((byte, index) => bytes[index] === byte))?.[1];
	if (marked) return new TextDecoder(marked).decode(bytes);
	const header = decoderFor(/charset\s*=\s*["']?([\w.:-]+)/i.exec(contentType)?.[1]);
	if (header) return header.decode(bytes);
	const head = new TextDecoder('windows-1252').decode(bytes.subarray(0, 1024));
	const meta = decoderFor(/<meta[^>]+charset\s*=\s*["']?\s*([\w.:-]+)/i.exec(head)?.[1]);
	// A meta tag read as ASCII cannot be declaring UTF-16; browsers read such a page as UTF-8.
	if (meta) return (meta.encoding.startsWith('utf-16') ? new TextDecoder() : meta).decode(bytes);
	try {
		return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
	} catch {
		return new TextDecoder('windows-1252').decode(bytes);
	}
}

type WebAcquisition = Redirect | ReadDocument | Awaited<ReturnType<typeof storePublicPdfResponse>>;

async function parseHtmlPage(html: string, url: string): Promise<ReadDocument> {
	const discourse = await readDiscourseTopic(html, url);
	return { ...(await acquireHtmlArticle(html, url, discourse?.bodyHtml)), ...discourse?.read };
}

/**
 * Fallback headless-browser render for JS-only SPAs or WAF/challenge-gated pages (a refusal / empty article shell).
 * Reuses the exact same `parseHtmlPage` pipeline on the rendered DOM; returns null if the browser itself fails so
 * the caller surfaces the original static error without turning a browser outage into retry storms.
 */
async function tryBrowserFallback(
	env: CoreEnv,
	url: string,
	reason: `http_${number}` | 'empty_article',
): Promise<Redirect | ReadDocument | null> {
	try {
		const response = await env.BROWSER.quickAction('content', {
			url,
			gotoOptions: { waitUntil: 'networkidle2', timeout: BROWSER_RENDER_TIMEOUT_MS },
			rejectResourceTypes: ['image', 'media', 'font'],
		});
		const browserMs = Number(response.headers.get('x-browser-ms-used')) || null;
		const body = BrowserContentResponseSchema.parse(
			JSON.parse(await readBoundedResponseText(response, GENERIC_HTML_MAX_BYTES + 65_536, 'Browser response', true)),
		);
		if (!body.success) throw new Error(body.errors.map((error) => error.message).join('; ') || 'Browser render failed');
		if (body.meta.status >= 400) {
			throw statusError(body.meta.status, `Browser fetch failed with HTTP ${body.meta.status}`);
		}
		const resolved = resolveResourceUrl(body.meta.finalUrl ?? url);
		if (!resolved) throw new Error('Browser response has no valid final URL');
		if (leadsElsewhere(resolved, url)) return { redirect: resolved.url };
		if (!body.result.trim()) throw new NonRetryableError('Browser rendered an empty page');
		const document = await parseHtmlPage(body.result, resolved.url);
		const chars = stringifyMarkdown(document.tree).length;
		if (chars < BROWSER_ARTICLE_MIN_CHARS) throw new NonRetryableError(`Browser rendered only ${chars} characters`);
		console.info({ tag: 'WEB', event: 'browser_fallback', reason, host: new URL(resolved.url).hostname, browser_ms: browserMs });
		return document;
	} catch (error) {
		console.warn({
			tag: 'WEB',
			event: 'browser_fallback_failed',
			reason,
			host: URL.parse(url)?.hostname ?? url,
			error: errorMessage(error),
		});
		return null;
	}
}

/**
 * Fetches a page and sorts what came back. A redirect to a platform or a paper hands back its resolved URL;
 * a PDF is stored; an HTML or XML page is read as an article. Falls back to Browser Run on refusals or
 * empty SPA shells.
 */
/**
 * Whether a page landed on a platform's or a work's address, which its own extractor reads. Only an address asked for
 * itself reaches here when that extractor found nothing to read, such as a work with no PDF, so it reads as a page.
 */
function leadsElsewhere(resolved: ResolvedResourceUrl, url: string) {
	return (resolved.resourcePlatform !== null || resolved.identifiers.length > 0) && resolved.url !== resolveResourceUrl(url)?.url;
}

async function acquireWebResource(env: CoreEnv, url: string, resourceId: string): Promise<WebAcquisition> {
	const { response, url: fetchedUrl } = await fetchPage(url, {
		timeoutMs: GENERIC_FETCH_TIMEOUT_MS,
		headers: {
			'User-Agent': BROWSER_USER_AGENT,
			Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,application/pdf;q=0.8,*/*;q=0.5',
			'Accept-Language': 'en-US,en;q=0.9,zh-TW;q=0.8,zh;q=0.7',
		},
	});
	if (!response.ok) {
		await response.body?.cancel();
		if (REFUSED_STATUSES.includes(response.status)) {
			const rendered = await tryBrowserFallback(env, fetchedUrl || url, `http_${response.status}`);
			if (rendered) return rendered;
		}
		throw statusError(response.status, `Fetched resource failed with HTTP ${response.status}`);
	}
	const resolved = resolveResourceUrl(fetchedUrl);
	if (!resolved) {
		await response.body?.cancel();
		throw new Error('Fetch response has no valid final URL');
	}
	if (leadsElsewhere(resolved, url)) {
		await response.body?.cancel();
		return { redirect: resolved.url };
	}
	const contentType = response.headers.get('content-type')?.toLowerCase() || '';
	if (contentType.includes(PDF_MIME) || new URL(resolved.url).pathname.toLowerCase().endsWith('.pdf')) {
		return storePublicPdfResponse(env, response, resolved.url, resourceId);
	}
	if (contentType && !/text\/(?:html|xml)|application\/(?:xhtml|xml)/.test(contentType)) {
		await response.body?.cancel();
		throw new NonRetryableError(`Unsupported response content type: ${contentType}`);
	}
	const bytes = await readBoundedBytes(response, GENERIC_HTML_MAX_BYTES, 'HTML response', true);
	if (!bytes.byteLength) throw new NonRetryableError('Fetched page has no body');
	const html = decodeHtml(new Uint8Array(bytes), contentType);
	try {
		return await parseHtmlPage(html, resolved.url);
	} catch (error) {
		if (error instanceof NonRetryableError) {
			const rendered = await tryBrowserFallback(env, resolved.url, 'empty_article');
			if (rendered) return rendered;
		}
		throw error;
	}
}

/**
 * A page or a PDF as read, a PDF kept as the file of the Resource `resourceId`; a redirect to a platform or a paper
 * re-enters acquisition at its own extractor.
 */
export async function stageWebAcquisition(
	env: CoreEnv,
	step: WorkflowStep,
	url: string,
	resourceId: string,
): Promise<Extract<ExtractionResult, { outcome: 'redirect' | 'document' }>> {
	const acquired = await stepJson(step, 'acquire-web-v26', { retries: FETCH_STEP_RETRIES, timeout: '300 seconds' }, () =>
		acquireWebResource(env, url, resourceId),
	);
	if ('redirect' in acquired) return { outcome: 'redirect', url: acquired.redirect };
	// A stored PDF reads on as a document.
	const document = 'contentHash' in acquired ? await stagePdfDocument(env, step, acquired) : acquired;
	return { outcome: 'document', document };
}
