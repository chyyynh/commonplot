import type { WorkflowStep } from 'cloudflare:workers';
import { NonRetryableError } from 'cloudflare:workflows';
import type { Root } from 'mdast';
import { toString } from 'mdast-util-to-string';
import pLimit from 'p-limit';
import { z } from 'zod';
import { cleanText, stringifyMarkdown } from '../../contracts/markdown';
import {
	arxivDoi,
	canonicalPaperUrl,
	isPaperIdentifierScheme,
	mergePaperIdentifiers,
	normalizeArxivId,
	normalizeBibliographicText,
	normalizeDoi,
	normalizeOpenAlexId,
	paperIdentifiersFromIdentity,
	paperIdentityFromIdentifiers,
	type PaperIdentifier,
} from '../../contracts/paper-identity';
import type { ResourceIdentifier } from '../../contracts/resource';
import { askJev, mostLikely } from '../../lib/jev';
import { crawlerUserAgent, errorMessage, fetchJson, fetchOk } from '../../lib/response';
import { stepJson } from '../../lib/workflow-step';
import { stagePdfDocument, storePublicPdfResponse } from '../pdf';
import type { AcquiredResource, PaperContentSource, ReadDocument } from '../types';
import {
	fetchCrossrefDepositedReferences,
	lookupDoiWork,
	matchReferenceCandidates,
	type ReferenceCandidate,
	searchCrossrefWorks,
	type WorkCandidate,
} from './crossref';

const PAPER_METADATA_STEP = { retries: { limit: 2, delay: '15 seconds', backoff: 'exponential' }, timeout: '30 seconds' } as const;

const OPENALEX_BASE = 'https://api.openalex.org';
const OPENALEX_BATCH_SIZE = 50;
const MAX_REFERENCED_WORKS = 250;
const REQUEST_TIMEOUT_MS = 8_000;
const CONTENT_REQUEST_TIMEOUT_MS = 90_000;
const TITLE_CHECK_CHARS = 6_000;
/** Less text than this is an abstract or a stub, whatever it names. */
const MIN_FULL_TEXT_CHARS = 2_000;
const FULL_TEXT_CHECK_HEAD_CHARS = 4_000;
const FULL_TEXT_CHECK_TAIL_CHARS = 1_500;
/** What a text fetched as a work may really be, in the wording `stageFullTextCheck`'s numbers were measured with. */
const FULL_TEXT_QUESTION = {
	type: 'choice' as const,
	instructions:
		'A library fetched this document as the text of the expected work, and shows you its start and end. Going by what the text is, not by how much of it you see, what is the document?',
	criteria: {
		work: 'The expected work itself, or a copy or version of it',
		other: 'A different work: another paper or book, even on a related subject',
		about: 'Something about the expected work: a blog post, news story, review, discussion or summary',
		junk: 'Not a work: an error, login, paywall, bot check, cookie notice, listing or table of contents',
	},
};

const OpenAlexLocationSchema = z.object({
	is_oa: z.boolean().nullish(),
	landing_page_url: z.string().nullish(),
	license: z.string().nullish(),
	pdf_url: z.string().nullish(),
	source: z.object({ display_name: z.string().nullish() }).nullish(),
});

const OpenAlexWorkSchema = z.object({
	id: z.string(),
	doi: z.string().nullish(),
	type: z.string().nullish(),
	title: z.string().nullish(),
	publication_year: z.int().nullish(),
	publication_date: z.string().nullish(),
	cited_by_count: z.int().nonnegative().nullish(),
	referenced_works_count: z.int().nonnegative().nullish(),
	referenced_works: z.array(z.string()).nullish(),
	authorships: z.array(z.object({ author: z.object({ display_name: z.string().nullish() }) })).nullish(),
	abstract_inverted_index: z.record(z.string(), z.array(z.int().nonnegative())).nullish(),
	primary_location: OpenAlexLocationSchema.nullish(),
	best_oa_location: OpenAlexLocationSchema.nullish(),
	locations: z.array(OpenAlexLocationSchema).nullish(),
	has_content: z.object({ pdf: z.boolean() }).nullish(),
	content_urls: z.object({ pdf: z.string().nullish() }).nullish(),
});
const WORK_FIELDS = Object.keys(OpenAlexWorkSchema.shape).join(',');

