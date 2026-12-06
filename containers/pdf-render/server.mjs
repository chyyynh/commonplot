// Draws areas of a PDF's pages as PNGs: figures at twice their printed size and a paper's first page.
// POST /render takes the PDF as its body and the areas in `x-pdf-areas`, each `{ id, page, box }` where `box` is
// `[left, top, right, bottom]` as fractions of the page, and answers one NDJSON row per area: `{ id, pngBase64 }`,
// or `{ id, error, retryable }` for one that could not be drawn.
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

const PORT = 8080;
const MAX_PDF_BYTES = 25 * 1024 * 1024;
const MAX_AREAS = 8;
const MAX_PENDING = 4;
/** Twice a page's printed size, as a reader shows it on a sharp screen. */
const SCALE = 2;
const MAX_SIDE = 8192;
const MAX_PIXELS = 16 * 1024 * 1024;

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
				Array.isArray(area.box) &&
				area.box.length === 4 &&
				area.box.every((value) => Number.isFinite(value) && value >= 0 && value <= 1) &&
				area.box[2] > area.box[0] &&
				area.box[3] > area.box[1],
		)
	);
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
	return new Uint8Array(Buffer.concat(chunks, size));
}

async function renderArea(document, { page: pageIndex, box: [left, top, right, bottom] }) {
	if (pageIndex >= document.numPages) throw new HttpError(422, `The PDF has no page ${pageIndex + 1}.`);
	const page = await document.getPage(pageIndex + 1);
	try {
		const printed = page.getViewport({ scale: 1 });
		const width = (right - left) * printed.width;
		const height = (bottom - top) * printed.height;
		const scale = Math.min(SCALE, MAX_SIDE / width, MAX_SIDE / height, Math.sqrt(MAX_PIXELS / width / height));
		const viewport = page.getViewport({ scale });
		const canvas = createCanvas(Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)));
		const context = canvas.getContext('2d');
		context.fillStyle = '#ffffff';
		context.fillRect(0, 0, canvas.width, canvas.height);
		// The page drawn shifted so that only the area falls on the canvas.
		await page.render({
			canvas,
			canvasContext: context,
			viewport,
			transform: [1, 0, 0, 1, -left * viewport.width, -top * viewport.height],
		}).promise;
		return await canvas.encode('png');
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

async function render(request, response) {
	if (!request.headers['content-type']?.toLowerCase().startsWith('application/pdf'))
		throw new HttpError(415, 'Content-Type must be application/pdf.');
	let areas;
	try {
		areas = JSON.parse(request.headers['x-pdf-areas'] ?? 'null');
	} catch {
		throw new HttpError(400, 'Invalid areas.');
	}
	if (!validAreas(areas)) throw new HttpError(400, 'Invalid areas.');
	const data = await readBody(request);
	// Destroying the loading task, not the document, frees what pdf.js holds of it.
	const task = getDocument({ data, ...DOCUMENT_OPTIONS });
	try {
		let document;
		try {
			document = await task.promise;
		} catch (error) {
			// An unreadable or encrypted PDF stays so: it is no reason to retry.
			throw new HttpError(422, error instanceof Error ? error.message : 'PDF could not be read.');
		}
		response.writeHead(200, { 'content-type': 'application/x-ndjson' });
		for (const area of areas) {
			if (response.destroyed) return;
			let row;
			try {
				row = { id: area.id, pngBase64: (await renderArea(document, area)).toString('base64') };
			} catch (error) {
				row = { id: area.id, error: String(error?.message ?? error).slice(0, 1000), retryable: !(error instanceof HttpError) };
			}
			await writeRow(response, row);
		}
		response.end();
	} finally {
		await task.destroy();
	}
}

// One PDF at a time keeps memory to one document's; a few more wait their turn, and the rest are told to retry.
let queue = Promise.resolve();
let pending = 0;
const server = createServer((request, response) => {
	if (request.method !== 'POST' || request.url !== '/render') {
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
			await render(request, response);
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
