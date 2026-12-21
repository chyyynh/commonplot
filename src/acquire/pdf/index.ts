import { Buffer } from 'node:buffer';
import { hash } from 'node:crypto';
import { DurableObject, type WorkflowStep } from 'cloudflare:workers';
import { NonRetryableError } from 'cloudflare:workflows';
import pLimit from 'p-limit';
import { resourceImageOwner } from '../../contracts/image-mapping.ts';
import { paperIdentityFromText } from '../../contracts/paper-identity.ts';
import { objectKey, PDF_MIME, pdfDocumentKey, stagedPdfKey, structuredPdfDocumentKey } from '../../contracts/storage-keys.ts';
import { coreExports, WORKFLOW_LOCATION_HINT } from '../../exports.ts';
import { type HostedPicture, hostOwnedImage, ownedImage } from '../../lib/image-rehosting.ts';
import { errorMessage, limitByteStream, readBoundedBytes, readBoundedResponseText, statusError } from '../../lib/response.ts';
import { stepJson } from '../../lib/workflow-step.ts';
import { withCoreDb } from '../../store/db.ts';
import { beginFetchedPdf } from '../../store/resources.ts';
import type { ReadDocument, RunResource, StoredPdf } from '../types.ts';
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
	pageTooLarge,
	recognizePdf,
} from './ocr.ts';

const MAX_PDF_BYTES = 25 * 1024 * 1024;
const MAX_ERROR_BODY_BYTES = 4_096;
/** Pages left unread for a picture too large for Mistral, before the PDF is given up as unreadable. */
const MAX_SKIPPED_PAGES = 5;
const PDF_RENDER_NAME = 'pdf-render-v2';
const RENDER_BATCH_SIZE = 64;
/** Pictures held at once: a row is read only when an earlier one is stored, so memory does not grow with a PDF's figures. */
const MAX_PENDING_PICTURES = 3;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_ROW_BYTES = Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 4_096;
/**
 * A picture is drawn at four pixels a printed point and shown at two: as large as twice its printed size, with the
 * pixels a sharp screen draws that with. A picture hosted at another scale is another image.
 */
const PICTURE_SCALE = 4;
const PICTURE_SHOWN_SCALE = 2;
const pictureName = (pdf: PdfFile, id: string) => `${drawnFrom(pdf)}-${id}-x${PICTURE_SCALE}`;
const COVER_ID = 'cover';
const coverName = (pdf: PdfFile) => `${drawnFrom(pdf)}-cover-v1`;
/** What is drawn from a PDF is named for its bytes, so another PDF read for the same Resource draws its own. */
const drawnFrom = (pdf: PdfFile) => pdf.contentHash.slice(0, 16);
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

/**
 * A PDF read for the Resource `resourceId`, which keeps what is drawn from it. Its bytes are the stored object
 * `objectKey(objectId)`, or with `staged` a copy fetched anew for a Resource that has a file, at `stagedPdfKey(objectId)`.
 */
export type PdfFile = Readonly<{ resourceId: string; objectId: string; contentHash: string; staged?: Readonly<{ byteSize: number }> }>;

const pdfKey = (pdf: PdfFile) => (pdf.staged ? stagedPdfKey(pdf.objectId) : objectKey(pdf.objectId));