type OpenAlexWork = z.infer<typeof OpenAlexWorkSchema>;

function licensedPdfUrl(work: OpenAlexWork): string | null {
	const locations = [work.best_oa_location, work.primary_location, ...(work.locations ?? [])];
	for (const location of locations) {
		const url = location?.is_oa === true && location.license?.trim() ? URL.parse(location.pdf_url ?? '') : null;
		if (url?.protocol === 'https:' && !url.username && !url.password) return url.toString();
	}
	return null;
}

function resolvedWorkIdentifiers(work: OpenAlexWork, inputIdentifiers: readonly PaperIdentifier[]): PaperIdentifier[] {
	const identity = paperIdentityFromIdentifiers(inputIdentifiers);
	let arxivId = identity?.arxivId ?? normalizeArxivId(work.doi);
	if (!arxivId) {
		for (const location of work.locations ?? []) {
			arxivId = normalizeArxivId(location.landing_page_url) ?? normalizeArxivId(location.pdf_url);
			if (arxivId) break;
		}
	}
	const providerDoi = normalizeDoi(work.doi);
	const arxivProxyDoi = arxivId ? arxivDoi(arxivId) : null;
	const doi = providerDoi === arxivProxyDoi ? identity?.doi : (providerDoi ?? identity?.doi);
	return mergePaperIdentifiers([
		...paperIdentifiersFromIdentity({
			doi: doi && doi !== arxivProxyDoi ? doi : undefined,
			arxivId: arxivId ?? undefined,
			openAlexId: normalizeOpenAlexId(work.id) ?? undefined,
		}),
		...inputIdentifiers
			.filter((identifier) => identifier.scheme !== 'doi' || identifier.value !== arxivProxyDoi)
			.map((identifier) => ({ ...identifier, preferred: false })),
	]);
}

function normalizeOpenAlexWork(work: OpenAlexWork, inputIdentifiers: readonly PaperIdentifier[]) {
	const pdfUrl = licensedPdfUrl(work);
	const identifiers = resolvedWorkIdentifiers(work, inputIdentifiers);
	const identity = paperIdentityFromIdentifiers(identifiers);
	const openAlexId = identity?.openAlexId;
	const contentUrl = work.has_content?.pdf === true ? URL.parse(work.content_urls?.pdf ?? '') : null;
	// Only the exact content endpoint may receive our API key.
	const contentPdfUrl =
		openAlexId &&
		contentUrl?.origin === 'https://content.openalex.org' &&
		!contentUrl.username &&
		!contentUrl.password &&
		!contentUrl.search &&
		!contentUrl.hash &&
		contentUrl.pathname === `/works/${openAlexId}.pdf`
			? contentUrl.toString()
			: null;
	const abstract =
		Object.entries(work.abstract_inverted_index ?? {})
			.flatMap(([word, positions]) => positions.map((position) => ({ position, word })))
			.sort((left, right) => left.position - right.position)
			.map(({ word }) => word)
			.join(' ')
			.trim() || undefined;
	const referencedWorks = [
		...new Set((work.referenced_works ?? []).map((id) => normalizeOpenAlexId(id)).filter((id): id is string => id !== null)),
	].slice(0, MAX_REFERENCED_WORKS);
	return {
		contentPdfUrl,
		identifiers,
		referencedWorks,
		preprint: work.type === 'preprint',
		metadata: {
			title: work.title ?? undefined,
			authors: work.authorships?.map(({ author }) => author.display_name?.trim()).filter((name): name is string => !!name) ?? [],
			abstract,
			venue: work.primary_location?.source?.display_name?.trim() || work.best_oa_location?.source?.display_name?.trim() || undefined,
			year: work.publication_year ?? undefined,
			publicationDate: work.publication_date ?? undefined,
			citedByCount: work.cited_by_count ?? undefined,
			referenceCount: work.referenced_works_count ?? undefined,
			...(pdfUrl ? { pdfUrl } : {}),
		},
	};
}

