// Draws areas of a PDF's pages as images (figures and first-page cover) and optionally reads its outline.
// POST /render takes the PDF as its body, optional `x-pdf-areas` JSON (up to MAX_AREAS items, each
// `{ id, page, box, scale }` where `box` is `[left, top, right, bottom]` as page fractions and `scale` is pixels
// per printed point), and optional `x-pdf-outline: 1` to emit `{ outline: [{ depth, title }] }` as the first NDJSON row.
// Each area emits `{ id, width, height, imageBase64 }` (PNG, or JPEG if PNG exceeds MAX_IMAGE_BYTES) or `{ id, error, retryable }`.
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

const PORT = 8080;
const MAX_PDF_BYTES = 25 * 1024 * 1024;
const MAX_AREAS = 65;
const MAX_PENDING = 4;
const MAX_SCALE = 4;
const MAX_SIDE = 8192;
const MAX_PIXELS = 16 * 1024 * 1024;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const JPEG_QUALITY = 90;
const LOAD_TIMEOUT_MS = 30_000;
const AREA_TIMEOUT_MS = 45_000;
const OUTLINE_TIMEOUT_MS = 30_000;
const MAX_OUTLINE = 2_000;
const MAX_OUTLINE_DEPTH = 8;
const MAX_TITLE_CHARS = 500;
const DESTROY_TIMEOUT_MS = 10_000;

const PDFJS = dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
// Fonts a PDF names without embedding, CJK character maps, and the image decoders scanned pages need.
const DOCUMENT_OPTIONS = {
	standardFontDataUrl: join(PDFJS, 'standard_fonts/'),
	cMapUrl: join(PDFJS, 'cmaps/'),
	cMapPacked: true,
	wasmUrl: join(PDFJS, 'wasm/'),
	iccUrl: join(PDFJS, 'iccs/'),
	isEvalSupported: false,
	disableFontFace: true,
};

class HttpError extends Error {
	constructor(status, message) {
		super(message);
		this.status = status;
	}
}

function validAreas(areas) {
	return (
		Array.isArray(areas) &&
		areas.length <= MAX_AREAS &&
		new Set(areas.map((area) => area?.id)).size === areas.length &&
		areas.every(
			(area) =>
				typeof area?.id === 'string' &&
				/^[a-zA-Z0-9_.-]{1,160}$/.test(area.id) &&
				Number.isInteger(area.page) &&
				area.page >= 0 &&
				Number.isFinite(area.scale) &&
				area.scale > 0 &&
				area.scale <= MAX_SCALE &&
				Array.isArray(area.box) &&
				area.box.length === 4 &&
				area.box.every((value) => Number.isFinite(value) && value >= 0 && value <= 1) &&
				area.box[2] > area.box[0] &&
				area.box[3] > area.box[1],
		)
	);
}

/**
 * Races a pdf.js step against a timeout and optional client disconnect, running `onAbort` on either while the step
 * is still running. Once it settles the timer is let go: a load's `onAbort` destroys the document, which a timer
 * left armed would do under the renders that follow.
 */
function bounded(promise, timeoutMs, { signal, onAbort, label }) {
	const limit = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
	const abort = () => {
		try {
			onAbort?.();
		} catch {
			// Best-effort cancellation while tearing down.
		}
		return new Error(`${label} timed out or aborted.`);
	};
	if (limit.aborted) return Promise.reject(abort());
	let onLimit;
	const limited = new Promise((_, reject) => {
		onLimit = () => reject(abort());
		limit.addEventListener('abort', onLimit, { once: true });
	});
	return Promise.race([promise, limited]).finally(() => limit.removeEventListener('abort', onLimit));
}

async function readBody(request) {
	const chunks = [];
	let size = 0;
	for await (const chunk of request) {
		size += chunk.length;
		if (size > MAX_PDF_BYTES) throw new HttpError(413, `PDF exceeds ${MAX_PDF_BYTES} bytes.`);
		chunks.push(chunk);
	}
	if (!size) throw new HttpError(400, 'PDF body is empty.');
	const body = Buffer.concat(chunks, size);
	return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
}

