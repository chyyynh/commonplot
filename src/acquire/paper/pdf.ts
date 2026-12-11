import { Buffer } from 'node:buffer';
import { hash } from 'node:crypto';
import { DurableObject, type WorkflowStep } from 'cloudflare:workers';
import { NonRetryableError } from 'cloudflare:workflows';
import pLimit from 'p-limit';
import { keyImageOwner, PAPER_PAGE_SIZE } from '../../contracts/image-mapping.ts';
import { paperIdentityFromText } from '../../contracts/paper-identity.ts';
import { blobKey, structuredPdfDocumentKey, PDF_MIME } from '../../contracts/storage-keys.ts';
import { coreExports } from '../../exports.ts';
import { deleteOwnedImages, hostedPaperPage, type HostedPicture, hostOwnedImage, ownedImage } from '../../lib/image-rehosting.ts';
import { errorMessage, limitByteStream, readBoundedBytes, readBoundedResponseText, statusError } from '../../lib/response.ts';
import { stepJson } from '../../lib/workflow-step.ts';
import { withCoreDb } from '../../store/db';
import { loadPaperPageSource, writePaperPage } from '../../store/resources';
import type { ReadDocument } from '../types.ts';
import {
	MAX_OCR_RESPONSE_BYTES,
	normalizeOcrPdf,
	OCR_ARTIFACT_VERSION,
	OcrDocumentSchema,
	type OcrDocument,
	type PdfOutline,
	PdfOutlineSchema,
	type PdfPictureCrop,
	pdfPictureCrops,
	recognizePdf,
} from './pdf-ocr.ts';

const MAX_PDF_BYTES = 25 * 1024 * 1024;
const MAX_ERROR_BODY_BYTES = 4_096;
const MAX_OUTLINE_BYTES = 4 * 1024 * 1024;
const PDF_RENDER_NAME = 'pdf-render-v1';
const RENDER_BATCH_SIZE = 8;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_ROW_BYTES = Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 4_096;
/**
 * A picture is drawn at four pixels a printed point and shown at two: as large as twice its printed size, with the
 * pixels a sharp screen draws that with. A picture hosted at another scale is another image.
 */
const PICTURE_SCALE = 4;
const PICTURE_SHOWN_SCALE = 2;
const pictureName = (id: string) => `${id}-x${PICTURE_SCALE}`;
const PDF_PARSE_STEP = { retries: { limit: 2, delay: '10 seconds', backoff: 'exponential' }, timeout: '300 seconds' } as const;
/** Drawing waits its turn at the renderer: a busy one is asked again for some minutes before the body goes on without. */
const PDF_PICTURES_STEP = { retries: { limit: 4, delay: '15 seconds', backoff: 'exponential' }, timeout: '300 seconds' } as const;

/** An area of a page, `[left, top, right, bottom]` as fractions of it, drawn at `scale` pixels a printed point. */
type PdfArea = Readonly<{ page: number; box: readonly number[]; scale: number }>;

function renderFailure(error: unknown) {
	return {
		reason: errorMessage(error).slice(0, MAX_ERROR_BODY_BYTES),
		retryable: !(error instanceof NonRetryableError),
	};
}

/** A source deleted during reading must not leave newly written orphan derivatives. */
async function putPdfDerivative(
	env: CoreEnv,
	pdfStorageKey: string,
	key: string,
	value: string | Buffer,
	options: R2PutOptions,
): Promise<void> {
	await env.R2.put(key, value, options);
	// Check after the write: if deletion races before it, remove our late object;
	// if deletion starts after this check, its family scan sees our existing object.
	if (!(await env.R2.head(pdfStorageKey))) {
		await env.R2.delete(key);
		throw new NonRetryableError('PDF source was removed during processing');
	}
}