async function resolveOpenAlexPaper(input: { apiKey?: string; identifiers: readonly PaperIdentifier[] }) {
	const apiKey = input.apiKey?.trim();
	if (!apiKey) throw new NonRetryableError('OPENALEX_API_KEY is not configured');
	const identity = paperIdentityFromIdentifiers(input.identifiers);
	const doi = identity?.doi ?? (identity?.arxivId ? arxivDoi(identity.arxivId) : null);
	const workId = doi ? `https://doi.org/${encodeURIComponent(doi)}` : identity?.openAlexId ? encodeURIComponent(identity.openAlexId) : null;
	if (!workId) return null;
	const work = await fetchJson(`${OPENALEX_BASE}/works/${workId}?select=${WORK_FIELDS}`, OpenAlexWorkSchema, {
		label: 'OpenAlex request',
		timeoutMs: REQUEST_TIMEOUT_MS,
		permanent: [400, 401, 403, 410, 422],
		missing: [404],
		headers: { Accept: 'application/json', Authorization: `Bearer ${apiKey}` },
	});
	return work && normalizeOpenAlexWork(work, input.identifiers);
}

const WORD_SEGMENTER = new Intl.Segmenter(undefined, { granularity: 'word' });
const CJK = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}]/u;

function titleTokens(text: string): Set<string> {
	const tokens = new Set<string>();
	for (const { segment, isWordLike } of WORD_SEGMENTER.segment(text.normalize('NFKC').toLowerCase())) {
		if (!isWordLike) continue;
		if (CJK.test(segment)) {
			for (const char of segment) if (CJK.test(char)) tokens.add(char);
		} else {
			tokens.add(segment);
		}
	}
	return tokens;
}

/** Whether the start of a text has at least half of a title's significant tokens (CJK chars or words >= 4 chars). */
function startsWithTitle(text: string, title: string) {
	const start = titleTokens(text.slice(0, TITLE_CHECK_CHARS));
	const all = [...titleTokens(title)];
	const significant = all.filter((token) => CJK.test(token) || token.length >= 4);
	const tokens = significant.length ? significant : all;
	if (!tokens.length) return true;
	return tokens.filter((token) => start.has(token)).length * 2 >= tokens.length;
}

/** Downloads a paper's PDF, checkpoints its bytes in R2, and reads its body; failures mean this source has nothing. */
async function stageFetchedPaperPdf(
	env: CoreEnv,
	step: WorkflowStep,
	input: {
		stepName: string;
		label: string;
		requestUrl: string;
		sourceUrl?: string;
		permanent: readonly number[];
		headers?: HeadersInit;
		errorEvent: string;
		processingId: string;
	},
) {
	try {
		const source = await step.do(
			input.stepName,
			{ retries: { limit: 2, delay: '10 seconds', backoff: 'exponential' }, timeout: '300 seconds' },
			async () => {
				const response = await fetchOk(input.requestUrl, {
					label: input.label,
					timeoutMs: CONTENT_REQUEST_TIMEOUT_MS,
					permanent: input.permanent,
					headers: { Accept: 'application/pdf', ...input.headers },
				});
				return storePublicPdfResponse(env, response, input.sourceUrl ?? input.requestUrl);
			},
		);
		return await stagePdfDocument(env, step, source);
	} catch (error) {
		console.error({ tag: 'PAPER_CONTENT', event: input.errorEvent, processing_id: input.processingId, error: errorMessage(error) });
		return null;
	}
}

const OpenAlexReferencedWorksResponseSchema = z.object({
	results: z.array(
		z.object({
			doi: z.string().nullish(),
			title: z.string().nullish(),
			locations: z.array(z.object({ landing_page_url: z.string().nullish(), pdf_url: z.string().nullish() })).nullish(),
		}),
	),
});

