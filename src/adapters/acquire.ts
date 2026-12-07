import type { WorkflowStep } from 'cloudflare:workers';
import { NonRetryableError } from 'cloudflare:workflows';
import type { AcquiredResource, AcquisitionInput, PlatformResource, ReadDocument } from '../contracts/acquired-resource';
import { normalizeAcquiredResource } from '../contracts/normalize-resource';
import { paperIdentifiersFromIdentity } from '../contracts/paper-identity';
import type { ResourceIdentifier } from '../contracts/resource';
import type { ResourcePlatform } from '../contracts/resource-kinds';
import { RESOURCE_PLATFORMS, resolveResourceUrl } from '../contracts/resource-url';
import { PDF_MIME } from '../contracts/storage-keys';
import { stageIdentify } from '../judge/identify';
import { stagePdfDocument } from '../services/pdf-service.ts';
import { errorMessage } from '../services/response';
import { stageHackerNewsAcquisition } from './hackernews';
import { stageStoredImage } from './image';
import { stageLessWrongAcquisition } from './lesswrong';
import { printedWorkMatch, stagePaper, stageWorkCandidates } from './paper';
import { stageTwitterAcquisition } from './twitter';
import { stageWebAcquisition } from './web';
import { stageYouTubeAcquisition } from './youtube';

const MAX_REDIRECTS = 3;

/** How each platform's Resource is fetched, from the id `resolveResourceUrl` read. */
const PLATFORM_ACQUISITION: Record<
	ResourcePlatform,
	(env: CoreEnv, step: WorkflowStep, id: string) => Promise<PlatformResource | { redirect: string; hackerNewsId?: string }>
> = {
	hackernews: (_env, step, id) => stageHackerNewsAcquisition(step, id),
	lesswrong: (_env, step, id) => stageLessWrongAcquisition(step, id),
	twitter: (_env, step, id) => stageTwitterAcquisition(step, id),
	youtube: stageYouTubeAcquisition,
};

/**
 * A page or PDF is a paper only when it is the full text of a work it names: one it prints whose record carries its title,
 * or one Jev confirms. Otherwise its kind is what Jev reads it as and its identity is its URL, or for an upload its bytes,
 * which stays its owner's file.
 */
async function stageDocument(env: CoreEnv, step: WorkflowStep, document: ReadDocument, processingId: string): Promise<AcquiredResource> {
	const { printed, ...read } = document;
	const candidates = printed ? await stageWorkCandidates(step, printed, read.tree, processingId) : [];
	const printedWork = printed ? printedWorkMatch(printed, candidates) : null;
	const { kind, work } = await stageIdentify(env, step, document, printedWork ? [] : candidates, printedWork, processingId);
	if (work) {
		const identifiers = paperIdentifiersFromIdentity({ doi: work.doi });
		const source = read.fileType === PDF_MIME ? { pdf: read } : { readPage: async () => read };
		const paper = await stagePaper(env, step, { identifiers, ...source, candidate: work, processingId });
		if (paper) return paper;
	}
	return { ...read, kind };
}

/** The page a paper's link opens, when it opens one; the page failing or being a redirect only means this source has nothing. */
async function readPaperPage(env: CoreEnv, step: WorkflowStep, url: string, processingId: string) {
	try {
		const page = await stageWebAcquisition(env, step, url);
		return 'redirect' in page ? null : page;
	} catch (error) {
		console.error({ tag: 'PAPER_CONTENT', event: 'page_failed', processing_id: processingId, error: errorMessage(error) });
		return null;
	}
}

async function stageUrlAcquisition(
	env: CoreEnv,
	step: WorkflowStep,
	input: { processingId: string; url: string; identifiers?: ResourceIdentifier[]; storedPdfHash?: string; redirects?: number },
): Promise<AcquiredResource> {
	const detected = resolveResourceUrl(input.url);
	if (!detected) throw new NonRetryableError('Resource URL must be HTTP(S) without credentials');
	const redirect = (url: string) => {
		const redirects = (input.redirects ?? 0) + 1;
		if (redirects > MAX_REDIRECTS) throw new NonRetryableError(`Resource ${input.url} redirects more than ${MAX_REDIRECTS} times`);
		return stageUrlAcquisition(env, step, { processingId: input.processingId, url, redirects });
	};
	const { resourcePlatform: platform, identifiers } = detected;
	if (platform) {
		const id = identifiers[0]!.value;
		const acquired = await PLATFORM_ACQUISITION[platform](env, step, id);
		// A Hacker News link submission is the page it links to; its thread becomes a key of that Resource.
		if ('redirect' in acquired)
			return { ...(await redirect(acquired.redirect)), ...(acquired.hackerNewsId ? { hackerNewsId: acquired.hackerNewsId } : {}) };
		return { ...acquired, resourcePlatform: platform, resourceIdentifiers: identifiers, url: RESOURCE_PLATFORMS[platform].url(id) };
	}
	const paperIdentifiers = [...(input.identifiers ?? []), ...identifiers];
	if (paperIdentifiers.length) {
		const paper = await stagePaper(env, step, {
			identifiers: paperIdentifiers,
			readPage: () => readPaperPage(env, step, detected.url, input.processingId),
			...(input.storedPdfHash ? { storedPdfHash: input.storedPdfHash } : {}),
			processingId: input.processingId,
		});
		if (!paper) throw new NonRetryableError(`No full text found for ${detected.url}`);
		return paper;
	}
	const page = await stageWebAcquisition(env, step, detected.url);
	if ('redirect' in page) return redirect(page.redirect);
	return stageDocument(env, step, page, input.processingId);
}

/** The acquired Resource, normalized; its language is identified apart, so its images can be hosted meanwhile. */
export async function stageResourceAcquisition(env: CoreEnv, step: WorkflowStep, input: AcquisitionInput, processingId: string) {
	const resource =
		input.kind === 'url'
			? await stageUrlAcquisition(env, step, { ...input, processingId })
			: input.kind === 'storedImage'
				? await stageStoredImage(env, step, input.image, processingId)
				: await stageDocument(
						env,
						step,
						await stagePdfDocument(env, step, {
							url: null,
							fileName: input.pdf.fileName,
							inputContentHash: input.pdf.contentHash,
							sourceLabel: `Stored PDF ${input.objectId}`,
						}),
						processingId,
					);
	return normalizeAcquiredResource(resource, input.kind === 'url' ? input.sourceHints : undefined);
}