/** Keep only one bounded image row in memory while the renderer streams a batch. */
async function* renderedRows(response: Response): AsyncGenerator<Record<string, unknown>> {
	if (!response.body) throw new Error('PDF render response is empty');
	const stream = limitByteStream(
		response.body,
		RENDER_BATCH_SIZE * MAX_ROW_BYTES,
		() => new NonRetryableError('PDF render batch is too large'),
	);
	const reader = stream.getReader();
	const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
	let pending = '';
	let finished = false;
	try {
		while (!finished) {
			const { done, value } = await reader.read();
			finished = done;
			pending += decoder.decode(value, { stream: !done });
			for (let newline = pending.indexOf('\n'); newline >= 0; newline = pending.indexOf('\n')) {
				if (newline > MAX_ROW_BYTES) throw new NonRetryableError('PDF render row is too large');
				const row = pending.slice(0, newline);
				pending = pending.slice(newline + 1);
				if (row.trim()) yield JSON.parse(row) as Record<string, unknown>;
			}
			if (pending.length > MAX_ROW_BYTES) throw new NonRetryableError('PDF render row is too large');
		}
		if (pending.trim()) yield JSON.parse(pending) as Record<string, unknown>;
	} finally {
		if (!finished) await reader.cancel('Render batch consumer stopped').catch(() => undefined);
		reader.releaseLock();
	}
}

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const JPEG_SIGNATURE = Buffer.from([255, 216, 255]);

