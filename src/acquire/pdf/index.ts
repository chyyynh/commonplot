import { Buffer } from 'node:buffer';
import { hash } from 'node:crypto';
import { DurableObject, type WorkflowStep } from 'cloudflare:workers';
import { NonRetryableError } from 'cloudflare:workflows';
import pLimit from 'p-limit';
import { keyImageOwner } from '../../contracts/image-mapping.ts';
import { paperIdentityFromText } from '../../contracts/paper-identity.ts';
import { blobKey, PDF_MIME, structuredPdfDocumentKey } from '../../contracts/storage-keys.ts';
import { coreExports } from '../../exports.ts';
import { deleteOwnedImages, type HostedPicture, hostOwnedImage, ownedImage } from '../../lib/image-rehosting.ts';
import { errorMessage, limitByteStream, readBoundedBytes, readBoundedResponseText, statusError } from '../../lib/response.ts';
import { stepJson } from '../../lib/workflow-step.ts';
import { withCoreDb } from '../../store/db';
import { loadPaperPdfHash, writePaperPage } from '../../store/resources';
import type { ReadDocument } from '../types.ts';
import {
	MAX_OCR_RESPONSE_BYTES,
	normalizeOcrPdf,
	OCR_ARTIFACT_VERSION,
	type OcrDocument,
	OcrDocumentSchema,
	type PdfOutline,
	PdfOutlineSchema,
	type PdfPictureCrop,
	pdfPictureCrops,
	recognizePdf,
} from './ocr.ts';

const MAX_PDF_BYTES = 25 * 1024 * 1024;
const MAX_ERROR_BODY_BYTES = 4_096;
const PDF_RENDER_NAME = 'pdf-render-v1';
const RENDER_BATCH_SIZE = 64;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_ROW_BYTES = Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 4_096;
/**
 * A picture is drawn at four pixels a printed point and shown at two: as large as twice its printed size, with the
 * pixels a sharp screen draws that with. A picture hosted at another scale is another image.
 */