/** Batch-loads a paper's referenced works from OpenAlex so printed citations can match their DOIs and arXiv ids. */
async function fetchOpenAlexReferencedWorks(apiKey: string, openAlexIds: readonly string[]): Promise<ReferenceCandidate[]> {
	const key = apiKey.trim();
	if (!key || !openAlexIds.length) return [];
	const chunks: string[][] = [];
	for (let offset = 0; offset < openAlexIds.length; offset += OPENALEX_BATCH_SIZE)
		chunks.push(openAlexIds.slice(offset, offset + OPENALEX_BATCH_SIZE));
	const limit = pLimit(3);
	const pages = await Promise.all(
		chunks.map((chunk) =>
			limit(() =>
				fetchJson(
					`${OPENALEX_BASE}/works?filter=${encodeURIComponent(`openalex:${chunk.join('|')}`)}&per_page=${chunk.length}&select=doi,title,locations`,
					OpenAlexReferencedWorksResponseSchema,
					{
						label: 'OpenAlex referenced works',
						timeoutMs: REQUEST_TIMEOUT_MS,
						permanent: [400, 401, 403, 410, 422],
						headers: { Accept: 'application/json', Authorization: `Bearer ${key}` },
					},
				),
			),
		),
	);
	return pages.flatMap(({ results }) =>
		results.flatMap((work) => {
			const title = work.title ? normalizeBibliographicText(work.title) : '';
			if (!title) return [];
			let arxivId = normalizeArxivId(work.doi);
			if (!arxivId) {
				for (const location of work.locations ?? []) {
					arxivId = normalizeArxivId(location.landing_page_url) ?? normalizeArxivId(location.pdf_url);
					if (arxivId) break;
				}
			}
			const providerDoi = normalizeDoi(work.doi);
			const doi = providerDoi && providerDoi !== (arxivId ? arxivDoi(arxivId) : null) ? providerDoi : null;
			return doi || arxivId ? [{ doi, arxivId, title, text: '' }] : [];
		}),
	);
}

/** OpenAlex describes every paper it has indexed; OpenAlex failing after its retries reads as not indexed. */
async function stagePaperMetadata(env: CoreEnv, step: WorkflowStep, input: { identifiers: PaperIdentifier[]; processingId: string }) {
	const startedAt = Date.now();
	const work = await stepJson(step, 'resolve-paper-openalex-v8', PAPER_METADATA_STEP, () =>
		resolveOpenAlexPaper({ apiKey: env.OPENALEX_API_KEY, identifiers: input.identifiers }),
	).catch((error: unknown) => {
		console.error({
			tag: 'PAPER_PROVIDER',
			event: 'paper_metadata_failed',
			provider: 'openalex',
			processing_id: input.processingId,
			error: errorMessage(error),
		});
		return null;
	});
	console.info({
		tag: 'PAPER_PROVIDER',
		event: 'paper_metadata',
		provider: 'openalex',
		processing_id: input.processingId,
		outcome: work ? 'resolved' : 'not_found',
		latency_ms: Date.now() - startedAt,
	});
	return work;
}

/** What a paper's full text gives it, from a PDF or its page. */
type FullText = Pick<AcquiredResource, 'title' | 'tree' | 'creators'> &
	Partial<Pick<AcquiredResource, 'references' | 'fileType' | 'pdfHash' | 'previewImageUrl' | 'previewImageWidth' | 'previewImageHeight'>>;

/**
 * Whether a text fetched for a work is that work's full text: long enough, opening with its title, and not what Jev reads as
 * about the work or as no work at all. Jev failing reads as no answer. On 652 stored and constructed texts this let through
 * 95 of 101 real papers, 8 of 47 discussions and none of 102 error pages; the title catches the wrong papers Jev misses.
 */
