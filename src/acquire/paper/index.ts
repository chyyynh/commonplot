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
import { stagePdfDocument, storedPdfSource, storePublicPdfResponse } from '../pdf';
import type { AcquiredResource, PaperContentSource, ReadDocument, RunResource, StoredPdf } from '../types';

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

const OpenAlexWorkSchema = z.object({
	id: z.string(),
	doi: z.string().nullish(),
	type: z.string().nullish(),
	title: z.string().nullish(),
	publication_year: z.int().nullish(),
	publication_date: z.string().nullish(),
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
const OpenAlexWorksResponseSchema = z.object({ results: z.array(OpenAlexWorkSchema) });
const OpenAlexReferencedWorkSchema = OpenAlexWorkSchema.pick({
	doi: true,
	title: true,
	publication_year: true,
	authorships: true,
	primary_location: true,
	locations: true,
});
const REFERENCED_WORK_FIELDS = Object.keys(OpenAlexReferencedWorkSchema.shape).join(',');
const OpenAlexReferencedWorksResponseSchema = z.object({ results: z.array(OpenAlexReferencedWorkSchema) });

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

/** Zero-lag, multi-registrar DOI metadata fallback when OpenAlex has not yet indexed a work. */
async function lookupDoiWork(doi: string): Promise<WorkCandidate | null> {
	const work = await fetchJson(canonicalPaperUrl({ doi }), DoiWorkSchema, {
		label: 'doi.org request',
		timeoutMs: DOI_TIMEOUT_MS,
		permanent: [400, 401, 403, 404, 406, 410],
		missing: [404],
		headers: { Accept: 'application/vnd.citationstyles.csl+json', 'User-Agent': crawlerUserAgent() },
	});
	const resolvedDoi = work && normalizeDoi(work.DOI);
	const title = work && firstString(work.title);
	if (!resolvedDoi || !title) return null;
	const [y, m, d] = (work.published ?? work.issued)?.['date-parts'][0] ?? [];
	const year = typeof y === 'number' && Number.isInteger(y) && y >= 1800 && y <= 2199 ? y : null;
	const publicationDate =
		year && typeof m === 'number' && m >= 1 && m <= 12 && typeof d === 'number' && d >= 1 && d <= 31
			? `${String(year).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
			: null;
	const authors = (work.author ?? [])
		.map((a) => (a.literal || a.name || [a.given, a.family].filter(Boolean).join(' ')).trim())
		.filter(Boolean);
	return { doi: resolvedDoi, title, authors, year, publicationDate, venue: firstString(work['container-title']) };
}

function openAlexJson<Schema extends z.ZodType>(apiKey: string, path: string, schema: Schema, label: string) {
	return fetchJson(`${OPENALEX_BASE}${path}`, schema, {
		label,
		timeoutMs: REQUEST_TIMEOUT_MS,
		permanent: [400, 401, 403, 410, 422],
		missing: [404],
		headers: { Accept: 'application/json', Authorization: `Bearer ${apiKey}` },
	});
}

function extractArxivId(
	doi: string | null | undefined,
	locations: readonly { landing_page_url?: string | null; pdf_url?: string | null }[] | null | undefined,
): string | null {
	let arxivId = normalizeArxivId(doi);
	for (const loc of locations ?? []) {
		if (arxivId) break;
		arxivId = normalizeArxivId(loc.landing_page_url) ?? normalizeArxivId(loc.pdf_url);
	}
	return arxivId;
}

function normalizeOpenAlexWork(work: OpenAlexWork, inputIdentifiers: readonly PaperIdentifier[]) {
	const inputIdentity = paperIdentityFromIdentifiers(inputIdentifiers);
	const arxivId = inputIdentity?.arxivId ?? extractArxivId(work.doi, work.locations);
	const providerDoi = normalizeDoi(work.doi);
	const arxivProxyDoi = arxivId ? arxivDoi(arxivId) : null;
	const doi = providerDoi === arxivProxyDoi ? inputIdentity?.doi : (providerDoi ?? inputIdentity?.doi);
	const identifiers = mergePaperIdentifiers([
		...paperIdentifiersFromIdentity({
			doi: doi && doi !== arxivProxyDoi ? doi : undefined,
			arxivId: arxivId ?? undefined,
			openAlexId: normalizeOpenAlexId(work.id) ?? undefined,
		}),
		...inputIdentifiers.filter((id) => id.scheme !== 'doi' || id.value !== arxivProxyDoi).map((id) => ({ ...id, preferred: false })),
	]);
	const openAlexId = paperIdentityFromIdentifiers(identifiers)?.openAlexId;
	const pdfUrl =
		[work.best_oa_location, work.primary_location, ...(work.locations ?? [])]
			.map((loc) => (loc?.is_oa === true && loc.license?.trim() ? URL.parse(loc.pdf_url ?? '') : null))
			.find((url) => url?.protocol === 'https:' && !url.username && !url.password)
			?.toString() ?? null;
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
	const work = await openAlexJson(apiKey, `/works/${workId}?select=${WORK_FIELDS}`, OpenAlexWorkSchema, 'OpenAlex request');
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
	return !tokens.length || tokens.filter((token) => start.has(token)).length * 2 >= tokens.length;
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
		/** The PDF the stored paper reads: the same bytes are read from it. */
		kept: StoredPdf | undefined;
		resource: RunResource;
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
				return storePublicPdfResponse(env, response, input.sourceUrl ?? input.requestUrl, input.resource, input.kept);
			},
		);
		return await stagePdfDocument(env, step, source);
	} catch (error) {
		console.error({ tag: 'PAPER_CONTENT', event: input.errorEvent, processing_id: input.processingId, error: errorMessage(error) });
		return null;
	}
}

type ReferenceCandidate = Readonly<{
	doi: string | null;
	arxivId: string | null;
	normalizedTitle: string;
	title: string;
	year: number | null;
	authors: string | null;
	venue: string | null;
}>;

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
				openAlexJson(
					key,
					`/works?filter=${encodeURIComponent(`openalex:${chunk.join('|')}`)}&per_page=${chunk.length}&select=${REFERENCED_WORK_FIELDS}`,
					OpenAlexReferencedWorksResponseSchema,
					'OpenAlex referenced works',
				),
			),
		),
	);
	return pages.flatMap((page) =>
		(page?.results ?? []).flatMap((work) => {
			const title = work.title?.trim() ?? '';
			const normalizedTitle = title ? normalizeBibliographicText(title) : '';
			if (!normalizedTitle) return [];
			const arxivId = extractArxivId(work.doi, work.locations);
			const providerDoi = normalizeDoi(work.doi);
			const doi = providerDoi && providerDoi !== (arxivId ? arxivDoi(arxivId) : null) ? providerDoi : null;
			if (!doi && !arxivId) return [];
			const names = (work.authorships ?? []).map(({ author }) => author.display_name?.trim()).filter((n): n is string => !!n);
			const authors = !names.length ? null : names.length <= 4 ? names.join(', ') : `${names.slice(0, 3).join(', ')} et al.`;
			const venue = work.primary_location?.source?.display_name?.trim() || (arxivId && !doi ? 'arXiv' : null);
			return [{ doi, arxivId, normalizedTitle, title, year: work.publication_year ?? null, authors, venue }];
		}),
	);
}

/**
 * Pairs each printed citation with its OpenAlex referenced work. A printed DOI or arXiv id says which work it is, so
 * nothing else is asked of that citation. Without one its text must hold the work's title and name its first author (its
 * year, for a work without authors): a title alone is also found inside a longer one, such as a sequel's. A citation
 * left unpaired shows as it is printed.
 */
function matchReferenceCandidates(
	printed: readonly { index: number; text: string; doi: string | null; arxivId: string | null }[],
	candidates: readonly ReferenceCandidate[],
) {
	const tokensOf = (value: string) => [...new Set(value.split(' ').filter((token) => token.length >= 3))];
	const hits = new Map<number, ReferenceCandidate>();
	for (const { index, doi, arxivId } of printed) {
		const hit = candidates.find((candidate) => (doi && candidate.doi === doi) || (arxivId && candidate.arxivId === arxivId));
		if (hit) hits.set(index, hit);
	}
	const unused = new Set(candidates.filter((candidate) => ![...hits.values()].includes(candidate)));
	for (const citation of printed) {
		if (citation.doi || citation.arxivId) continue;
		const text = normalizeBibliographicText(citation.text);
		const words = new Set(text.split(' '));
		const matches = [...unused].filter((candidate) => {
			const firstAuthor = normalizeBibliographicText(candidate.authors?.split(', ')[0] ?? '').split(' ');
			const named = candidate.authors
				? firstAuthor.some((name) => name.length >= 2 && words.has(name))
				: candidate.year !== null && words.has(String(candidate.year));
			if (!named) return false;
			const tokens = tokensOf(candidate.normalizedTitle);
			if (candidate.normalizedTitle.length >= 12 && tokens.length >= 3 && text.includes(candidate.normalizedTitle)) return true;
			if (tokens.length < 4) return false;
			const coverage = tokens.filter((token) => words.has(token)).length / tokens.length;
			return coverage >= 0.9 || (coverage >= 0.8 && candidate.year !== null && words.has(String(candidate.year)));
		});
		// Of titles one inside another, the longest is the one printed.
		const longest = matches.sort((a, b) => b.normalizedTitle.length - a.normalizedTitle.length)[0];
		if (!longest || !matches.every(({ normalizedTitle }) => longest.normalizedTitle.includes(normalizedTitle))) continue;
		hits.set(citation.index, longest);
		unused.delete(longest);
	}
	return [...hits].map(([index, { doi, arxivId, title, authors, year, venue }]) => ({ index, doi, arxivId, title, authors, year, venue }));
}

/** OpenAlex describes every paper it has indexed; brand-new or non-indexed DOIs fall back to doi.org CSL JSON. */
async function stagePaperMetadata(
	env: CoreEnv,
	step: WorkflowStep,
	input: { identifiers: PaperIdentifier[]; allowDoiFallback: boolean; processingId: string },
): Promise<{ work: NormalizedOpenAlexWork | null; fallback: WorkCandidate | null }> {
	const startedAt = Date.now();
	const empty = { work: null, fallback: null };
	const resolved = await stepJson(step, 'resolve-paper-metadata-v1', PAPER_METADATA_STEP, async () => {
		const work = await resolveOpenAlexPaper({ apiKey: env.OPENALEX_API_KEY, identifiers: input.identifiers });
		if (work || !input.allowDoiFallback) return { work, fallback: null };
		const identity = paperIdentityFromIdentifiers(input.identifiers);
		const doi = identity?.doi ?? (identity?.arxivId ? arxivDoi(identity.arxivId) : null);
		return { work: null, fallback: doi ? await lookupDoiWork(doi).catch(() => null) : null };
	}).catch((error: unknown) => {
		console.error({
			tag: 'PAPER_PROVIDER',
			event: 'paper_metadata_failed',
			provider: 'openalex',
			processing_id: input.processingId,
			error: errorMessage(error),
		});
		return empty;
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
	Partial<
		Pick<
			AcquiredResource,
			'references' | 'fileType' | 'pdfObjectId' | 'pdfStaged' | 'previewImageUrl' | 'previewImageWidth' | 'previewImageHeight'
		>
	>;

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

/** Loads OpenAlex referenced works in a checkpointed step (run in parallel with PDF download/OCR/rendering). */
async function stageReferenceCandidates(
	env: CoreEnv,
	step: WorkflowStep,
	openAlexIds: readonly string[],
	processingId: string,
): Promise<ReferenceCandidate[]> {
	if (!openAlexIds.length) return [];
	return stepJson(step, 'fetch-paper-references-v1', PAPER_METADATA_STEP, () =>
		fetchOpenAlexReferencedWorks(env.OPENALEX_API_KEY, openAlexIds),
	).catch((error: unknown) => {
		console.warn({
			tag: 'RESOURCE_REFERENCES',
			event: 'reference_enrichment_failed',
			processing_id: processingId,
			error: errorMessage(error),
		});
		return [];
	});
}

/**
 * A paper is its PDF's full text; null when no PDF holds one that passes its check, and what was asked for is read as
 * something else. Without an OpenAlex record, the work its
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
		/** The PDF the stored paper reads as, when this reacquires one. */
		storedPdf?: StoredPdf;
		candidate?: WorkCandidate;
		/** The Resource the run reads for, which keeps the PDFs it fetches. */
		resource: RunResource;
		processingId: string;
	},
): Promise<(AcquiredResource & { kind: 'document'; resourcePlatform: null }) | null> {
	const { candidate, processingId, resource } = input;
	const identifiers = mergePaperIdentifiers(
		input.identifiers.filter((identifier): identifier is PaperIdentifier => isPaperIdentifierScheme(identifier.scheme)),
	);
	const fetchArxiv = (arxivId: string) =>
		stageFetchedPaperPdf(env, step, {
			stepName: 'download-paper-arxiv-pdf-v3',
			label: 'arXiv PDF request',
			requestUrl: `https://arxiv.org/pdf/${arxivId}`,
			permanent: [400, 403, 404, 410],
			headers: { 'User-Agent': crawlerUserAgent() },
			errorEvent: 'arxiv_pdf_failed',
			kept: input.storedPdf,
			resource,
			processingId,
		});
	const metadataP = candidate?.work
		? Promise.resolve({ work: candidate.work, fallback: null })
		: stagePaperMetadata(env, step, { identifiers, allowDoiFallback: !candidate, processingId });
	// A paper read from its reader's upload reads only that, as one read from a PDF in hand does.
	const ownCopy = input.storedPdf?.upload ? input.storedPdf : undefined;
	const inputArxivId = !input.pdf && !ownCopy ? paperIdentityFromIdentifiers(identifiers)?.arxivId : undefined;
	const earlyArxivP = inputArxivId ? fetchArxiv(inputArxivId) : null;
	const referencesP = metadataP.then(({ work }) =>
		work?.referencedWorks.length && (!input.pdf || input.pdf.references?.length)
			? stageReferenceCandidates(env, step, work.referencedWorks, processingId)
			: [],
	);

	const { work, fallback: doiFallback } = await metadataP;
	const fallback = candidate ?? doiFallback;
	const resourceIdentifiers = work ? mergePaperIdentifiers([...work.identifiers, ...identifiers]) : identifiers;
	const identity = paperIdentityFromIdentifiers(resourceIdentifiers);
	if (!identity) throw new TypeError('A paper requires a DOI, arXiv, or OpenAlex identifier');
	const url = canonicalPaperUrl(work?.preprint && identity.arxivId ? { arxivId: identity.arxivId } : identity);
	const expectedTitle = work?.metadata.title ?? fallback?.title;
	const checked = async (text: FullText | null, source: PaperContentSource) =>
		text && (await stageFullTextCheck(env, step, { text, title: expectedTitle ?? text.title ?? '', source, processingId }))
			? { text, source }
			: null;
	// A paper is read from a PDF. One in hand or uploaded is the only source: an upload is that paper or stays a file.
	// Otherwise, best first, arXiv's PDF, which its identifier makes that paper's own, the PDF the stored paper keeps (what
	// its PDF view shows, and a publisher may no longer serve it), then a licensed PDF.
	const readFullText = async () => {
		// An uploaded or fetched PDF in hand was already confirmed as this work by `printedWorkMatch` or `stageIdentify`;
		// skip a redundant Jev full-text check and only ensure it is not a stub.
		if (input.pdf) {
			return stringifyMarkdown(input.pdf.tree).length >= MIN_FULL_TEXT_CHARS ? { text: input.pdf, source: 'pdf' as const } : null;
		}
		const readStored = async (stored: StoredPdf) =>
			checked(
				await stagePdfDocument(env, step, storedPdfSource(stored, resource, null)).catch((error: unknown) => {
					console.error({ tag: 'PAPER_CONTENT', event: 'stored_pdf_failed', processing_id: processingId, error: errorMessage(error) });
					return null;
				}),
				'pdf',
			);
		if (ownCopy) return readStored(ownCopy);
		const arxiv = earlyArxivP ? await earlyArxivP : identity.arxivId ? await fetchArxiv(identity.arxivId) : null;
		// A withdrawn paper's arXiv PDF is a one-page stub; keep only full-length papers.
		if (arxiv && stringifyMarkdown(arxiv.tree).length >= MIN_FULL_TEXT_CHARS) return { text: arxiv, source: 'arxiv_pdf' as const };
		const stored = input.storedPdf && (await readStored(input.storedPdf));
		if (stored) return stored;
		const contentPdfUrl = work?.contentPdfUrl;
		const pdf = contentPdfUrl
			? await stageFetchedPaperPdf(env, step, {
					stepName: 'download-paper-openalex-pdf-v3',
					label: 'OpenAlex PDF request',
					requestUrl: `${contentPdfUrl}?api_key=${encodeURIComponent(env.OPENALEX_API_KEY.trim())}`,
					sourceUrl: contentPdfUrl,
					permanent: [400, 401, 403, 404, 410, 422],
					errorEvent: 'pdf_acquisition_failed',
					kept: input.storedPdf,
					resource,
					processingId,
				})
			: null;
		return checked(pdf, 'openalex_pdf');
	};
	const [fullText, referenceCandidates] = await Promise.all([readFullText(), referencesP]);
	if (!fullText) return null;
	const { text, source: contentSource } = fullText;
	let references = text.references ?? [];
	if (references.length && referenceCandidates.length) {
		const unresolved = references.map((entry, index) => ({ index, text: entry.text, doi: entry.doi, arxivId: entry.arxivId }));
		const enriched = matchReferenceCandidates(unresolved, referenceCandidates);
		console.info({
			tag: 'RESOURCE_REFERENCES',
			event: 'reference_enrichment_completed',
			processing_id: processingId,
			source: 'openalex',
			candidate_count: referenceCandidates.length,
			unresolved_reference_count: unresolved.length,
			matched_count: enriched.length,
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
		kind: 'document',
		resourcePlatform: null,
		resourceIdentifiers,
		url,
		source: (host === 'doi.org' && kindMetadata.venue) || host,
		contentSource,
		fileType: text.fileType ?? null,
		...(text.pdfObjectId ? { pdfObjectId: text.pdfObjectId } : {}),
		...(text.pdfStaged ? { pdfStaged: text.pdfStaged } : {}),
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
		const warn = (error: unknown) => {
			console.warn({ tag: 'PAPER_PROVIDER', event: 'work_candidates_failed', processing_id: processingId, error: errorMessage(error) });
			return null;
		};
		const candidates = new Map<string, WorkCandidate>();
		if (dois.length) {
			const lookedUp = await Promise.all(
				dois.map(async (doi) => {
					const work = await resolveOpenAlexPaper({
						apiKey: env.OPENALEX_API_KEY,
						identifiers: paperIdentifiersFromIdentity({ doi }),
					}).catch(warn);
					return (work && openAlexWorkCandidate(work)) || lookupDoiWork(doi).catch(warn);
				}),
			);
			for (const candidate of lookedUp) if (candidate && !candidates.has(candidate.doi)) candidates.set(candidate.doi, candidate);
			const direct = printedWorkMatch(printed, [...candidates.values()]);
			if (direct) return [direct];
		}
		const apiKey = env.OPENALEX_API_KEY?.trim();
		const query = printed.title ? normalizeBibliographicText(printed.title) : '';
		if (apiKey && query) {
			const response = await openAlexJson(
				apiKey,
				`/works?filter=${encodeURIComponent(`title.search:${query}`)}&per_page=${MAX_WORK_CANDIDATES}&select=${WORK_FIELDS}`,
				OpenAlexWorksResponseSchema,
				'OpenAlex title search',
			).catch(warn);
			for (const work of response?.results ?? []) {
				const candidate = openAlexWorkCandidate(normalizeOpenAlexWork(work, []));
				if (candidate && !candidates.has(candidate.doi)) candidates.set(candidate.doi, candidate);
			}
		}
		return [...candidates.values()].slice(0, MAX_WORK_CANDIDATES);
	});
}
