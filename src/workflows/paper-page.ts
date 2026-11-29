import { NonRetryableError } from 'cloudflare:workflows';
import { PAPER_PAGE_SIZE } from '../contracts/image-mapping';
import { blobKey } from '../contracts/storage-keys';
import { hostedPaperPage } from '../services/image-rehosting';
import { crawlerUserAgent, errorMessage, fetchOk, limitByteStream } from '../services/response';
import { MAX_PDF_BYTES, renderPdfArea } from '../services/zotero-sdt-service';
import { withCoreDb } from '../store/db';
import { loadPaperPageSource, writePaperPage } from '../store/resources';

const PDF_REQUEST_TIMEOUT_MS = 60_000;
/**
 * More than any page: the renderer clips this to the page, whatever its paper size, and scales a requested area
 * to fit its pixel budget, so this area draws a Letter or A4 page about 860 px wide.
 */
const WHOLE_FIRST_PAGE = { pageIndex: 0, rect: [0, 0, 2400, 3400] } as const;

/** The stored PDF, else one fetched for this render only: a linked PDF is not kept. */
async function paperPdf(env: CoreEnv, pdfHash: string | null, pdfUrl: string | null) {
	const stored = pdfHash ? await env.R2.get(blobKey(pdfHash)) : null;
	if (stored) return { body: stored.body, size: stored.size };
	if (!pdfUrl) throw new Error('Paper PDF is not available');
	const response = await fetchOk(pdfUrl, {
		label: 'Paper PDF request',
		timeoutMs: PDF_REQUEST_TIMEOUT_MS,
		permanent: [400, 401, 403, 404, 410, 422],
		headers: { Accept: 'application/pdf', 'User-Agent': crawlerUserAgent('commonplot-paper-page') },
	});
	if (!response.body) throw new Error('Paper PDF response is empty');
	const bytes = await new Response(
		limitByteStream(response.body, MAX_PDF_BYTES, () => new Error(`Paper PDF exceeded ${MAX_PDF_BYTES} bytes`)),
	).arrayBuffer();
	return { body: new Response(bytes).body!, size: bytes.byteLength };
}

/** The top of the first page, a little taller than a card's frame shows, as Images keeps it. */
async function firstPageTop(env: CoreEnv, pdfHash: string | null, pdfUrl: string | null) {
	const { body, size } = await paperPdf(env, pdfHash, pdfUrl);
	const page = await renderPdfArea(body, size, WHOLE_FIRST_PAGE);
	const top = await env.IMAGES.input(new Blob([new Uint8Array(page)]).stream())
		.transform({ ...PAPER_PAGE_SIZE, fit: 'cover', gravity: 'top' })
		.output({ format: 'image/png' });
	return top.response().arrayBuffer();
}

/**
 * Hosts the first page of a paper or a document as its image, the one a card shows, over an image from its site:
 * that is often just a logo. `replace` renders over a first page it already has; otherwise such a one is left alone.
 * Null when there is nothing to do, no PDF, or a publisher refuses it.
 */
export async function stagePaperPage(env: CoreEnv, resourceId: string, { replace }: { replace: boolean }) {
	const paper = await withCoreDb(env, (db) => loadPaperPageSource(db, resourceId));
	const pdf = paper?.pdfHash ?? paper?.pdfUrl;
	if (!paper || !pdf || (paper.hasPage && !replace)) return null;
	const image = await hostedPaperPage(env.IMAGES, resourceId, pdf, () => firstPageTop(env, paper.pdfHash, paper.pdfUrl)).catch(
		(error: unknown) => {
			if (!(error instanceof NonRetryableError)) throw error;
			console.warn({ tag: 'PAPER_PAGE', event: 'pdf_refused', resource_id: resourceId, error: errorMessage(error) });
			return null;
		},
	);
	if (!image) return null;
	await withCoreDb(env, (db) => writePaperPage(db, resourceId, image));
	return image;
}
