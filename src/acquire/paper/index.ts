import type { WorkflowStep } from 'cloudflare:workers';
import { NonRetryableError } from 'cloudflare:workflows';
import pLimit from 'p-limit';
import { z } from 'zod';
import { stringifyMarkdown } from '../../contracts/markdown';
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

const PAPER_METADATA_STEP = { retries: { limit: 2, delay: '15 seconds', backoff: 'exponential' }, timeout: '30 seconds' } as const;

const OPENALEX_BASE = 'https://api.openalex.org';
const OPENALEX_BATCH_SIZE = 50;
const MAX_REFERENCED_WORKS = 250;
const MAX_WORK_CANDIDATES = 6;
const REQUEST_TIMEOUT_MS = 8_000;
const DOI_TIMEOUT_MS = 12_000;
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

const OpenAlexAuthorSchema = z.object({ author: z.object({ display_name: z.string().nullish() }) });

const OpenAlexWorkSchema = z.object({
	id: z.string(),
	doi: z.string().nullish(),
	type: z.string().nullish(),
	title: z.string().nullish(),
	publication_year: z.int().nullish(),
	publication_date: z.string().nullish(),
	referenced_works: z.array(z.string()).nullish(),
	authorships: z.array(OpenAlexAuthorSchema).nullish(),
	abstract_inverted_index: z.record(z.string(), z.array(z.int().nonnegative())).nullish(),
	primary_location: OpenAlexLocationSchema.nullish(),
	best_oa_location: OpenAlexLocationSchema.nullish(),
	locations: z.array(OpenAlexLocationSchema).nullish(),
	has_content: z.object({ pdf: z.boolean() }).nullish(),
	content_urls: z.object({ pdf: z.string().nullish() }).nullish(),
});
const WORK_FIELDS = Object.keys(OpenAlexWorkSchema.shape).join(',');
const OpenAlexWorksResponseSchema = z.object({ results: z.array(OpenAlexWorkSchema) });

type OpenAlexWork = z.infer<typeof OpenAlexWorkSchema>;
type NormalizedOpenAlexWork = ReturnType<typeof normalizeOpenAlexWork>;

// Some registration agencies (Airiti) return date parts as strings.
const CslDateSchema = z.object({ 'date-parts': z.array(z.array(z.coerce.number()).min(1).max(3)).min(1).max(3) }).nullish();
/** CSL JSON returned by doi.org across all DOI registrars (Crossref, DataCite, Airiti, JaLC). */
const DoiWorkSchema = z.object({
	DOI: z.string(),
	author: z
		.array(
			z.object({ family: z.string().nullish(), given: z.string().nullish(), name: z.string().nullish(), literal: z.string().nullish() }),
		)
		.nullish(),
	published: CslDateSchema,
	issued: CslDateSchema,
	title: z.union([z.string(), z.array(z.string()).max(10)]).nullish(),
	'container-title': z.union([z.string(), z.array(z.string()).max(10)]).nullish(),
});

/** A work a PDF or page may be: shown to Jev, and carried into `stagePaper` so an OpenAlex hit is never fetched twice. */
export type WorkCandidate = Readonly<{
	doi: string;
	title: string;
	authors: readonly string[];
	year: number | null;
	venue: string | null;
	publicationDate?: string | null;
	work?: NormalizedOpenAlexWork;
}>;

const firstString = (value: string | string[] | null | undefined) => (Array.isArray(value) ? value[0] : value)?.trim() || null;

