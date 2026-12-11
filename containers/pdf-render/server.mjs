// Draws areas of a PDF's pages as images, figures and a paper's first page, and reads a PDF's outline.
// POST /render takes the PDF as its body and the areas in `x-pdf-areas`, each `{ id, page, box, scale }` where `box`
// is `[left, top, right, bottom]` as fractions of the page and `scale` how many pixels a printed point becomes, and
// answers one NDJSON row per area: `{ id, imageBase64 }`, a PNG or, where that is too large (a photograph), a JPEG,
// or `{ id, error, retryable }` for one that could not be drawn.
// POST /outline takes the PDF as its body and answers its own table of contents, the bookmarks its typesetter wrote:
// `{ outline: [{ depth, title }] }` in reading order, `depth` counted from 0, and empty for a PDF that has none.
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

const PORT = 8080;
const MAX_PDF_BYTES = 25 * 1024 * 1024;
const MAX_AREAS = 8;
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
		areas.length > 0 &&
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

/** Races a pdf.js step against a timeout and optional client disconnect, running `onAbort` on either. */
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
	return Promise.race([promise, new Promise((_, reject) => limit.addEventListener('abort', () => reject(abort()), { once: true }))]);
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

async function renderArea(document, { page: pageIndex, box: [left, top, right, bottom], scale: wanted }, signal) {
	if (pageIndex >= document.numPages) throw new HttpError(422, `The PDF has no page ${pageIndex + 1}.`);
	const page = await document.getPage(pageIndex + 1);
	try {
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
		if (png.length <= MAX_IMAGE_BYTES) return png;
		const jpeg = await canvas.encode('jpeg', JPEG_QUALITY);
		if (jpeg.length > MAX_IMAGE_BYTES) throw new HttpError(422, `Rendered image exceeds ${MAX_IMAGE_BYTES} bytes.`);
		return jpeg;
	} finally {
		page.cleanup();
	}
}

async function writeRow(response, row) {
	if (response.destroyed || response.write(`${JSON.stringify(row)}\n`)) return;
	await new Promise((resolve) => {
		response.once('drain', resolve);
		response.once('close', resolve);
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

async function render(request, response) {
	let areas;
	try {
		areas = JSON.parse(request.headers['x-pdf-areas'] ?? 'null');
	} catch {
		throw new HttpError(400, 'Invalid areas.');
	}
	if (!validAreas(areas)) throw new HttpError(400, 'Invalid areas.');
	await withDocument(request, response, async (document, signal) => {
		response.writeHead(200, { 'content-type': 'application/x-ndjson' });
		for (const area of areas) {
			if (signal.aborted || response.destroyed) return;
			let row;
			try {
				row = { id: area.id, imageBase64: (await renderArea(document, area, signal)).toString('base64') };
			} catch (error) {
				if (signal.aborted) return;
				row = { id: area.id, error: String(error?.message ?? error).slice(0, 1000), retryable: !(error instanceof HttpError) };
			}
			await writeRow(response, row);
		}
		response.end();
	});
}

async function outline(request, response) {
	await withDocument(request, response, async (document, signal) => {
		const entries = [];
		const walk = (items, depth) => {
			for (const item of items ?? []) {
				if (entries.length >= MAX_OUTLINE) return;
				entries.push({ depth, title: String(item.title ?? '').slice(0, MAX_TITLE_CHARS) });
				if (depth < MAX_OUTLINE_DEPTH) walk(item.items, depth + 1);
			}
		};
		walk(await bounded(document.getOutline(), OUTLINE_TIMEOUT_MS, { signal, label: 'PDF outline' }), 0);
		if (signal.aborted) return;
		response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ outline: entries }));
	});
}

const ANSWERS = { '/render': render, '/outline': outline };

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
