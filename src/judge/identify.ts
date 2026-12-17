import type { WorkflowStep } from 'cloudflare:workers';
import { NonRetryableError } from 'cloudflare:workflows';
import type { WorkCandidate } from '../acquire/paper/crossref';
import type { ReadDocument } from '../acquire/types';
import { stringifyMarkdown } from '../contracts/markdown';
import { PDF_MIME } from '../contracts/storage-keys';
import { askJev, JEV_TEXT_CHARS, JUDGE_STEP, mostLikely } from '../lib/jev';
import { errorMessage } from '../lib/response';
import { stepJson } from '../lib/workflow-step';

/** An error or bot-check page fails its acquisition only when Jev is this sure; a wrong guess would fail a real page. */
const ERROR_PAGE_CONFIDENCE = 0.8;
/** Jev picks a candidate work from this probability; on 41 PDFs every pick it made was right. */
const WORK_CONFIDENCE = 0.8;

/**
 * What a page or PDF reads as, as Jev is asked (the wording the thresholds were measured with); each maps to a kind or
 * fails. A `page` is shown without its text, so what tells it from an article is whether it is there to be read through,
 * not which site it is on.
 */
const DOCUMENT_KINDS = {
	article:
		'A piece of writing to read from start to finish, on any kind of site: a news story, blog post, essay, opinion piece, letter or long-form explainer',
	thread: 'A discussion thread: a forum post, comments or replies',
	paper: 'A scholarly research paper: a journal or conference article, preprint or working paper',
	book: 'A book, a report (such as a survey, technical or policy report or white paper), or a slide deck',
	page: 'A web page to look at, use or look things up in rather than read through: a landing or home page, product or project page, app or interactive tool, code repository, documentation, encyclopedia entry, AI model card, directory, listing or list of links',
	error: 'An error page: not found, server error or an empty page',
	blocked: 'A blocked page: a login wall, paywall, captcha or bot check instead of the content',
} as const;

/** The answers that are there to be read. Jev splits a long post between them, so it is their sum that is held against `page`. */
const READ_THROUGH = ['article', 'thread', 'paper', 'book'] as const satisfies readonly (keyof typeof DOCUMENT_KINDS)[];

/** Whether the address alone says this is a `page`: GitHub is a repository and what surrounds it, however long its README. */
export const isPageSite = (url: string | null | undefined) => /^(?:www\.)?github\.com$/.test((url && URL.parse(url)?.hostname) || '');

export const KIND_QUESTION = {
	type: 'choice',
	instructions: 'What kind of document is this?',
	criteria: DOCUMENT_KINDS,
} as const;

type Identification = { kind: 'blog' | 'document' | 'page'; work: WorkCandidate | null };

/** Interprets a Jev `kind` probability map into a Resource kind, throwing on confident error or blocked web pages. */
export function parseKindAnswer(
	probabilities: Record<string, number>,
	url: string | null | undefined,
	fileType?: string | null,
): Identification['kind'] {
	const [answer, confidence = 0] = mostLikely(probabilities) ?? [];
	// An upload is its owner's file whatever it reads as.
	if ((answer === 'error' || answer === 'blocked') && confidence >= ERROR_PAGE_CONFIDENCE && url) {
		throw new NonRetryableError(
			`${answer === 'error' ? 'gone' : 'blocked'}: the page reads as ${answer === 'error' ? 'an error' : 'a blocked'} page (${confidence.toFixed(2)})`,
		);
	}
	if (fileType === PDF_MIME) return 'document';
	const readThrough = READ_THROUGH.reduce((sum, kind) => sum + (probabilities[kind] ?? 0), 0);
	return isPageSite(url) || (probabilities.page ?? 0) > readThrough ? 'page' : 'blog';
}

/**
 * One Jev call answers what a document is and, when the document names works it may be, which one. A kind is what the
 * document is without a work: a PDF is a document; a web page an article, a thread among them, unless it reads as another kind of page.
 * Jev failing reads as no answer. A `printedWork` is already settled, so Jev is not asked to pick and still reads error and
 * blocked pages.
 */
export async function stageIdentify(
	env: CoreEnv,
	step: WorkflowStep,
	document: ReadDocument,
	candidates: readonly WorkCandidate[],
	printedWork: WorkCandidate | null,
	processingId: string,
): Promise<Identification> {
	const answers = await stepJson(step, 'identify-document-v1', JUDGE_STEP, async () => {
		const questions = {
			kind: KIND_QUESTION,
			...(candidates.length
				? {
						work: {
							type: 'choice' as const,
							instructions: 'Which of these published works is this document itself (not a work it cites)?',
							criteria: {
								...Object.fromEntries(
									candidates.map(({ title, authors, year, venue }, index) => [
										`w${index}`,
										[title, authors.slice(0, 3).join(', '), year, venue].filter(Boolean).join(' · '),
									]),
								),
								none: 'None of these; this document is not any of these works',
							},
						},
					}
				: {}),
		};
		const source = document.url ? `URL: ${document.url}` : 'Uploaded file';
		const state = `Title: ${document.title ?? ''}\n${source}\n\n${stringifyMarkdown(document.tree).slice(0, JEV_TEXT_CHARS)}`;
		const { answers } = await askJev(env, { feature: 'resource-identification', processing_id: processingId }, state, questions);
		return { kind: answers.kind?.probabilities ?? {}, work: answers.work?.probabilities ?? {} };
	}).catch((error: unknown) => {
		console.error({ tag: 'IDENTIFY', event: 'identify_failed', processing_id: processingId, error: errorMessage(error) });
		return null;
	});
	if (!answers) return { kind: document.fileType === PDF_MIME ? 'document' : 'blog', work: printedWork };
	const [picked, workConfidence = 0] = mostLikely(answers.work) ?? [];
	const work =
		printedWork ??
		(picked && picked !== 'none' && workConfidence >= WORK_CONFIDENCE ? (candidates[Number(picked.slice(1))] ?? null) : null);
	console.info({
		tag: 'IDENTIFY',
		event: 'document_identified',
		processing_id: processingId,
		url: document.url,
		kind: answers.kind,
		work: answers.work,
		candidates: candidates.map(({ doi }) => doi),
		picked: work?.doi ?? null,
		printed: printedWork !== null,
	});
	return { kind: parseKindAnswer(answers.kind, document.url, document.fileType), work };
}