async function renderPageArea(page, { box: [left, top, right, bottom], scale: wanted }, signal) {
	const printed = page.getViewport({ scale: 1 });
	const width = (right - left) * printed.width;
	const height = (bottom - top) * printed.height;
	if (!(width > 0 && height > 0)) throw new HttpError(422, 'PDF page has no drawable area.');
	const scale = Math.min(wanted, MAX_SIDE / width, MAX_SIDE / height, Math.sqrt(MAX_PIXELS / width / height));
	const viewport = page.getViewport({ scale });
	const canvas = createCanvas(Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)));
	const context = canvas.getContext('2d');
	context.fillStyle = '#ffffff';
	context.fillRect(0, 0, canvas.width, canvas.height);
	// The page drawn shifted so that only the area falls on the canvas.
	const renderTask = page.render({
		canvas,
		canvasContext: context,
		viewport,
		transform: [1, 0, 0, 1, -left * viewport.width, -top * viewport.height],
	});
	await bounded(renderTask.promise, AREA_TIMEOUT_MS, { signal, onAbort: () => renderTask.cancel(), label: 'PDF page render' });
	const png = await canvas.encode('png');
	if (png.length <= MAX_IMAGE_BYTES) return { bytes: png, width: canvas.width, height: canvas.height };
	const jpeg = await canvas.encode('jpeg', JPEG_QUALITY);
	if (jpeg.length > MAX_IMAGE_BYTES) throw new HttpError(422, `Rendered image exceeds ${MAX_IMAGE_BYTES} bytes.`);
	return { bytes: jpeg, width: canvas.width, height: canvas.height };
}

async function writeRow(response, row) {
	if (response.destroyed || response.write(`${JSON.stringify(row)}\n`)) return;
	// Whichever comes first, the other listener goes too: a response waits on many rows.
	await new Promise((resolve) => {
		const done = () => {
			response.off('drain', done);
			response.off('close', done);
			resolve();
		};
		response.once('drain', done);
		response.once('close', done);
	});
}

/** The request's PDF opened for `use`, which answers from it, and freed afterwards. */
async function withDocument(request, response, use) {
	const abort = new AbortController();
	const onClose = () => {
		if (!response.writableEnded) abort.abort();
	};
	response.once('close', onClose);
	let task;
	try {
		const data = await readBody(request);
		if (abort.signal.aborted) return;
		// Destroying the loading task, not the document, frees what pdf.js holds of it.
		task = getDocument({ data, ...DOCUMENT_OPTIONS });
		let document;
		try {
			document = await bounded(task.promise, LOAD_TIMEOUT_MS, {
				signal: abort.signal,
				onAbort: () => void task.destroy(),
				label: 'PDF load',
			});
		} catch (error) {
			if (abort.signal.aborted) return;
			// An unreadable or encrypted PDF stays so; a load timeout stays retryable.
			if (error instanceof Error && error.message.includes('timed out')) throw error;
			throw new HttpError(422, error instanceof Error ? error.message : 'PDF could not be read.');
		}
		await use(document, abort.signal);
	} finally {
		response.removeListener('close', onClose);
		if (task) {
			try {
				await bounded(task.destroy(), DESTROY_TIMEOUT_MS, { label: 'PDF destroy' });
			} catch (error) {
				// A wedged pdf.js worker would hold the singleton queue forever; exit so the container restarts cleanly.
				console.error({ event: 'pdf_render_wedged', error: String(error?.message ?? error) });
				process.exit(1);
			}
		}
	}
}

async function readOutlineEntries(document, signal) {
	const entries = [];
	const walk = (items, depth) => {
		for (const item of items ?? []) {
			if (entries.length >= MAX_OUTLINE) return;
			entries.push({ depth, title: String(item.title ?? '').slice(0, MAX_TITLE_CHARS) });
			if (depth < MAX_OUTLINE_DEPTH) walk(item.items, depth + 1);
		}
	};
	walk(await bounded(document.getOutline(), OUTLINE_TIMEOUT_MS, { signal, label: 'PDF outline' }), 0);
	return entries;
}

