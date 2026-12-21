import type { WorkflowStep } from 'cloudflare:workers';
import { NonRetryableError } from 'cloudflare:workflows';
import { paperIdentifiersFromIdentity } from '../contracts/paper-identity';
import type { ResourceIdentifier } from '../contracts/resource';
import type { ResourcePlatform } from '../contracts/resource-kinds';
import { RESOURCE_PLATFORMS, type ResolvedResourceUrl, resolveResourceUrl } from '../contracts/resource-url';
import { PDF_MIME } from '../contracts/storage-keys';
import { isPageSite, stageIdentify } from '../judge/identify';
import { stageHackerNewsAcquisition } from './hackernews';
import { stageStoredImage } from './image';
import { stageLessWrongAcquisition } from './lesswrong';
import { normalizeAcquiredResource } from './normalize';
import { printedWorkMatch, stagePaper, stageWorkCandidates } from './paper';
import { stagePdfDocument, storedPdfSource } from './pdf';
import { stageTwitterAcquisition } from './twitter';
import type {
	AcquiredResource,
	AcquisitionInput,
	ExtraResourceKey,
	ExtractionResult,
	PlatformResource,
	ReadDocument,
	StoredPdf,
} from './types';
import { stageWebAcquisition } from './web';
import { stageYouTubeAcquisition } from './youtube';

const MAX_REDIRECTS = 3;

type UrlContext = Readonly<{
	env: CoreEnv;
	step: WorkflowStep;
	processingId: string;
	detected: ResolvedResourceUrl;
	identifiers: readonly ResourceIdentifier[];
	/** The PDF the Resource already reads as, read rather than fetched again. */
	storedPdf?: StoredPdf;
	resourceId: string;
}>;

type UrlExtractor = (context: UrlContext) => Promise<ExtractionResult | null>;

/** Wraps an extractor backed by a registered `ResourcePlatform`, stamping its canonical identity onto the output. */
function platformExtractor(
	platform: ResourcePlatform,
	run: (
		env: CoreEnv,
		step: WorkflowStep,
		id: string,
	) => Promise<PlatformResource | { redirect: string; extraKeys?: readonly ExtraResourceKey[] }>,
): UrlExtractor {
	return async ({ env, step, detected }) => {
		if (detected.resourcePlatform !== platform) return null;
		const id = detected.identifiers[0]!.value;
		const acquired = await run(env, step, id);
		if ('redirect' in acquired) return { outcome: 'redirect', url: acquired.redirect, extraKeys: acquired.extraKeys };
		return {
			outcome: 'resource',
			resource: {
				...acquired,
				resourcePlatform: platform,
				resourceIdentifiers: detected.identifiers,
				url: RESOURCE_PLATFORMS[platform].url(id),
			},
		};
	};
}

/**
 * Ordered URL extractors tried before generic web fetch. Site-specific extractors that need no DB
 * `ResourcePlatform` identity plug in right alongside platform extractors.
 */
const URL_EXTRACTORS: readonly UrlExtractor[] = [
	platformExtractor('hackernews', (_env, step, id) => stageHackerNewsAcquisition(step, id)),
	platformExtractor('lesswrong', (_env, step, id) => stageLessWrongAcquisition(step, id)),
	platformExtractor('twitter', (_env, step, id) => stageTwitterAcquisition(step, id)),
	platformExtractor('youtube', stageYouTubeAcquisition),
	// A work without a PDF to read is the page its link opens.
	async ({ env, step, identifiers, storedPdf, resourceId, processingId }) => {
		if (!identifiers.length) return null;
		const paper = await stagePaper(env, step, { identifiers, ...(storedPdf ? { storedPdf } : {}), resourceId, processingId });
		return paper && { outcome: 'resource', resource: paper };
	},
	async ({ env, step, detected, storedPdf, resourceId }) =>
		storedPdf
			? { outcome: 'document', document: await stagePdfDocument(env, step, storedPdfSource(storedPdf, resourceId, detected.url)) }
			: stageWebAcquisition(env, step, detected.url, resourceId),
];

/**
 * A page or PDF is a paper only when it is the full text of a work it names: one it prints whose record carries its title,
 * or one Jev confirms. Otherwise its kind is what Jev reads it as and its identity is its URL, or for an upload its bytes,
 * which stays its owner's file.
 */