function cslDate(work: z.infer<typeof DoiWorkSchema>) {
	const parts = (work.published ?? work.issued)?.['date-parts'][0];
	const year = parts?.[0];
	if (typeof year !== 'number' || !Number.isInteger(year) || year < 1800 || year > 2199) return { year: null, publicationDate: null };
	const month = parts?.[1];
	const day = parts?.[2];
	const publicationDate =
		typeof month === 'number' && month >= 1 && month <= 12 && typeof day === 'number' && day >= 1 && day <= 31
			? `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
			: null;
	return { year, publicationDate };
}

/** Zero-lag, multi-registrar DOI metadata fallback when OpenAlex has not yet indexed a work. */
async function lookupDoiWork(doi: string): Promise<WorkCandidate | null> {
	const work = await fetchJson(canonicalPaperUrl({ doi }), DoiWorkSchema, {
		label: 'doi.org request',
		timeoutMs: DOI_TIMEOUT_MS,
		permanent: [400, 401, 403, 404, 406, 410],
		missing: [404],
		headers: { Accept: 'application/vnd.citationstyles.csl+json', 'User-Agent': crawlerUserAgent() },
	});
	if (!work) return null;
	const resolvedDoi = normalizeDoi(work.DOI);
	const title = firstString(work.title);
	if (!resolvedDoi || !title) return null;
	const authors = (work.author ?? [])
		.map((author) => (author.literal || author.name || [author.given, author.family].filter(Boolean).join(' ')).trim())
		.filter(Boolean);
	return { doi: resolvedDoi, title, authors, ...cslDate(work), venue: firstString(work['container-title']) };
}

function licensedPdfUrl(work: OpenAlexWork): string | null {
	const locations = [work.best_oa_location, work.primary_location, ...(work.locations ?? [])];
	for (const location of locations) {
		const url = location?.is_oa === true && location.license?.trim() ? URL.parse(location.pdf_url ?? '') : null;
		if (url?.protocol === 'https:' && !url.username && !url.password) return url.toString();
	}
	return null;
}

function extractArxivId(
	doi: string | null | undefined,
	locations: readonly { landing_page_url?: string | null; pdf_url?: string | null }[] | null | undefined,
): string | null {
	let arxivId = normalizeArxivId(doi);
	if (!arxivId) {
		for (const location of locations ?? []) {
			arxivId = normalizeArxivId(location.landing_page_url) ?? normalizeArxivId(location.pdf_url);
			if (arxivId) break;
		}
	}
	return arxivId;
}

function resolvedWorkIdentifiers(work: OpenAlexWork, inputIdentifiers: readonly PaperIdentifier[]): PaperIdentifier[] {
	const identity = paperIdentityFromIdentifiers(inputIdentifiers);
	const arxivId = identity?.arxivId ?? extractArxivId(work.doi, work.locations);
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
			...(pdfUrl ? { pdfUrl } : {}),
		},
	};
}

function openAlexWorkCandidate(work: NormalizedOpenAlexWork): WorkCandidate | null {
	const identity = paperIdentityFromIdentifiers(work.identifiers);
	const doi = identity?.doi ?? (identity?.arxivId ? arxivDoi(identity.arxivId) : null);
	const title = work.metadata.title?.trim();
	if (!doi || !title) return null;
	return {
		doi,
		title,
		authors: work.metadata.authors.slice(0, 8),
		year: work.metadata.year ?? null,
		venue: work.metadata.venue ?? null,
		publicationDate: work.metadata.publicationDate ?? null,
		work,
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

/** Searches OpenAlex strictly by work title (covering Crossref, DataCite, arXiv, PubMed and institutional repos). */
async function searchOpenAlexWorks(apiKey: string | undefined, title: string): Promise<WorkCandidate[]> {
	const key = apiKey?.trim();
	const query = normalizeBibliographicText(title);
	if (!key || !query) return [];
	const response = await fetchJson(
		`${OPENALEX_BASE}/works?filter=${encodeURIComponent(`title.search:${query}`)}&per_page=${MAX_WORK_CANDIDATES}&select=${WORK_FIELDS}`,
		OpenAlexWorksResponseSchema,
		{
			label: 'OpenAlex title search',
			timeoutMs: REQUEST_TIMEOUT_MS,
			permanent: [400, 401, 403, 410, 422],
			headers: { Accept: 'application/json', Authorization: `Bearer ${key}` },
		},
	);
	return response.results.flatMap((work) => openAlexWorkCandidate(normalizeOpenAlexWork(work, [])) ?? []);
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
			publication_year: z.int().nullish(),
			authorships: z.array(OpenAlexAuthorSchema).nullish(),
			primary_location: z.object({ source: z.object({ display_name: z.string().nullish() }).nullish() }).nullish(),
			locations: z.array(z.object({ landing_page_url: z.string().nullish(), pdf_url: z.string().nullish() })).nullish(),
		}),
	),
});
const REFERENCED_WORK_FIELDS = 'doi,title,publication_year,authorships,primary_location,locations';

type ReferenceCandidate = Readonly<{
	doi: string | null;
	arxivId: string | null;
	normalizedTitle: string;
	title: string;
	year: number | null;
	authors: string | null;
	venue: string | null;
}>;

function significantTokens(value: string): string[] {
	return [...new Set(value.split(' ').filter((token) => token.length >= 3))];
}

function tokenCoverage(tokens: readonly string[], actual: ReadonlySet<string>): number {
	return tokens.length ? tokens.filter((token) => actual.has(token)).length / tokens.length : 0;
}

function formatReferenceAuthors(authorships: readonly z.infer<typeof OpenAlexAuthorSchema>[] | null | undefined): string | null {
	const names = (authorships ?? []).map(({ author }) => author.display_name?.trim()).filter((name): name is string => !!name);
	if (!names.length) return null;
	return names.length <= 4 ? names.join(', ') : `${names.slice(0, 3).join(', ')} et al.`;
}

/** Batch-loads a paper's referenced works from OpenAlex with structured display fields and identifiers. */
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
					`${OPENALEX_BASE}/works?filter=${encodeURIComponent(`openalex:${chunk.join('|')}`)}&per_page=${chunk.length}&select=${REFERENCED_WORK_FIELDS}`,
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
			const title = work.title?.trim() ?? '';
			const normalizedTitle = title ? normalizeBibliographicText(title) : '';
			if (!normalizedTitle) return [];
			const arxivId = extractArxivId(work.doi, work.locations);
			const providerDoi = normalizeDoi(work.doi);
			const doi = providerDoi && providerDoi !== (arxivId ? arxivDoi(arxivId) : null) ? providerDoi : null;
			if (!doi && !arxivId) return [];
			const venue = work.primary_location?.source?.display_name?.trim() || (arxivId && !doi ? 'arXiv' : null);
			return [
				{
					doi,
					arxivId,
					normalizedTitle,
					title,
					year: work.publication_year ?? null,
					authors: formatReferenceAuthors(work.authorships),
					venue,
				},
			];
		}),
	);
}

/** Pair each printed citation with its OpenAlex referenced work by identifier, exact title, or fuzzy title token coverage. */
function matchReferenceCandidates<T extends { text: string; doi: string | null; arxivId: string | null; year: number | null }>(
	printed: readonly T[],
	candidates: readonly ReferenceCandidate[],
) {
	const unused = new Set(candidates.map((candidate) => ({ candidate, tokens: significantTokens(candidate.normalizedTitle) })));
	return printed.flatMap((citation) => {
		const text = normalizeBibliographicText(citation.text);
		const textTokens = new Set(significantTokens(text));
		const matches = [...unused].filter(({ candidate, tokens }) => {
			if ((citation.doi && candidate.doi === citation.doi) || (citation.arxivId && candidate.arxivId === citation.arxivId)) return true;
			if (candidate.normalizedTitle.length >= 12 && tokens.length >= 3 && text.includes(candidate.normalizedTitle)) return true;
			if (tokens.length < 4) return false;
			const coverage = tokenCoverage(tokens, textTokens);
			if (coverage < 0.8) return false;
			const yearMatches = candidate.year !== null && (citation.year === candidate.year || text.includes(String(candidate.year)));
			return yearMatches || coverage >= 0.9;
		});
		if (new Set(matches.map(({ candidate }) => candidate.doi ?? `arxiv:${candidate.arxivId}`)).size !== 1) return [];
		for (const match of matches) unused.delete(match);
		const { doi, arxivId, title, authors, year, venue } = matches[0]!.candidate;
		return [{ ...citation, doi, arxivId, title, authors, year, venue }];
	});
}

/** OpenAlex describes every paper it has indexed; brand-new or non-indexed DOIs fall back to doi.org CSL JSON. */
async function stagePaperMetadata(
	env: CoreEnv,
	step: WorkflowStep,
	input: { identifiers: PaperIdentifier[]; allowDoiFallback: boolean; processingId: string },
) {
	const startedAt = Date.now();
	const resolved = await stepJson(step, 'resolve-paper-metadata-v1', PAPER_METADATA_STEP, async () => {
		const work = await resolveOpenAlexPaper({ apiKey: env.OPENALEX_API_KEY, identifiers: input.identifiers });
		if (work) return { work, fallback: null as WorkCandidate | null };
		if (!input.allowDoiFallback) return { work: null, fallback: null as WorkCandidate | null };
		const identity = paperIdentityFromIdentifiers(input.identifiers);
		const doi = identity?.doi ?? (identity?.arxivId ? arxivDoi(identity.arxivId) : null);
		const fallback = doi ? await lookupDoiWork(doi).catch(() => null) : null;
		return { work: null, fallback };
	}).catch((error: unknown) => {
		console.error({
			tag: 'PAPER_PROVIDER',
			event: 'paper_metadata_failed',
			provider: 'openalex',
			processing_id: input.processingId,
			error: errorMessage(error),
		});
		return { work: null, fallback: null as WorkCandidate | null };
	});
	console.info({
		tag: 'PAPER_PROVIDER',
		event: 'paper_metadata',
		provider: resolved.work ? 'openalex' : resolved.fallback ? 'doi' : 'none',
		processing_id: input.processingId,
		outcome: resolved.work || resolved.fallback ? 'resolved' : 'not_found',
		latency_ms: Date.now() - startedAt,
	});
	return resolved;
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
 * PDF was identified as (or doi.org CSL JSON) describes it. The paper lives at its canonical identifier URL, not at the
 * source it was read from: a published paper at its DOI, and a preprint on arXiv at arXiv, whatever DOIs its copies on
 * other servers carry. A DOI link names no publisher, so its venue does.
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
	const resolved = candidate?.work
		? { work: candidate.work, fallback: null }
		: await stagePaperMetadata(env, step, { identifiers, allowDoiFallback: !candidate, processingId });
	const work = resolved.work;
	const fallback = candidate ?? resolved.fallback;
	const resourceIdentifiers = work ? mergePaperIdentifiers([...work.identifiers, ...identifiers]) : identifiers;
	const identity = paperIdentityFromIdentifiers(resourceIdentifiers);
	if (!identity) throw new TypeError('A paper requires a DOI, arXiv, or OpenAlex identifier');
	const url = canonicalPaperUrl(work?.preprint && identity.arxivId ? { arxivId: identity.arxivId } : identity);
	const expectedTitle = work?.metadata.title ?? fallback?.title;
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
	const unresolved = references.flatMap((entry, index) =>
		(!entry.doi && !entry.arxivId) || !entry.title
			? [{ index, text: entry.text, doi: entry.doi, arxivId: entry.arxivId, year: entry.year }]
			: [],
	);
	if (unresolved.length && work?.referencedWorks.length) {
		const enriched = await stepJson(step, 'enrich-paper-references-v2', PAPER_METADATA_STEP, async () => {
			const candidates = await fetchOpenAlexReferencedWorks(env.OPENALEX_API_KEY, work.referencedWorks);
			const matched = candidates.length
				? matchReferenceCandidates(unresolved, candidates).map(({ index, doi, arxivId, title, authors, year, venue }) => ({
						index,
						doi,
						arxivId,
						title,
						authors,
						year,
						venue,
					}))
				: [];
			console.info({
				tag: 'RESOURCE_REFERENCES',
				event: 'reference_enrichment_completed',
				processing_id: processingId,
				source: 'openalex',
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
				return hit
					? {
							...entry,
							doi: entry.doi ?? hit.doi,
							arxivId: entry.arxivId ?? hit.arxivId,
							title: hit.title ?? entry.title,
							authors: hit.authors ?? entry.authors,
							year: hit.year ?? entry.year,
							venue: hit.venue ?? entry.venue,
						}
					: entry;
			});
		}
	}
	const { abstract, authors, publicationDate, title, ...kindMetadata } = work?.metadata ?? {
		title: fallback?.title,
		authors: fallback?.authors,
		abstract: undefined,
		publicationDate: fallback?.publicationDate ?? undefined,
		...(fallback?.venue ? { venue: fallback.venue } : {}),
		...(fallback?.year ? { year: fallback.year } : {}),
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

/** Printed DOI and arXiv proxy DOI extracted from a PDF or page's front matter. */
function printedDois(printed: NonNullable<ReadDocument['printed']>) {
	return [printed.doi, printed.arxivId && arxivDoi(printed.arxivId)].filter((doi): doi is string => !!doi);
}

/** The work a document prints the identifier of, when that identifier's record carries the title it also prints. */
export function printedWorkMatch(printed: NonNullable<ReadDocument['printed']>, candidates: readonly WorkCandidate[]) {
	if (!printed.title) return null;
	const dois = printedDois(printed);
	const title = normalizeBibliographicText(printed.title);
	return (
		candidates.find(
			(candidate) =>
				normalizeBibliographicText(candidate.title) === title &&
				(dois.includes(candidate.doi) ||
					candidate.work?.identifiers.some(
						({ scheme, value }) => (scheme === 'doi' && dois.includes(value)) || (scheme === 'arxiv' && printed.arxivId === value),
					)),
		) ?? null
	);
}

/**
 * Two-phase candidate lookup: look up any printed DOI/arXiv ID via OpenAlex (falling back to doi.org for brand-new or
 * non-indexed DOIs), and only fall back to an OpenAlex title search when no printed DOI directly matches the title.
 */
export async function stageWorkCandidates(
	env: CoreEnv,
	step: WorkflowStep,
	printed: NonNullable<ReadDocument['printed']>,
	processingId: string,
) {
	const dois = printedDois(printed);
	if (!dois.length && !printed.title) return [];
	return stepJson(step, 'find-work-candidates-v3', PAPER_METADATA_STEP, async () => {
		const candidates = new Map<string, WorkCandidate>();
		if (dois.length) {
			const lookedUp = await Promise.allSettled(
				dois.map(async (doi) => {
					const work = await resolveOpenAlexPaper({
						apiKey: env.OPENALEX_API_KEY,
						identifiers: paperIdentifiersFromIdentity({ doi }),
					}).catch((error: unknown) => {
						console.warn({
							tag: 'PAPER_PROVIDER',
							event: 'work_candidates_failed',
							processing_id: processingId,
							error: errorMessage(error),
						});
						return null;
					});
					const hit = work ? openAlexWorkCandidate(work) : null;
					return hit ?? lookupDoiWork(doi);
				}),
			);
			for (const result of lookedUp) {
				if (result.status === 'rejected') {
					console.warn({
						tag: 'PAPER_PROVIDER',
						event: 'work_candidates_failed',
						processing_id: processingId,
						error: errorMessage(result.reason),
					});
					continue;
				}
				if (result.value && !candidates.has(result.value.doi)) candidates.set(result.value.doi, result.value);
			}
			const direct = printedWorkMatch(printed, [...candidates.values()]);
			if (direct) return [direct];
		}
		if (printed.title) {
			const searched = await searchOpenAlexWorks(env.OPENALEX_API_KEY, printed.title).catch((error: unknown) => {
				console.warn({
					tag: 'PAPER_PROVIDER',
					event: 'work_candidates_failed',
					processing_id: processingId,
					error: errorMessage(error),
				});
				return [];
			});
			for (const candidate of searched) if (!candidates.has(candidate.doi)) candidates.set(candidate.doi, candidate);
		}
		return [...candidates.values()].slice(0, MAX_WORK_CANDIDATES);
	});
}