async function stageFullTextCheck(
	env: CoreEnv,
	step: WorkflowStep,
	input: { text: FullText; title: string; source: PaperContentSource; processingId: string },
) {
	const content = stringifyMarkdown(input.text.tree);
	const { processingId, source, title } = input;
	const log = { tag: 'PAPER_CONTENT', processing_id: processingId, source, chars: content.length };
	if (content.length < MIN_FULL_TEXT_CHARS || !startsWithTitle(content, title)) {
		console.warn({ ...log, event: 'full_text_rejected', reason: 'title_or_length' });
		return false;
	}
	const answer = await stepJson(step, `check-paper-text-v1-${source}`, PAPER_METADATA_STEP, async () => {
		const start = content.slice(0, FULL_TEXT_CHECK_HEAD_CHARS);
		const end = content.length > FULL_TEXT_CHECK_HEAD_CHARS + FULL_TEXT_CHECK_TAIL_CHARS ? content.slice(-FULL_TEXT_CHECK_TAIL_CHARS) : '';
		const state = `Expected work: ${title}\nLength: ${content.length} characters\n\nDocument start:\n${start}${end ? `\n\nDocument end:\n${end}` : ''}`;
		const { answers } = await askJev(env, { feature: 'paper-full-text', processing_id: processingId }, state, {
			identity: FULL_TEXT_QUESTION,
		});
		const [picked = null] = mostLikely(answers.identity?.probabilities ?? {}) ?? [];
		return { picked };
	}).catch((error: unknown) => {
		console.error({ ...log, event: 'full_text_check_failed', error: errorMessage(error) });
		return { picked: null };
	});
	const passed = answer.picked !== 'about' && answer.picked !== 'junk';
	console.info({ ...log, event: passed ? 'full_text_accepted' : 'full_text_rejected', reason: answer.picked });
	return passed;
}

/** The PDF a stored paper keeps, read again when no better source answers; unreadable only means this source has nothing. */
async function stageStoredPaperPdf(env: CoreEnv, step: WorkflowStep, input: { pdfHash: string; processingId: string }) {
	try {
		return await stagePdfDocument(env, step, {
			url: null,
			fileName: null,
			inputContentHash: input.pdfHash,
			sourceLabel: `Stored PDF ${input.pdfHash}`,
		});
	} catch (error) {
		console.error({ tag: 'PAPER_CONTENT', event: 'stored_pdf_failed', processing_id: input.processingId, error: errorMessage(error) });
		return null;
	}
}

/**
 * A paper is its full text; null when no source holds one that passes its check. Without an OpenAlex record, the work its
 * PDF was identified as describes it. The paper lives at its canonical identifier URL, not at the source it was read from:
 * a published paper at its DOI, and a preprint on arXiv at arXiv, whatever DOIs its copies on other servers carry. A DOI
 * link names no publisher, so its venue does.
 */
