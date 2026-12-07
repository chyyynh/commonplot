import { NonRetryableError } from 'cloudflare:workflows';
import { PAPER_PAGE_SIZE } from '../contracts/image-mapping';
import { blobKey } from '../contracts/storage-keys';
import { hostedPaperPage } from '../services/image-rehosting';
import { renderPdfArea } from '../services/pdf-service';
import { errorMessage } from '../services/response';
import { withCoreDb } from '../store/db';
import { loadPaperPageSource, writePaperPage } from '../store/resources';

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