async function render(request, response) {
	let areas;
	try {
		areas = request.headers['x-pdf-areas'] ? JSON.parse(request.headers['x-pdf-areas']) : [];
	} catch {
		throw new HttpError(400, 'Invalid areas.');
	}
	const wantOutline = request.headers['x-pdf-outline'] === '1';
	if (!validAreas(areas) || (!wantOutline && areas.length === 0)) throw new HttpError(400, 'Invalid areas.');
	await withDocument(request, response, async (document, signal) => {
		response.writeHead(200, { 'content-type': 'application/x-ndjson' });
		if (wantOutline) {
			try {
				const entries = await readOutlineEntries(document, signal);
				if (signal.aborted || response.destroyed) return;
				await writeRow(response, { outline: entries });
			} catch (error) {
				if (signal.aborted) return;
				console.warn({ event: 'pdf_outline_failed', error: String(error?.message ?? error) });
				await writeRow(response, { outline: [] });
			}
		}
		// Group areas by page so multiple crops on the same page share one `getPage` and `cleanup`.
		const byPage = new Map();
		for (const area of areas) {
			const group = byPage.get(area.page);
			if (group) group.push(area);
			else byPage.set(area.page, [area]);
		}
		for (const [pageIndex, pageAreas] of byPage) {
			if (signal.aborted || response.destroyed) return;
			if (pageIndex >= document.numPages) {
				for (const area of pageAreas)
					await writeRow(response, { id: area.id, error: `The PDF has no page ${pageIndex + 1}.`, retryable: false });
				continue;
			}
			let page;
			try {
				page = await document.getPage(pageIndex + 1);
			} catch (error) {
				// An unreadable page fails its own areas; the pages after it are still drawn.
				if (signal.aborted) return;
				for (const area of pageAreas)
					await writeRow(response, { id: area.id, error: String(error?.message ?? error).slice(0, 1000), retryable: true });
				continue;
			}
			try {
				for (const area of pageAreas) {
					if (signal.aborted || response.destroyed) return;
					let row;
					try {
						const { bytes, width, height } = await renderPageArea(page, area, signal);
						row = { id: area.id, width, height, imageBase64: bytes.toString('base64') };
					} catch (error) {
						if (signal.aborted) return;
						row = { id: area.id, error: String(error?.message ?? error).slice(0, 1000), retryable: !(error instanceof HttpError) };
					}
					await writeRow(response, row);
				}
			} finally {
				page.cleanup();
			}
		}
		response.end();
	});
}

const ANSWERS = { '/render': render };

// One PDF at a time keeps memory to one document's; a few more wait their turn, and the rest are told to retry.
let queue = Promise.resolve();
let pending = 0;
const server = createServer((request, response) => {
	const answer = request.method === 'POST' ? ANSWERS[request.url] : undefined;
	if (!answer) {
		response.writeHead(404).end();
		return;
	}
	if (pending >= MAX_PENDING) {
		response.writeHead(503, { 'content-type': 'application/json', 'retry-after': '10' }).end('{"error":"PDF renderer is busy."}');
		return;
	}
	pending++;
	queue = queue.then(async () => {
		try {
			if (request.destroyed || response.destroyed) return;
			if (!request.headers['content-type']?.toLowerCase().startsWith('application/pdf'))
				throw new HttpError(415, 'Content-Type must be application/pdf.');
			await answer(request, response);
		} catch (error) {
			console.error({ event: 'pdf_render_failed', error: String(error?.message ?? error) });
			if (response.headersSent) response.destroy();
			else
				response
					.writeHead(error instanceof HttpError ? error.status : 500, { 'content-type': 'application/json' })
					.end(JSON.stringify({ error: String(error?.message ?? error).slice(0, 1000) }));
		} finally {
			pending--;
		}
	});
});
server.listen(PORT, '0.0.0.0');