export async function stagePaper(
	env: CoreEnv,
	step: WorkflowStep,
	input: {
		identifiers: readonly ResourceIdentifier[];
		pdf?: ReadDocument;
		readPage?: () => Promise<ReadDocument | null>;
		/** The PDF the stored paper keeps, when this reacquires one. */
		storedPdfHash?: string;
		candidate?: WorkCandidate;
		processingId: string;
	},
): Promise<(AcquiredResource & { kind: 'paper'; resourcePlatform: null }) | null> {
	const { candidate, processingId } = input;
	const identifiers = mergePaperIdentifiers(
		input.identifiers.filter((identifier): identifier is PaperIdentifier => isPaperIdentifierScheme(identifier.scheme)),
	);
	const work = await stagePaperMetadata(env, step, { identifiers, processingId });
	const resourceIdentifiers = work?.identifiers ?? identifiers;
	const identity = paperIdentityFromIdentifiers(resourceIdentifiers);
	if (!identity) throw new TypeError('A paper requires a DOI, arXiv, or OpenAlex identifier');
	const url = canonicalPaperUrl(work?.preprint && identity.arxivId ? { arxivId: identity.arxivId } : identity);
	const expectedTitle = work?.metadata.title ?? candidate?.title;
	const checked = async (text: FullText | null, source: PaperContentSource) =>
		text && (await stageFullTextCheck(env, step, { text, title: expectedTitle ?? text.title ?? '', source, processingId }))
			? { text, source }
			: null;
	// A PDF in hand is the only source: an upload is that paper or stays a file. Otherwise, best first, arXiv's PDF, which its
	// identifier makes that paper's own, the PDF the stored paper keeps (what its PDF view shows, and a publisher may no longer
	// serve it), a licensed PDF, then the paper's web page.
	const readFullText = async () => {
		// An uploaded or fetched PDF in hand was already confirmed as this work by `printedWorkMatch` or `stageIdentify`;
		// skip a redundant Jev full-text check and only ensure it is not a stub.
		if (input.pdf) {
			return stringifyMarkdown(input.pdf.tree).length >= MIN_FULL_TEXT_CHARS ? { text: input.pdf, source: 'pdf' as const } : null;
		}
		const arxiv = identity.arxivId
			? await stageFetchedPaperPdf(env, step, {
					stepName: 'download-paper-arxiv-pdf-v1',
					label: 'arXiv PDF request',
					requestUrl: `https://arxiv.org/pdf/${identity.arxivId}`,
					permanent: [400, 403, 404, 410],
					headers: { 'User-Agent': crawlerUserAgent() },
					errorEvent: 'arxiv_pdf_failed',
					processingId,
				})
			: null;
		// A withdrawn paper's arXiv PDF is a one-page stub; keep only full-length papers.
		if (arxiv && stringifyMarkdown(arxiv.tree).length >= MIN_FULL_TEXT_CHARS) return { text: arxiv, source: 'arxiv_pdf' as const };
		const { storedPdfHash } = input;
		const stored = storedPdfHash
			? await checked(await stageStoredPaperPdf(env, step, { pdfHash: storedPdfHash, processingId }), 'pdf')
			: null;
		if (stored) return stored;
		const contentPdfUrl = work?.contentPdfUrl;
		const pdf = contentPdfUrl
			? await stageFetchedPaperPdf(env, step, {
					stepName: 'download-paper-openalex-pdf-v1',
					label: 'OpenAlex PDF request',
					requestUrl: `${contentPdfUrl}?api_key=${encodeURIComponent(env.OPENALEX_API_KEY.trim())}`,
					sourceUrl: contentPdfUrl,
					permanent: [400, 401, 403, 404, 410, 422],
					errorEvent: 'pdf_acquisition_failed',
					processingId,
				})
			: null;
		return (await checked(pdf, 'openalex_pdf')) ?? checked((await input.readPage?.()) ?? null, 'page');
	};
	const fullText = await readFullText();
	if (!fullText) return null;
	const { text, source: contentSource } = fullText;
	let references = text.references ?? [];
	const unresolved = references.flatMap((entry, index) => (entry.doi || entry.arxivId ? [] : [{ index, text: entry.text }]));
	const publisherDoi = identity.doi && !identity.doi.startsWith('10.48550/') ? identity.doi : null;
	if (unresolved.length && (work?.referencedWorks.length || publisherDoi)) {
		const enriched = await stepJson(step, 'enrich-paper-references-v1', PAPER_METADATA_STEP, async () => {
			const openAlexCandidates = work?.referencedWorks.length
				? await fetchOpenAlexReferencedWorks(env.OPENALEX_API_KEY, work.referencedWorks)
				: [];
			const source = openAlexCandidates.length ? 'openalex' : publisherDoi ? 'crossref' : 'none';
			const candidates = openAlexCandidates.length
				? openAlexCandidates
				: publisherDoi
					? await fetchCrossrefDepositedReferences(publisherDoi)
					: [];
			const matched = candidates.length
				? matchReferenceCandidates(unresolved, candidates).map(({ index, doi, arxivId }) => ({ index, doi, arxivId }))
				: [];
			console.info({
				tag: 'RESOURCE_REFERENCES',
				event: 'reference_enrichment_completed',
				processing_id: processingId,
				source,
				candidate_count: candidates.length,
				unresolved_reference_count: unresolved.length,
				matched_count: matched.length,
			});
			return matched;
		}).catch((error: unknown) => {
			console.warn({
				tag: 'RESOURCE_REFERENCES',
				event: 'reference_enrichment_failed',
				processing_id: processingId,
				error: errorMessage(error),
			});
			return [];
		});
		if (enriched.length) {
			const byIndex = new Map(enriched.map((hit) => [hit.index, hit]));
			references = references.map((entry, index) => {
				const hit = byIndex.get(index);
				return hit ? { ...entry, doi: hit.doi, arxivId: hit.arxivId } : entry;
			});
		}
	}
	const { abstract, authors, publicationDate, title, ...kindMetadata } = work?.metadata ?? {
		title: candidate?.title,
		authors: candidate?.authors,
		abstract: undefined,
		publicationDate: undefined,
		...(candidate?.venue ? { venue: candidate.venue } : {}),
		...(candidate?.year ? { year: candidate.year } : {}),
	};
	const publishedDate = publicationDate ? new Date(`${publicationDate}T00:00:00.000Z`) : null;
	const host = new URL(url).hostname;
	return {
		kind: 'paper',
		resourcePlatform: null,
		resourceIdentifiers,
		url,
		source: (host === 'doi.org' && kindMetadata.venue) || host,
		contentSource,
		fileType: text.fileType ?? null,
		...(text.pdfHash ? { pdfHash: text.pdfHash } : {}),
		...(text.previewImageUrl
			? {
					previewImageUrl: text.previewImageUrl,
					previewImageWidth: text.previewImageWidth ?? null,
					previewImageHeight: text.previewImageHeight ?? null,
				}
			: {}),
		title: title?.trim() || text.title || null,
		summary: abstract?.trim() || null,
		tree: text.tree,
		references,
		publishedDate: publishedDate && !Number.isNaN(publishedDate.getTime()) ? publishedDate.toISOString() : null,
		creators: authors?.length ? authors.map((literal) => ({ role: 'author', literal })) : (text.creators ?? []),
		// arXiv keeps every PDF it hosts, and most carry no license OpenAlex can report; this only links to it.
		kindMetadata: identity.arxivId ? { pdfUrl: `https://arxiv.org/pdf/${identity.arxivId}`, ...kindMetadata } : kindMetadata,
	};
}