async function stageDocument(
	env: CoreEnv,
	step: WorkflowStep,
	document: ReadDocument,
	resourceId: string,
	processingId: string,
): Promise<AcquiredResource> {
	const { printed, ...read } = document;
	const candidates = printed ? await stageWorkCandidates(env, step, printed, processingId) : [];
	const printedWork = printed ? printedWorkMatch(printed, candidates) : null;
	const { kind, work } = await stageIdentify(env, step, document, printedWork ? [] : candidates, printedWork, processingId);
	if (work) {
		const identifiers = work.work?.identifiers ?? paperIdentifiersFromIdentity({ doi: work.doi });
		const paper = await stagePaper(env, step, {
			identifiers,
			...(read.fileType === PDF_MIME ? { pdf: read } : {}),
			candidate: work,
			resourceId,
			processingId,
		});
		if (paper) return paper;
	}
	return { ...read, kind };
}

type AcquiredPayload = Readonly<{ resource: AcquiredResource; unidentified: boolean }>;

async function stageUrlAcquisition(
	env: CoreEnv,
	step: WorkflowStep,
	input: { processingId: string; url: string; identifiers?: ResourceIdentifier[]; storedPdf?: StoredPdf; resourceId: string },
): Promise<AcquiredPayload> {
	let current = input.url;
	let identifiers = input.identifiers ?? [];
	let storedPdf = input.storedPdf;
	const extraKeys: ExtraResourceKey[] = [];

	for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
		const detected = resolveResourceUrl(current);
		if (!detected) throw new NonRetryableError('Resource URL must be HTTP(S) without credentials');
		const context: UrlContext = {
			env,
			step,
			processingId: input.processingId,
			detected,
			identifiers: detected.resourcePlatform ? detected.identifiers : [...identifiers, ...detected.identifiers],
			storedPdf,
			resourceId: input.resourceId,
		};
		let result: ExtractionResult | null = null;
		for (const extract of URL_EXTRACTORS) {
			result = await extract(context);
			if (result) break;
		}
		if (!result) throw new NonRetryableError(`No extractor matched ${detected.url}`);
		if (result.outcome === 'redirect') {
			if (result.extraKeys) extraKeys.push(...result.extraKeys);
			current = result.url;
			identifiers = [];
			storedPdf = undefined;
			continue;
		}
		let resource: AcquiredResource;
		let unidentified = false;
		if (result.outcome === 'resource') {
			resource = result.resource;
		} else {
			const { printed, ...read } = result.document;
			// A plain HTML page without printed paper metadata can only resolve to `blog` or `page`, so let the
			// workflow's unified Jev pass judge its kind alongside language, boilerplate and quality in one call.
			if (!printed && read.fileType !== PDF_MIME) {
				resource = { ...read, kind: isPageSite(read.url) ? 'page' : 'blog' };
				unidentified = true;
			} else {
				resource = await stageDocument(env, step, result.document, input.resourceId, input.processingId);
			}
		}
		return {
			resource: extraKeys.length ? { ...resource, extraKeys: [...(resource.extraKeys ?? []), ...extraKeys] } : resource,
			unidentified,
		};
	}
	throw new NonRetryableError(`Resource ${input.url} redirects more than ${MAX_REDIRECTS} times`);
}

/**
 * The acquired Resource, normalized, and whether its `blog`/`page` kind is deferred to the unified Jev judge step. A PDF
 * it fetches is the file of the Resource `resourceId`. An upload stays its uploader's own: a work it is read as gives it
 * that work's record, never the work's address or identifiers, so it is never another Resource.
 */
export async function stageResourceAcquisition(
	env: CoreEnv,
	step: WorkflowStep,
	input: AcquisitionInput,
	resourceId: string,
	processingId: string,
) {
	const acquired: AcquiredPayload =
		input.kind === 'url'
			? await stageUrlAcquisition(env, step, { ...input, resourceId, processingId })
			: input.kind === 'storedImage'
				? { resource: await stageStoredImage(env, step, input.image, resourceId, processingId), unidentified: false }
				: {
						resource: {
							...(await stageDocument(
								env,
								step,
								await stagePdfDocument(env, step, storedPdfSource(input.pdf, resourceId, null)),
								resourceId,
								processingId,
							)),
							url: null,
							resourceIdentifiers: [],
						},
						unidentified: false,
					};
	return {
		resource: normalizeAcquiredResource(acquired.resource, input.kind === 'url' ? input.sourceHints : undefined),
		unidentified: acquired.unidentified,
	};
}