/** A source deleted during reading must not leave newly written orphan derivatives. */
async function putPdfDerivative(env: CoreEnv, pdf: PdfFile, key: string, value: string | Buffer, options: R2PutOptions): Promise<void> {
	await env.R2.put(key, value, options);
	// Check after the write: if deletion races before it, remove our late object;
	// if deletion starts after this check, its purge removes our existing object.
	if (!(await env.R2.head(pdfKey(pdf)))) {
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

/** Streams optional outline and one image row per area from the renderer for a stored PDF in R2. */
async function renderStoredPdf(
	env: CoreEnv,
	file: PdfFile,
	areas: readonly (PdfArea & { id: string })[],
	options: { outline?: boolean } = {},
) {
	const pdf = await env.R2.get(pdfKey(file));
	if (!pdf) throw new NonRetryableError('PDF source object is missing');
	const response = await coreExports.PdfRender.getByName(PDF_RENDER_NAME, { locationHint: WORKFLOW_LOCATION_HINT }).render(
		pdf.body,
		pdf.size,
		areas,
		options,
	);
	if (!response.ok) {
		const body = await readBoundedResponseText(response, MAX_ERROR_BODY_BYTES, 'PDF render error');
		throw statusError(response.status, [400, 413, 415, 422], `PDF render failed with ${response.status}: ${body}`);
	}
	return renderedRows(response, areas.length);
}

/**
 * Hosts the first page of a stored PDF as its Resource's cover image.
 * Pure R2/Images/PdfRender operation (no DB access); returns null if the PDF cannot be rendered.
 */
export async function hostPaperCover(env: CoreEnv, pdf: PdfFile): Promise<HostedPicture | null> {
	const owner = resourceImageOwner(pdf.resourceId);
	try {
		const existing = await ownedImage(env.IMAGES, owner, coverName(pdf));
		if (existing) return existing;
		for await (const row of await renderStoredPdf(env, pdf, [FIRST_PAGE])) {
			const { bytes, filename, dimensions } = rowImage(row, 'paper-page');
			return await hostOwnedImage(env.IMAGES, owner, coverName(pdf), bytes, filename, dimensions);
		}
		throw new Error('PDF render returned nothing');
	} catch (error) {
		if (!(error instanceof NonRetryableError)) throw error;
		console.warn({ tag: 'PAPER_PAGE', event: 'pdf_refused', object_id: pdf.objectId, error: errorMessage(error) });
		return null;
	}
}

/** A crop's hosted picture, by its id: what the body's image nodes name. */
type PdfPictures = Record<string, HostedPicture>;

/**
 * Reads outline and hosts the first-page cover in one fast pass (run in parallel with Mistral OCR to warm the container).
 * The outline comes first and is kept whatever becomes of the cover, which is drawn again once the Resource is written.
 */
async function hostPdfCoverAndOutline(env: CoreEnv, pdf: PdfFile): Promise<{ outline: PdfOutline; cover: HostedPicture | null }> {
	const owner = resourceImageOwner(pdf.resourceId);
	let cover = await ownedImage(env.IMAGES, owner, coverName(pdf));
	let outline: PdfOutline | null = null;
	try {
		for await (const row of await renderStoredPdf(env, pdf, cover ? [] : [FIRST_PAGE], { outline: true })) {
			if ('outline' in row) {
				const parsed = PdfOutlineSchema.safeParse(row.outline);
				outline = parsed.success ? parsed.data : [];
			} else if (row.id === COVER_ID) {
				const { bytes, filename, dimensions } = rowImage(row, 'paper-page');
				cover = await hostOwnedImage(env.IMAGES, owner, coverName(pdf), bytes, filename, dimensions);
			}
		}
	} catch (error) {
		if (!outline) throw error;
		console.warn({ tag: 'PDF_PARSE', event: 'pdf_cover_failed', object_id: pdf.objectId, error: errorMessage(error) });
	}
	return { outline: outline ?? [], cover };
}

/** Already-hosted body figures for a PDF, each looked up by itself: one that failed says nothing about the rest. */
async function hostedPdfPictures(env: CoreEnv, pdf: PdfFile, crops: readonly PdfPictureCrop[]): Promise<PdfPictures> {
	const owner = resourceImageOwner(pdf.resourceId);
	const pictures: PdfPictures = {};
	await pLimit(8).map(crops, async ({ id }) => {
		const picture = await ownedImage(env.IMAGES, owner, pictureName(pdf, id));
		if (picture) pictures[id] = picture;
	});
	return pictures;
}

/** Crops and hosts a PDF's body figures in one container pass (up to 64 figures) using the already-warm container. */
async function hostPdfPictures(env: CoreEnv, pdf: PdfFile, crops: readonly PdfPictureCrop[]): Promise<PdfPictures> {
	const owner = resourceImageOwner(pdf.resourceId);
	const pictures = await hostedPdfPictures(env, pdf, crops);
	const missingCrops = crops.filter(({ id }) => !pictures[id]);
	if (!missingCrops.length) return pictures;

	const failed = new Map<string, ReturnType<typeof renderFailure>>();
	for (let offset = 0; offset < missingCrops.length; offset += RENDER_BATCH_SIZE) {
		const batch = missingCrops
			.slice(offset, offset + RENDER_BATCH_SIZE)
			.map(({ id, page, box }) => ({ id, page, box, scale: PICTURE_SCALE }));
		try {
			const rows = await renderStoredPdf(env, pdf, batch);
			const expected = new Set(batch.map(({ id }) => id));
			const store = async (id: string, row: Record<string, unknown>) => {
				try {
					const { bytes, filename, dimensions } = rowImage(row, id);
					pictures[id] = await hostOwnedImage(env.IMAGES, owner, pictureName(pdf, id), bytes, filename, dimensions);
				} catch (error) {
					failed.set(id, renderFailure(error));
				}
			};
			const uploads = new Set<Promise<void>>();
			try {
				for await (const row of rows) {
					const id = row.id;
					if (typeof id !== 'string' || !expected.delete(id)) throw new Error('PDF render returned an unexpected or duplicate ID');
					const upload = store(id, row).finally(() => uploads.delete(upload));
					uploads.add(upload);
					if (uploads.size >= MAX_PENDING_PICTURES) await Promise.race(uploads);
				}
			} finally {
				await Promise.all(uploads);
			}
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

/**
 * The OCR kept beside the PDF, if this model read these bytes: another PDF fetched for a new Resource replaces the one
 * before it. One kept without its bytes' hash was read from a stored object whose bytes never changed.
 */
async function readOcrArtifact(env: CoreEnv, pdf: PdfFile): Promise<OcrDocument | null> {
	const object = await env.R2.get(pdfDocumentKey(pdfKey(pdf)));
	if (!object) return null;
	const { artifactVersion, contentHash } = object.customMetadata ?? {};
	if (
		artifactVersion !== OCR_ARTIFACT_VERSION ||
		(contentHash !== undefined && contentHash !== pdf.contentHash) ||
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

/** A PDF to read: an upload has no URL, a fetched one keeps where it was fetched from. */
type PdfSource = PdfFile & Readonly<{ url: string | null; fileName: string | null; sourceLabel: string }>;

/** The PDF's OCR, read by Mistral once per PDF and model and kept beside it. */
async function pdfOcr(env: CoreEnv, pdf: PdfSource): Promise<OcrDocument> {
	const { sourceLabel } = pdf;
	const kept = await readOcrArtifact(env, pdf);
	if (kept) return kept;
	const object = await env.R2.get(pdfKey(pdf));
	if (!object) throw new NonRetryableError('PDF source object is missing');
	if (object.size < 1 || object.size > MAX_PDF_BYTES) {
		await object.body.cancel('PDF source size is invalid');
		throw new NonRetryableError(`PDF source object must contain 1-${MAX_PDF_BYTES} bytes`);
	}
	const startedAt = Date.now();
	const skipped: number[] = [];
	let document: OcrDocument | undefined;
	let body: R2ObjectBody | null = object;
	while (!document) {
		if (!body) throw new NonRetryableError('PDF source object is missing');
		try {
			document = await recognizePdf(env.MISTRAL_API_KEY, body.body, body.size, skipped);
		} catch (error) {
			// A page holding a picture too large for Mistral is left unread; the rest of the PDF still is.
			const page = pageTooLarge(error);
			if (page === null || skipped.includes(page) || skipped.length >= MAX_SKIPPED_PAGES) {
				console.error({ tag: 'PDF_PARSE', event: 'pdf_ocr_failed', source: sourceLabel, skipped, error: errorMessage(error) });
				throw error;
			}
			console.warn({ tag: 'PDF_PARSE', event: 'pdf_ocr_page_skipped', source: sourceLabel, page });
			skipped.push(page);
			body = await env.R2.get(pdfKey(pdf));
		}
	}
	console.info({
		tag: 'PDF_PARSE',
		event: 'pdf_ocr_completed',
		source: sourceLabel,
		pages: document.pages.length,
		...(skipped.length ? { skipped } : {}),
		ms: Date.now() - startedAt,
	});
	await putPdfDerivative(env, pdf, pdfDocumentKey(pdfKey(pdf)), JSON.stringify(document), {
		customMetadata: { artifactVersion: OCR_ARTIFACT_VERSION, contentHash: pdf.contentHash },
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
		return await stepJson(step, `render-pdf-cover-v2-${scope}`, PDF_PICTURES_STEP, () => hostPdfCoverAndOutline(env, pdf));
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
		return await stepJson(step, `render-pdf-crops-v2-${scope}`, PDF_PICTURES_STEP, () => hostPdfPictures(env, pdf, crops));
	} catch (error) {
		console.warn({ tag: 'PDF_PARSE', event: 'pdf_pictures_incomplete', source: pdf.sourceLabel, error: errorMessage(error) });
		return stepJson(step, `find-pdf-crops-v2-${scope}`, PDF_PARSE_STEP, () => hostedPdfPictures(env, pdf, crops));
	}
}

/**
 * Mistral reads the body of every PDF while PdfRender concurrently warms up to read its outline and first-page cover;
 * body figures then render in a single warm container pass.
 */
export async function stagePdfDocument(env: CoreEnv, step: WorkflowStep, pdf: PdfSource): Promise<ReadDocument> {
	// A run may read several PDFs, each named by its bytes.
	const scope = drawnFrom(pdf);
	const [crops, { outline, cover }] = await Promise.all([
		stepJson(step, `read-pdf-ocr-v2-${scope}`, PDF_PARSE_STEP, async () => pdfPictureCrops(await pdfOcr(env, pdf))),
		stagePdfCoverAndOutline(env, step, pdf, scope),
	]);
	const pictures = await stagePdfPictures(env, step, pdf, scope, crops);
	const body = await stepJson(step, `parse-pdf-body-v10-${scope}`, PDF_PARSE_STEP, async () => {
		// A PDF removed meanwhile goes with its Resource, or with the run's own id that no row took, and its pictures with it.
		if (!(await env.R2.head(pdfKey(pdf)))) throw new NonRetryableError('PDF source was removed during processing');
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
		pdfObjectId: pdf.objectId,
		...(pdf.staged ? { pdfStaged: { contentHash: pdf.contentHash, byteSize: pdf.staged.byteSize, fileName: pdf.fileName } } : {}),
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

/**
 * A fetched public PDF. One with the bytes of `kept`, the PDF the Resource already reads, is read from it, with its OCR
 * and pictures. Otherwise one fetched for a Resource that has no row yet is that Resource's file under its id, recorded
 * pending before its bytes are put so a run that never writes it is swept; one fetched for a written Resource is staged.
 */
export async function storePublicPdfResponse(
	env: CoreEnv,
	response: Response,
	sourceUrl: string,
	resource: RunResource,
	kept?: StoredPdf,
): Promise<PdfSource> {
	const source = new URL(sourceUrl);
	// Checkpoint the bounded source before parsing; retries must not download it again.
	const bytes = await readBoundedBytes(response, MAX_PDF_BYTES, 'PDF', true);
	if (!bytes.byteLength) throw new NonRetryableError('Fetched PDF response body is empty');
	// Reject HTML/error payloads before storing them as PDFs or reading them.
	if (!Buffer.from(bytes, 0, Math.min(bytes.byteLength, 1024)).includes('%PDF-')) {
		throw new NonRetryableError('Fetched PDF response has no PDF header');
	}
	const contentHash = hash('sha256', new Uint8Array(bytes), 'hex');
	const name = source.pathname.split('/').filter(Boolean).at(-1);
	const fileName = name ? decodedPathSegment(name).slice(0, 255) : null;
	const read = { url: source.toString(), resourceId: resource.id, contentHash };
	if (kept?.contentHash === contentHash) {
		// The same bytes, in hand: put back if the kept copy was lost.
		if (!(await env.R2.head(objectKey(kept.objectId))))
			await env.R2.put(objectKey(kept.objectId), bytes, { httpMetadata: { contentType: PDF_MIME } });
		return { ...read, fileName: kept.fileName ?? fileName, objectId: kept.objectId, sourceLabel: `Public PDF ${kept.objectId}` };
	}
	if (resource.written) {
		await env.R2.put(stagedPdfKey(resource.id), bytes, { httpMetadata: { contentType: PDF_MIME } });
		return { ...read, fileName, objectId: resource.id, staged: { byteSize: bytes.byteLength }, sourceLabel: `Staged PDF ${resource.id}` };
	}
	await withCoreDb(env, (db) => beginFetchedPdf(db, resource.id, { fileName, byteSize: bytes.byteLength, contentHash }));
	await env.R2.put(objectKey(resource.id), bytes, { httpMetadata: { contentType: PDF_MIME } });
	return { ...read, fileName, objectId: resource.id, sourceLabel: `Public PDF ${resource.id}` };
}

/** The stored PDF `kept`, read for `resource`. */
export function storedPdfSource(kept: StoredPdf, resource: RunResource, url: string | null): PdfSource {
	return {
		url,
		fileName: kept.fileName,
		resourceId: resource.id,
		objectId: kept.objectId,
		contentHash: kept.contentHash,
		sourceLabel: `Stored PDF ${kept.objectId}`,
	};
}

/**
 * Makes the PDF staged for `resourceId`, with its parsed document, that Resource's file once its write kept it, or else
 * discards it. Done again after it finished, it finds nothing staged.
 */
export async function settleStagedPdf(env: CoreEnv, resourceId: string, kept: boolean) {
	const staged = stagedPdfKey(resourceId);
	const pdf = kept ? await env.R2.get(staged) : null;
	if (pdf) {
		const document = await env.R2.get(pdfDocumentKey(staged));
		if (document)
			await env.R2.put(structuredPdfDocumentKey(resourceId), await document.arrayBuffer(), { customMetadata: document.customMetadata });
		await env.R2.put(objectKey(resourceId), await pdf.arrayBuffer(), { httpMetadata: { contentType: PDF_MIME } });
	}
	await env.R2.delete([staged, pdfDocumentKey(staged)]);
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
				// 256 MiB, so it runs on `basic` (1 GiB).
				container.start({ enableInternet: false, image: container.images['pdf-render'], instance: 'basic' });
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