const MAX_WORK_CANDIDATES = 6;
const DOCUMENT_LEAD_CHARS = 400;

/**
 * The works a PDF may be: those whose DOI or arXiv id it prints, as doi.org describes them, and Crossref's matches for the
 * title it prints. Whether it is any of them is Jev's to judge, so a cover page's proceedings DOI is only a candidate.
 */
function printedDois(printed: NonNullable<ReadDocument['printed']>) {
	return [printed.doi, printed.arxivId && arxivDoi(printed.arxivId)].filter((doi): doi is string => !!doi);
}

/** The work a document prints the identifier of, when that identifier's record carries the title it also prints. */
export function printedWorkMatch(printed: NonNullable<ReadDocument['printed']>, candidates: readonly WorkCandidate[]) {
	if (!printed.title) return null;
	const dois = printedDois(printed);
	const title = normalizeBibliographicText(printed.title);
	return candidates.find((candidate) => dois.includes(candidate.doi) && normalizeBibliographicText(candidate.title) === title) ?? null;
}

/** A document's opening as plain text: its byline, affiliation and venue line tell a generic title's work apart. */
function documentLead(tree: Root) {
	let lead = '';
	for (const block of tree.children) {
		if (lead.length >= DOCUMENT_LEAD_CHARS) break;
		lead += ` ${toString(block, { includeImageAlt: false })}`;
	}
	return cleanText(lead).slice(0, DOCUMENT_LEAD_CHARS);
}

/**
 * Crossref's matches are searched by the printed title alone and again with the document's opening: the opening finds a
 * generic title's work ("Complexity and Self-organization" in an encyclopedia), and it pushes other titles' works down.
 */
export async function stageWorkCandidates(
	step: WorkflowStep,
	printed: NonNullable<ReadDocument['printed']>,
	tree: Root,
	processingId: string,
) {
	const dois = printedDois(printed);
	if (!dois.length && !printed.title) return [];
	return stepJson(step, 'find-work-candidates-v2', PAPER_METADATA_STEP, async () => {
		const lead = documentLead(tree);
		const found = await Promise.allSettled([
			...dois.map((doi) => lookupDoiWork(doi)),
			printed.title ? searchCrossrefWorks(printed.title) : [],
			printed.title && lead ? searchCrossrefWorks(`${printed.title} ${lead}`) : [],
		]);
		const candidates = new Map<string, WorkCandidate>();
		for (const result of found) {
			if (result.status === 'rejected') {
				console.warn({
					tag: 'PAPER_PROVIDER',
					event: 'work_candidates_failed',
					processing_id: processingId,
					error: errorMessage(result.reason),
				});
				continue;
			}
			for (const candidate of [result.value].flat())
				if (candidate && !candidates.has(candidate.doi)) candidates.set(candidate.doi, candidate);
		}
		return [...candidates.values()].slice(0, MAX_WORK_CANDIDATES);
	});
}