/** A row's image, a PNG or a JPEG, with the file name it is kept under; or the error the renderer gave for its area. */
function rowImage(row: Record<string, unknown>, id: string): { bytes: Buffer; filename: string } {
	if (typeof row.error === 'string') {
		const ErrorType = row.retryable === false ? NonRetryableError : Error;
		throw new ErrorType(row.error.slice(0, MAX_ERROR_BODY_BYTES));
	}
	if (typeof row.imageBase64 !== 'string' || !row.imageBase64.length || row.imageBase64.length > MAX_ROW_BYTES) {
		throw new NonRetryableError('Rendered image is missing or too large');
	}
	const bytes = Buffer.from(row.imageBase64, 'base64');
	if (bytes.length <= MAX_IMAGE_BYTES && bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return { bytes, filename: `${id}.png` };
	if (bytes.length <= MAX_IMAGE_BYTES && bytes.subarray(0, 3).equals(JPEG_SIGNATURE)) return { bytes, filename: `${id}.jpg` };
	throw new NonRetryableError('Rendered area is not a bounded PNG or JPEG');
}

/** Streams one row per area from the renderer; a row carries the area's PNG or why it failed. */
async function renderAreas(input: ReadableStream<Uint8Array>, byteLength: number, areas: readonly (PdfArea & { id: string })[]) {
	const response = await coreExports.PdfRender.getByName(PDF_RENDER_NAME).render(input, byteLength, areas);
	if (!response.ok) {
		const body = await readBoundedResponseText(response, MAX_ERROR_BODY_BYTES, 'PDF render error');
		throw statusError(response.status, [400, 413, 415, 422], `PDF render failed with ${response.status}: ${body}`);
	}
	return renderedRows(response);
}

/** One area of a PDF's page as an image, from a stream of exactly `byteLength` bytes. */
async function renderPdfArea(input: ReadableStream<Uint8Array>, byteLength: number, area: PdfArea): Promise<Buffer> {
	for await (const row of await renderAreas(input, byteLength, [{ id: 'area', ...area }])) return rowImage(row, 'area').bytes;
	throw new Error('PDF render returned nothing');
}

/** The whole first page at twice its printed size: a Letter or A4 page about 1,200 px wide, more than a card shows. */
const WHOLE_FIRST_PAGE = { page: 0, box: [0, 0, 1, 1], scale: 2 } as const;

/** The top of the stored PDF's first page, a little taller than a card's frame shows, as Images keeps it. */
async function firstPageTop(env: CoreEnv, pdfHash: string) {
	const pdf = await env.R2.get(blobKey(pdfHash));
	if (!pdf) throw new NonRetryableError('Paper PDF is not stored');
	const page = await renderPdfArea(pdf.body, pdf.size, WHOLE_FIRST_PAGE);
	const top = await env.IMAGES.input(new Blob([new Uint8Array(page)]).stream())
		.transform({ ...PAPER_PAGE_SIZE, fit: 'cover', gravity: 'top' })
		.output({ format: 'image/png' });
	return top.response().arrayBuffer();
}

/**
 * Hosts the first page of a paper or a document as its image, the one a card shows, over an image from its site:
 * that is often just a logo. `replace` renders over a first page it already has; otherwise such a one is left alone.
 * Null when there is nothing to do, no stored PDF (one read from its page has none), or it cannot be drawn.
 */
export async function stagePaperPage(env: CoreEnv, resourceId: string, { replace }: { replace: boolean }) {
	const paper = await withCoreDb(env, (db) => loadPaperPageSource(db, resourceId));
	const pdfHash = paper?.pdfHash;
	if (!paper || !pdfHash || (paper.hasPage && !replace)) return null;
	const image = await hostedPaperPage(env.IMAGES, resourceId, pdfHash, () => firstPageTop(env, pdfHash)).catch((error: unknown) => {
		if (!(error instanceof NonRetryableError)) throw error;
		console.warn({ tag: 'PAPER_PAGE', event: 'pdf_refused', resource_id: resourceId, error: errorMessage(error) });
		return null;
	});
	if (!image) return null;
	await withCoreDb(env, (db) => writePaperPage(db, resourceId, image));
	return image;
}

/** A crop's hosted picture, by its id: what the body's image nodes name. */
type PdfPictures = Record<string, HostedPicture>;

/** The pictures of a stored PDF already hosted, which a retried step resumes from. */
async function hostedPdfPictures(env: CoreEnv, inputContentHash: string, crops: readonly PdfPictureCrop[]): Promise<PdfPictures> {
	const owner = keyImageOwner('pdf', inputContentHash);
	const hosted: PdfPictures = {};
	for (let offset = 0; offset < crops.length; offset += RENDER_BATCH_SIZE) {
		await Promise.all(
			crops.slice(offset, offset + RENDER_BATCH_SIZE).map(async ({ id }) => {
				const picture = await ownedImage(env.IMAGES, owner, pictureName(id));
				if (picture) hosted[id] = picture;
			}),
		);
	}
	return hosted;
}

/**
 * Draws and hosts a stored PDF's pictures, kept for the PDF, whose bytes decide them, until it goes. A picture is
 * optional, as any body's is: one that cannot be drawn or hosted is left out, and one that may yet be (the renderer
 * busy, Images unreachable) fails the step after the rest are hosted, so that it is tried again from them.
 */
async function hostPdfPictures(env: CoreEnv, inputContentHash: string, crops: readonly PdfPictureCrop[]): Promise<PdfPictures> {
	const owner = keyImageOwner('pdf', inputContentHash);
	const pdfStorageKey = blobKey(inputContentHash);
	const hosted = await hostedPdfPictures(env, inputContentHash, crops);
	const failed = new Map<string, ReturnType<typeof renderFailure>>();
	const missing = crops.filter(({ id }) => !hosted[id]);
	for (let offset = 0; offset < missing.length; offset += RENDER_BATCH_SIZE) {
		const batch = missing.slice(offset, offset + RENDER_BATCH_SIZE);
		try {
			const pdf = await env.R2.get(pdfStorageKey);
			if (!pdf) throw new NonRetryableError('PDF source object is missing');
			const rows = await renderAreas(
				pdf.body,
				pdf.size,
				batch.map(({ id, page, box }) => ({ id, page, box, scale: PICTURE_SCALE })),
			);
			const expected = new Set(batch.map(({ id }) => id));
			const uploadLimit = pLimit(3);
			const uploads: Promise<void>[] = [];
			for await (const row of rows) {
				const id = row.id;
				if (typeof id !== 'string' || !expected.delete(id)) throw new Error('PDF render returned an unexpected or duplicate ID');
				uploads.push(
					uploadLimit(async () => {
						try {
							const { bytes, filename } = rowImage(row, id);
							hosted[id] = await hostOwnedImage(env.IMAGES, owner, pictureName(id), bytes, filename);
						} catch (error) {
							failed.set(id, renderFailure(error));
						}
					}),
				);
			}
			await Promise.all(uploads);
			for (const id of expected) failed.set(id, { reason: 'PDF render ended before this area was returned', retryable: true });
		} catch (error) {
			for (const { id } of batch) if (!hosted[id]) failed.set(id, renderFailure(error));
		}
	}
	const [firstId, first] = [...failed][0] ?? [];
	console.info({
		tag: 'PDF_PARSE',
		event: 'pdf_pictures_hosted',
		crop_count: crops.length,
		ready_count: Object.keys(hosted).length,
		...(first ? { first_failure: `${firstId}: ${first.reason}` } : {}),
	});
	if ([...failed.values()].some(({ retryable }) => retryable))
		throw new Error(`PDF pictures incomplete: ${Object.keys(hosted).length}/${crops.length}; ${firstId}: ${first?.reason}`);
	return hosted;
}

/** A picture as large as it is shown: its pixels at the scale a reader sees it, which a sharp screen fills. */
function shownSize(picture: HostedPicture): HostedPicture {
	const shown = (pixels: number | null) => (pixels === null ? null : Math.round((pixels * PICTURE_SHOWN_SCALE) / PICTURE_SCALE));
	return { ...picture, width: shown(picture.width), height: shown(picture.height) };
}

/** The OCR kept beside the PDF, if this model read these bytes. */
async function readOcrArtifact(env: CoreEnv, pdfStorageKey: string, inputContentHash: string): Promise<OcrDocument | null> {
	const object = await env.R2.get(structuredPdfDocumentKey(pdfStorageKey));
	if (!object) return null;
	const { artifactVersion, inputSha256 } = object.customMetadata ?? {};
	if (
		artifactVersion !== OCR_ARTIFACT_VERSION ||
		inputSha256 !== inputContentHash ||
		object.size < 1 ||
		object.size > MAX_OCR_RESPONSE_BYTES
	) {
		await object.body.cancel('PDF OCR artifact is stale');
		return null;
	}
	const parsed = OcrDocumentSchema.safeParse(await object.json());
	if (!parsed.success) console.warn({ tag: 'PDF_PARSE', event: 'pdf_ocr_artifact_invalid', error: parsed.error.message.slice(0, 500) });
	return parsed.success ? parsed.data : null;
}

/** A stored PDF to read, kept under `blobKey(inputContentHash)`: an owned upload has no URL, a fetched one keeps where it was fetched from. */
type PdfSource = Readonly<{ url: string | null; fileName: string | null; inputContentHash: string; sourceLabel: string }>;

/** The PDF's OCR, read by Mistral once per PDF and model and kept beside it. */
async function pdfOcr(env: CoreEnv, { inputContentHash, sourceLabel }: PdfSource): Promise<OcrDocument> {
	const pdfStorageKey = blobKey(inputContentHash);
	const kept = await readOcrArtifact(env, pdfStorageKey, inputContentHash);
	if (kept) return kept;
	const object = await env.R2.get(pdfStorageKey);
	if (!object) throw new NonRetryableError('PDF source object is missing');
	if (object.size < 1 || object.size > MAX_PDF_BYTES) {
		await object.body.cancel('PDF source size is invalid');
		throw new NonRetryableError(`PDF source object must contain 1-${MAX_PDF_BYTES} bytes`);
	}
	const startedAt = Date.now();
	let document: OcrDocument;
	try {
		document = await recognizePdf(env.MISTRAL_API_KEY, object.body, object.size);
	} catch (error) {
		console.error({ tag: 'PDF_PARSE', event: 'pdf_ocr_failed', source: sourceLabel, error: errorMessage(error) });
		throw error;
	}
	console.info({
		tag: 'PDF_PARSE',
		event: 'pdf_ocr_completed',
		source: sourceLabel,
		pages: document.pages.length,
		ms: Date.now() - startedAt,
	});
	await putPdfDerivative(env, pdfStorageKey, structuredPdfDocumentKey(pdfStorageKey), JSON.stringify(document), {
		customMetadata: { artifactVersion: OCR_ARTIFACT_VERSION, inputSha256: inputContentHash },
	});
	return document;
}

/**
 * The PDF's pictures hosted: drawn in a step of their own, which the body waits for but never fails by. When its tries
 * are spent, the body has the pictures hosted by then.
 */
async function stagePdfPictures(env: CoreEnv, step: WorkflowStep, pdf: PdfSource, scope: string, crops: readonly PdfPictureCrop[]) {
	if (!crops.length) return {};
	try {
		return await stepJson(step, `host-pdf-pictures-v1-${scope}`, PDF_PICTURES_STEP, () =>
			hostPdfPictures(env, pdf.inputContentHash, crops),
		);
	} catch (error) {
		console.warn({ tag: 'PDF_PARSE', event: 'pdf_pictures_incomplete', source: pdf.sourceLabel, error: errorMessage(error) });
		return stepJson(step, `find-pdf-pictures-v1-${scope}`, PDF_PARSE_STEP, () => hostedPdfPictures(env, pdf.inputContentHash, crops));
	}
}

/** The stored PDF's own outline, as the renderer reads it: empty for a PDF that has none. */
async function readPdfOutline(env: CoreEnv, inputContentHash: string): Promise<PdfOutline> {
	const pdf = await env.R2.get(blobKey(inputContentHash));
	if (!pdf) throw new NonRetryableError('PDF source object is missing');
	const response = await coreExports.PdfRender.getByName(PDF_RENDER_NAME).outline(pdf.body, pdf.size);
	if (!response.ok) {
		const body = await readBoundedResponseText(response, MAX_ERROR_BODY_BYTES, 'PDF outline error');
		throw statusError(response.status, [400, 413, 415, 422], `PDF outline failed with ${response.status}: ${body}`);
	}
	const answer = JSON.parse(await readBoundedResponseText(response, MAX_OUTLINE_BYTES, 'PDF outline', true)) as { outline?: unknown };
	return PdfOutlineSchema.parse(answer.outline);
}

/**
 * The PDF's outline, asked in a step of its own, which the body waits for but never fails by: a PDF the renderer
 * cannot open, or could not get to, is ranked as one without an outline.
 */
async function stagePdfOutline(env: CoreEnv, step: WorkflowStep, pdf: PdfSource, scope: string): Promise<PdfOutline> {
	try {
		return await stepJson(step, `read-pdf-outline-v1-${scope}`, PDF_PICTURES_STEP, () => readPdfOutline(env, pdf.inputContentHash));
	} catch (error) {
		console.warn({ tag: 'PDF_PARSE', event: 'pdf_outline_unread', source: pdf.sourceLabel, error: errorMessage(error) });
		return [];
	}
}

/**
 * Mistral reads the body of every PDF. Its first page is where it prints its DOI or arXiv id and its title; without a
 * printed title it is titled by its file name.
 */
export async function stagePdfDocument(env: CoreEnv, step: WorkflowStep, pdf: PdfSource): Promise<ReadDocument> {
	// A fetched PDF is one of several a run may read; an owned upload is the run's only one.
	const scope = pdf.url ? blobKey(pdf.inputContentHash) : 'stored';
	const crops = await stepJson(step, `read-pdf-ocr-v1-${scope}`, PDF_PARSE_STEP, async () => pdfPictureCrops(await pdfOcr(env, pdf)));
	const outline = await stagePdfOutline(env, step, pdf, scope);
	const pictures = await stagePdfPictures(env, step, pdf, scope, crops);
	const body = await stepJson(step, `parse-pdf-body-v9-${scope}`, PDF_PARSE_STEP, async () => {
		const pdfStorageKey = blobKey(pdf.inputContentHash);
		// A PDF removed meanwhile was swept before its pictures were stored: nothing would remove them later.
		if (!(await env.R2.head(pdfStorageKey))) {
			await deleteOwnedImages(env.IMAGES, keyImageOwner('pdf', pdf.inputContentHash).creator);
			throw new NonRetryableError('PDF source was removed during processing');
		}
		const { tree, references, paperIdentifierText, title, parse } = normalizeOcrPdf(
			await pdfOcr(env, pdf),
			new Map(Object.entries(pictures).map(([id, picture]) => [id, shownSize(picture)])),
			outline,
		);
		console.info({
			tag: 'PDF_PARSE',
			event: 'pdf_body_completed',
			source: pdf.sourceLabel,
			crops: crops.length,
			outline: outline.length,
			...parse,
		});
		return { tree, references, paperIdentifierText, title };
	});
	if (!body.tree.children.length) throw new NonRetryableError(`${pdf.sourceLabel} has no readable text`);
	const name = pdf.fileName?.trim() || 'PDF';
	return {
		url: pdf.url,
		title: body.title ?? (name.replace(/\.[a-z0-9]{1,8}$/i, '') || name),
		source: pdf.url ? new URL(pdf.url).hostname.replace(/^www\./, '') : 'File',
		printed: { ...paperIdentityFromText(body.paperIdentifierText), title: body.title },
		fileType: PDF_MIME,
		pdfHash: pdf.inputContentHash,
		tree: body.tree,
		references: body.references,
	};
}

function decodedPathSegment(segment: string): string {
	try {
		return decodeURIComponent(segment);
	} catch {
		// Keep a malformed path segment in its encoded form.
		return segment;
	}
}

/** A fetched public PDF is stored by its bytes, like any upload. */
export async function storePublicPdfResponse(env: CoreEnv, response: Response, sourceUrl: string): Promise<PdfSource> {
	const source = new URL(sourceUrl);
	// Checkpoint the bounded source before parsing; retries must not download it again.
	const bytes = await readBoundedBytes(response, MAX_PDF_BYTES, 'PDF', true);
	if (!bytes.byteLength) throw new NonRetryableError('Fetched PDF response body is empty');
	// Reject HTML/error payloads before storing them as PDFs or reading them.
	if (!Buffer.from(bytes, 0, Math.min(bytes.byteLength, 1024)).includes('%PDF-')) {
		throw new NonRetryableError('Fetched PDF response has no PDF header');
	}
	const inputContentHash = hash('sha256', new Uint8Array(bytes), 'hex');
	await env.R2.put(blobKey(inputContentHash), bytes, { httpMetadata: { contentType: 'application/pdf' } });
	const fileName = source.pathname.split('/').filter(Boolean).at(-1) ?? null;
	return {
		url: source.toString(),
		fileName: fileName && decodedPathSegment(fileName),
		inputContentHash,
		sourceLabel: `Public PDF ${inputContentHash}`,
	};
}

const PORT = 8080;
/** The renderer starts in seconds, so it need not idle long between a PDF's batches. */
const INACTIVITY_TIMEOUT_MS = 30 * 1000;
const READY_TIMEOUT_MS = 60_000;
const READY_POLL_MS = 250;
const PING_TIMEOUT_MS = 5_000;
const RENDER_REQUEST_TIMEOUT_MS = 240_000;

/** Durable Object-scheduled PDF renderer and reader (pdf.js and canvas). Each call streams one R2 PDF into the container. */
export class PdfRender extends DurableObject<CoreEnv> {
	constructor(ctx: DurableObjectState, env: CoreEnv) {
		super(ctx, env);
		// Inactivity timeouts do not survive a Durable Object restart.
		const container = ctx.container;
		if (container?.running) void ctx.blockConcurrencyWhile(() => container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS));
	}

	/** Streams one PNG row per area. */
	render(input: ReadableStream<Uint8Array>, byteLength: number, areas: readonly (PdfArea & { id: string })[]) {
		return this.ask('render', input, byteLength, { 'x-pdf-areas': JSON.stringify(areas) });
	}

	/** The PDF's own outline as JSON: `{ outline: [{ depth, title }] }`. */
	outline(input: ReadableStream<Uint8Array>, byteLength: number) {
		return this.ask('outline', input, byteLength, {});
	}

	private async ask(what: 'render' | 'outline', input: ReadableStream<Uint8Array>, byteLength: number, headers: Record<string, string>) {
		const port = await this.ensureReady(input, byteLength);
		const startedAt = Date.now();
		const response = await port.fetch(`http://pdf-render/${what}`, {
			body: input.pipeThrough(new FixedLengthStream(byteLength)),
			headers: { 'content-type': 'application/pdf', ...headers },
			method: 'POST',
			signal: AbortSignal.timeout(RENDER_REQUEST_TIMEOUT_MS),
		});
		console.info({
			tag: 'PDF_PARSE',
			event: 'pdf_render_request_completed',
			asked: what,
			status: response.status,
			duration_ms: Date.now() - startedAt,
			byte_length: byteLength,
		});
		return response;
	}

	private async ensureReady(input: ReadableStream<Uint8Array>, byteLength: number): Promise<Fetcher> {
		const startedAt = Date.now();
		const coldStart = !this.ctx.container?.running;
		try {
			const container = this.ctx.container;
			if (!container) throw new Error('PdfRender has no attached container');
			if (coldStart) {
				// pdf.js holds a whole PDF and its decoded images: a large scanned one peaks near 700 MiB, past `lite`'s
				// 256 MiB, and the Durable Object scheduling policy offers nothing between that and `standard-1`.
				container.start({ enableInternet: false, image: container.images['pdf-render'], instance: 'standard-1' });
				this.ctx.waitUntil(
					container.monitor().then(
						() => console.info({ tag: 'PDF_PARSE', event: 'pdf_render_container_exited' }),
						(error: unknown) =>
							console.error({
								tag: 'PDF_PARSE',
								event: 'pdf_render_container_crashed',
								error: errorMessage(error),
								exit_code: (error as { exitCode?: number } | null)?.exitCode ?? null,
							}),
					),
				);
				await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
			}
			const port = container.getTcpPort(PORT);
			await waitForPort(container, port);
			console.info({
				tag: 'PDF_PARSE',
				event: 'pdf_render_container_ready',
				cold_start: coldStart,
				ready_ms: Date.now() - startedAt,
				byte_length: byteLength,
			});
			return port;
		} catch (error) {
			console.error({
				tag: 'PDF_PARSE',
				event: 'pdf_render_container_not_ready',
				cold_start: coldStart,
				waited_ms: Date.now() - startedAt,
				error: errorMessage(error),
			});
			await input.cancel('PDF container failed to become ready');
			throw error;
		}
	}
}

/** `start()` returns before the server listens; any HTTP response (the server 404s pings) means it is ready. */
async function waitForPort(container: Container, port: Fetcher): Promise<void> {
	const deadline = Date.now() + READY_TIMEOUT_MS;
	for (;;) {
		try {
			const response = await port.fetch('http://pdf-render/ping', { signal: AbortSignal.timeout(PING_TIMEOUT_MS) });
			await response.body?.cancel();
			return;
		} catch (error) {
			const reason = errorMessage(error);
			if (!container.running) throw new Error(`PDF container exited before it became ready: ${reason}`);
			if (Date.now() >= deadline) throw new Error(`PDF container did not become ready: ${reason}`);
			await scheduler.wait(READY_POLL_MS);
		}
	}
}