const PICTURE_SCALE = 4;
const PICTURE_SHOWN_SCALE = 2;
const pictureName = (id: string) => `${id}-x${PICTURE_SCALE}`;
const COVER_ID = 'cover';
const COVER_NAME = 'cover-v1';
/** The whole first page at twice its printed size (~1,200 px wide for Letter/A4). */
const FIRST_PAGE = { id: COVER_ID, page: 0, box: [0, 0, 1, 1], scale: 2 } as const;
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
async function* renderedRows(response: Response, expectedRows: number): AsyncGenerator<Record<string, unknown>> {
	if (!response.body) throw new Error('PDF render response is empty');
	const stream = limitByteStream(
		response.body,
		(expectedRows + 2) * MAX_ROW_BYTES,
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

/** A row's image, a PNG or a JPEG, with its dimensions and file name; or the error the renderer gave for its area. */
function rowImage(
	row: Record<string, unknown>,
	id: string,
): { bytes: Buffer; filename: string; dimensions?: { width: number; height: number } } {
	if (typeof row.error === 'string') {
		const ErrorType = row.retryable === false ? NonRetryableError : Error;
		throw new ErrorType(row.error.slice(0, MAX_ERROR_BODY_BYTES));
	}
	if (typeof row.imageBase64 !== 'string' || !row.imageBase64.length || row.imageBase64.length > MAX_ROW_BYTES) {
		throw new NonRetryableError('Rendered image is missing or too large');
	}
	const dimensions =
		typeof row.width === 'number' &&
		typeof row.height === 'number' &&
		Number.isSafeInteger(row.width) &&
		Number.isSafeInteger(row.height) &&
		row.width > 0 &&
		row.height > 0
			? { width: row.width, height: row.height }
			: undefined;
	const bytes = Buffer.from(row.imageBase64, 'base64');
	if (bytes.length <= MAX_IMAGE_BYTES && bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return { bytes, filename: `${id}.png`, dimensions };
	if (bytes.length <= MAX_IMAGE_BYTES && bytes.subarray(0, 3).equals(JPEG_SIGNATURE)) return { bytes, filename: `${id}.jpg`, dimensions };
	throw new NonRetryableError('Rendered area is not a bounded PNG or JPEG');
}

/** Streams outline (optional) and one image row per area from the renderer. */
async function renderAreas(
	input: ReadableStream<Uint8Array>,
	byteLength: number,
	areas: readonly (PdfArea & { id: string })[],
	options: { outline?: boolean } = {},
) {
	const response = await coreExports.PdfRender.getByName(PDF_RENDER_NAME).render(input, byteLength, areas, options);
	if (!response.ok) {
		const body = await readBoundedResponseText(response, MAX_ERROR_BODY_BYTES, 'PDF render error');
		throw statusError(response.status, [400, 413, 415, 422], `PDF render failed with ${response.status}: ${body}`);
	}
	return renderedRows(response, areas.length);
}

async function drawFirstPage(env: CoreEnv, pdfHash: string) {
	const pdf = await env.R2.get(blobKey(pdfHash));
	if (!pdf) throw new NonRetryableError('Paper PDF is not stored');
	for await (const row of await renderAreas(pdf.body, pdf.size, [FIRST_PAGE])) return rowImage(row, 'paper-page');
	throw new Error('PDF render returned nothing');
}

/**
 * Hosts the first page of a stored PDF as its cover image under `keyImageOwner('pdf', pdfHash)` and records it on
 * `resourceId`. Used for backfills and as a fallback when rendering was busy during ingest.
 */
export async function stagePaperPage(env: CoreEnv, resourceId: string) {
	const pdfHash = await withCoreDb(env, (db) => loadPaperPdfHash(db, resourceId));
	if (!pdfHash) return null;
	const owner = keyImageOwner('pdf', pdfHash);
	try {
		let image = await ownedImage(env.IMAGES, owner, COVER_NAME);
		if (!image) {
			const { bytes, filename, dimensions } = await drawFirstPage(env, pdfHash);
			image = await hostOwnedImage(env.IMAGES, owner, COVER_NAME, bytes, filename, dimensions);
		}
		const page = image;
		await withCoreDb(env, (db) => writePaperPage(db, resourceId, page));
		return page;
	} catch (error) {
		if (!(error instanceof NonRetryableError)) throw error;
		console.warn({ tag: 'PAPER_PAGE', event: 'pdf_refused', resource_id: resourceId, error: errorMessage(error) });
		return null;
	}
}

/** A crop's hosted picture, by its id: what the body's image nodes name. */
type PdfPictures = Record<string, HostedPicture>;

/** Reads outline and hosts the first-page cover in one fast pass (run in parallel with Mistral OCR to warm the container). */
async function hostPdfCoverAndOutline(
	env: CoreEnv,
	inputContentHash: string,
): Promise<{ outline: PdfOutline; cover: HostedPicture | null }> {
	const owner = keyImageOwner('pdf', inputContentHash);
	let cover = await ownedImage(env.IMAGES, owner, COVER_NAME);
	const pdf = await env.R2.get(blobKey(inputContentHash));
	if (!pdf) throw new NonRetryableError('PDF source object is missing');
	let outline: PdfOutline = [];
	const areas = cover ? [] : [FIRST_PAGE];
	for await (const row of await renderAreas(pdf.body, pdf.size, areas, { outline: true })) {
		if ('outline' in row) {
			const parsed = PdfOutlineSchema.safeParse(row.outline);
			if (parsed.success) outline = parsed.data;
			continue;
		}
		if (row.id === COVER_ID) {
			const { bytes, filename, dimensions } = rowImage(row, 'paper-page');
			cover = await hostOwnedImage(env.IMAGES, owner, COVER_NAME, bytes, filename, dimensions);
		}
	}
	return { outline, cover };
}

/** Already-hosted body figures for a PDF; checks the first crop alone so brand-new PDFs skip N-1 lookups. */
async function hostedPdfPictures(env: CoreEnv, inputContentHash: string, crops: readonly PdfPictureCrop[]): Promise<PdfPictures> {
	if (!crops.length) return {};
	const owner = keyImageOwner('pdf', inputContentHash);
	const first = await ownedImage(env.IMAGES, owner, pictureName(crops[0]!.id));
	if (!first) return {};
	const pictures: PdfPictures = { [crops[0]!.id]: first };
	for (let offset = 1; offset < crops.length; offset += 8) {
		await Promise.all(
			crops.slice(offset, offset + 8).map(async ({ id }) => {
				const picture = await ownedImage(env.IMAGES, owner, pictureName(id));
				if (picture) pictures[id] = picture;
			}),
		);
	}
	return pictures;
}

/** Crops and hosts a PDF's body figures in one container pass (up to 64 figures) using the already-warm container. */
async function hostPdfPictures(env: CoreEnv, inputContentHash: string, crops: readonly PdfPictureCrop[]): Promise<PdfPictures> {
	const owner = keyImageOwner('pdf', inputContentHash);
	const pdfStorageKey = blobKey(inputContentHash);
	const pictures = await hostedPdfPictures(env, inputContentHash, crops);
	const missingCrops = crops.filter(({ id }) => !pictures[id]);
	if (!missingCrops.length) return pictures;

	const failed = new Map<string, ReturnType<typeof renderFailure>>();
	for (let offset = 0; offset < missingCrops.length; offset += RENDER_BATCH_SIZE) {
		const batch = missingCrops
			.slice(offset, offset + RENDER_BATCH_SIZE)
			.map(({ id, page, box }) => ({ id, page, box, scale: PICTURE_SCALE }));
		try {
			const pdf = await env.R2.get(pdfStorageKey);
			if (!pdf) throw new NonRetryableError('PDF source object is missing');
			const rows = await renderAreas(pdf.body, pdf.size, batch);
			const expected = new Set(batch.map(({ id }) => id));
			const uploadLimit = pLimit(3);
			const uploads: Promise<void>[] = [];
			for await (const row of rows) {
				const id = row.id;
				if (typeof id !== 'string' || !expected.delete(id)) throw new Error('PDF render returned an unexpected or duplicate ID');
				uploads.push(
					uploadLimit(async () => {
						try {
							const { bytes, filename, dimensions } = rowImage(row, id);
							pictures[id] = await hostOwnedImage(env.IMAGES, owner, pictureName(id), bytes, filename, dimensions);
						} catch (error) {
							failed.set(id, renderFailure(error));
						}
					}),
				);
			}
			await Promise.all(uploads);
			for (const id of expected) failed.set(id, { reason: 'PDF render ended before this area was returned', retryable: true });
		} catch (error) {
			for (const { id } of batch) if (!pictures[id]) failed.set(id, renderFailure(error));
		}
	}

	const [firstId, first] = [...failed][0] ?? [];
	console.info({
		tag: 'PDF_PARSE',
		event: 'pdf_pictures_hosted',
		crop_count: crops.length,
		ready_count: Object.keys(pictures).length,
		...(first ? { first_failure: `${firstId}: ${first.reason}` } : {}),
	});
	if ([...failed.values()].some(({ retryable }) => retryable))
		throw new Error(`PDF pictures incomplete: ${Object.keys(pictures).length}/${crops.length}; ${firstId}: ${first?.reason}`);
	return pictures;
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

/** Cover + outline pass that runs in parallel with Mistral OCR to hide container cold-start latency. */
async function stagePdfCoverAndOutline(
	env: CoreEnv,
	step: WorkflowStep,
	pdf: PdfSource,
	scope: string,
): Promise<{ outline: PdfOutline; cover: HostedPicture | null }> {
	try {
		return await stepJson(step, `render-pdf-cover-v1-${scope}`, PDF_PICTURES_STEP, () => hostPdfCoverAndOutline(env, pdf.inputContentHash));
	} catch (error) {
		console.warn({ tag: 'PDF_PARSE', event: 'pdf_cover_failed', source: pdf.sourceLabel, error: errorMessage(error) });
		return { outline: [], cover: null };
	}
}

/** Body figures hosted in one warm-container step that never fails the PDF when retries are spent. */
async function stagePdfPictures(
	env: CoreEnv,
	step: WorkflowStep,
	pdf: PdfSource,
	scope: string,
	crops: readonly PdfPictureCrop[],
): Promise<PdfPictures> {
	if (!crops.length) return {};
	try {
		return await stepJson(step, `render-pdf-crops-v1-${scope}`, PDF_PICTURES_STEP, () => hostPdfPictures(env, pdf.inputContentHash, crops));
	} catch (error) {
		console.warn({ tag: 'PDF_PARSE', event: 'pdf_pictures_incomplete', source: pdf.sourceLabel, error: errorMessage(error) });
		return stepJson(step, `find-pdf-crops-v1-${scope}`, PDF_PARSE_STEP, () => hostedPdfPictures(env, pdf.inputContentHash, crops));
	}
}

/**
 * Mistral reads the body of every PDF while PdfRender concurrently warms up to read its outline and first-page cover;
 * body figures then render in a single warm container pass.
 */
export async function stagePdfDocument(env: CoreEnv, step: WorkflowStep, pdf: PdfSource): Promise<ReadDocument> {
	// A fetched PDF is one of several a run may read; an owned upload is the run's only one.
	const scope = pdf.url ? blobKey(pdf.inputContentHash) : 'stored';
	const [crops, { outline, cover }] = await Promise.all([
		stepJson(step, `read-pdf-ocr-v1-${scope}`, PDF_PARSE_STEP, async () => pdfPictureCrops(await pdfOcr(env, pdf))),
		stagePdfCoverAndOutline(env, step, pdf, scope),
	]);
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
		...(cover ? { previewImageUrl: cover.url, previewImageWidth: cover.width, previewImageHeight: cover.height } : {}),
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
	private starting: Promise<Fetcher> | null = null;

	constructor(ctx: DurableObjectState, env: CoreEnv) {
		super(ctx, env);
		// Inactivity timeouts do not survive a Durable Object restart.
		const container = ctx.container;
		if (container?.running) void ctx.blockConcurrencyWhile(() => container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS));
	}

	/** Streams optional outline row plus one PNG/JPEG row per area. */
	async render(
		input: ReadableStream<Uint8Array>,
		byteLength: number,
		areas: readonly (PdfArea & { id: string })[],
		options: { outline?: boolean } = {},
	) {
		const port = await this.ensureReady(input, byteLength);
		const startedAt = Date.now();
		const response = await port.fetch('http://pdf-render/render', {
			body: input.pipeThrough(new FixedLengthStream(byteLength)),
			headers: {
				'content-type': 'application/pdf',
				...(areas.length ? { 'x-pdf-areas': JSON.stringify(areas) } : {}),
				...(options.outline ? { 'x-pdf-outline': '1' } : {}),
			},
			method: 'POST',
			signal: AbortSignal.timeout(RENDER_REQUEST_TIMEOUT_MS),
		});
		console.info({
			tag: 'PDF_PARSE',
			event: 'pdf_render_request_completed',
			areas: areas.length,
			outline: !!options.outline,
			status: response.status,
			duration_ms: Date.now() - startedAt,
			byte_length: byteLength,
		});
		return response;
	}

	private async ensureReady(input: ReadableStream<Uint8Array>, byteLength: number): Promise<Fetcher> {
		try {
			// Single-flight startup so concurrent cold-start requests do not race `container.start()`.
			if (!this.starting) {
				this.starting = this.startContainer(byteLength).finally(() => {
					this.starting = null;
				});
			}
			return await this.starting;
		} catch (error) {
			await input.cancel('PDF container failed to become ready');
			throw error;
		}
	}

	private async startContainer(byteLength: number): Promise<Fetcher> {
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
