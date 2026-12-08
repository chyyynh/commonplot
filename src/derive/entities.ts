import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import pLimit from 'p-limit';
import { z } from 'zod';
import { cleanText } from '../contracts/markdown';
import { type EntityIdentitySource, type EntityType } from '../contracts/resource-kinds';
import { askJev, JEV_MAX_QUESTIONS, type JevChoiceQuestion, type JevNoulQuestion, type JevQuestion } from '../lib/jev';
import { withCoreDb } from '../store/db';
import type { DerivationSource } from '../store/derivations';
import {
	type EntityCandidate,
	listEntityCandidates,
	listHandleEntities,
	claimUnmatchedEntities,
	mergeEntities,
	normalizeEntityName,
	removeOrphanEntities,
	type ResourceEntity,
	setEntityType,
	deferEntityMatch,
	finishEntityMatch,
	type UnmatchedEntity,
} from '../store/entities';

const FASTINO_URL = 'https://api.fastino.ai/v1/chat/completions';
const NER_MODEL = 'fastino/gliner2.5-multi-v1';
/** Keep 0.5 so stored entities with modest NER confidence (e.g. abbreviations or CJK) still link; new entities require `NAMED_CONFIDENCE`. */
const NER_THRESHOLD = 0.5;
/** Main subjects appear in the title and opening prose; reading further only adds passing mentions. */
const ENTITY_TEXT_MAX_LENGTH = 6_000;
/** GLiNER 2.5 reads 4,096 tokens at most; sentences are packed up to this many characters (at most 2 chunks). */
const NER_CHUNK_LENGTH = 3_000;
const LEAD_LENGTH = 400;
const MAX_CANDIDATES = 10;
/** Leading and most repeated spans looked up against stored entities before picking the subjects to ask Jev about. */
const MAX_CANDIDATE_SPANS = 32;
/** Names asked whether they are a main subject: at most 3 questions each (`s`, `q`, `n`), well within `JEV_MAX_QUESTIONS` (64). */
const MAX_SUBJECT_QUESTIONS = Math.min(16, Math.floor(JEV_MAX_QUESTIONS / 3));
/**
 * Jev is this sure a name is one of the text's main subjects before it is one. Asked that way both parties of a deal
 * score near 1, where "mainly about" split them under any threshold; people quoted in it reach 0.8, so the bar is 0.9.
 */
const SUBJECT_CONFIDENCE = 0.9;
/** GLiNER is this sure a name is of its type before Jev is asked about a name no stored entity has. */
const NAMED_CONFIDENCE = 0.8;
/** A name the text is mainly about becomes a new entity only when Jev is this sure it is a proper name; later texts link to it. */
const NEW_ENTITY_CONFIDENCE = 0.8;
/** Jev picks a stored candidate only with at least this probability. */
const CANDIDATE_CONFIDENCE = 0.5;
/**
 * A candidate named exactly as the text writes it needs only this much: entities named alike (a company, its product,
 * its account) share Jev's answer among them, and "Anthropic" at 0.42 beside two of those is still Anthropic.
 */
const SAME_NAME_CONFIDENCE = 0.3;

/**
 * What GLiNER sorts a name into. A place is asked for so that a city is not called an organization; no entity is a
 * place, so such a name is kept only when it is a stored organization (Stanford, the White House).
 */
type NamedType = EntityType | 'place';

const NAMED_TYPES: readonly { name: NamedType; description: string }[] = [
	{ name: 'person', description: 'a named individual person' },
	{ name: 'organization', description: 'a named company, institution, government body or group' },
	{ name: 'product', description: 'a named software, app, AI model, device or service' },
	{ name: 'work', description: 'a named article, paper, book, film, show or report' },
	{ name: 'event', description: 'a named conference, launch event or incident' },
	{ name: 'place', description: 'a named country, city or location' },
];

/** Stored types a name found as each type may be; GLiNER often calls a product its company and back. */
const LINKABLE_TYPES: Record<NamedType, readonly EntityType[]> = {
	person: ['person'],
	organization: ['organization', 'product'],
	product: ['product', 'organization', 'work'],
	work: ['work', 'product'],
	event: ['event'],
	place: ['organization'],
};

/** One name as the text writes it, keyed by its lowercase form. */
type Span = {
	text: string;
	type: NamedType;
	confidence: number;
	count: number;
	lead: boolean;
	candidates: EntityCandidate[];
	/** Written as an @handle somewhere in the text. */
	handle: boolean;
	entity?: { name: string; type: EntityType; id?: string; rejected?: string[] };
	/** How sure Jev is that the text is mainly about this name. */
	subject: number;
};

const cleanName = (text: string) => cleanText(text.replace(/’/gu, "'").replace(/'s$/u, '').replace(/^@/u, ''));
const spanKey = (text: string) => cleanName(text).toLowerCase();
/** A Korean particle after a name: 삼성전자는, 애플의. */
const KOREAN_PARTICLE = /(?<=\p{Script=Hangul})(?:은|는|이|가|을|를|의|과|와|에|도|으로|로|에서)$/u;

/** Keys a name may be stored under: as written, without a version or a Korean particle, singular or plural. */
function lookupKeys(name: string) {
	const names = [name, name.replace(/\s+v?\d+(?:\.\d+)*$/iu, ''), name.replace(KOREAN_PARTICLE, '')];
	const keys = names.map(normalizeEntityName).filter(Boolean);
	return [...new Set(keys.flatMap((key) => [key, key.endsWith('s') ? key.slice(0, -1) : `${key}s`]))];
}

/** A person named by one word, with or without a title: Kim, Mike, Mr. Jeon. */
const isOneWordName = (name: string) => !/\s/u.test(name.replace(/^(?:mr|mrs|ms|dr|prof)\.?\s+/iu, '').trim());

/**
 * Whether a stored candidate may be the name. A person written in full is never a stored one-word person: Mike
 * Mustapha is not "Mike", which would gather everyone called Mike, nor an account whose name is "mike".
 */
function mayBe(span: Span, candidate: EntityCandidate) {
	if (!LINKABLE_TYPES[span.type].includes(candidate.type)) return false;
	return !(span.type === 'person' && candidate.type === 'person' && !isOneWordName(span.text) && isOneWordName(candidate.name));
}

const sentences = new Intl.Segmenter(undefined, { granularity: 'sentence' });

function textChunks(text: string) {
	const chunks: { text: string; offset: number }[] = [];
	let current = '';
	let currentOffset = 0;
	for (const { segment, index } of sentences.segment(text)) {
		// Code or unpunctuated text forms one long sentence; cut it at the chunk length.
		for (let start = 0; start < segment.length; start += NER_CHUNK_LENGTH) {
			const piece = segment.slice(start, start + NER_CHUNK_LENGTH);
			if (current && current.length + piece.length > NER_CHUNK_LENGTH) {
				chunks.push({ text: current, offset: currentOffset });
				current = '';
			}
			if (!current) currentOffset = index + start;
			current += piece;
		}
	}
	if (current) chunks.push({ text: current, offset: currentOffset });
	return chunks.filter((chunk) => chunk.text.trim());
}

const NerResponseSchema = z.object({
	choices: z.array(z.object({ message: z.object({ content: z.string() }) })).min(1),
	usage: z.object({ total_tokens: z.number() }),
});
const NerEntitiesSchema = z.object({
	entities: z.partialRecord(
		z.enum(NAMED_TYPES.map(({ name }) => name)),
		z.array(z.object({ text: z.string(), confidence: z.number(), start: z.number().int().nonnegative().optional() })),
	),
});
type FoundNames = z.infer<typeof NerEntitiesSchema>['entities'];

/** Names GLiNER finds in one chunk, with their types and character offsets. */
async function findNames(chunk: { text: string; offset: number }, env: CoreEnv) {
	const response = await fetch(FASTINO_URL, {
		method: 'POST',
		headers: { authorization: `Bearer ${env.FASTINO_API_KEY}`, 'content-type': 'application/json' },
		body: JSON.stringify({
			model: NER_MODEL,
			store: false,
			threshold: NER_THRESHOLD,
			messages: [{ role: 'user', content: chunk.text }],
			schema: { entities: NAMED_TYPES },
		}),
		signal: AbortSignal.timeout(30_000),
	});
	if (!response.ok) throw new Error(`Fastino NER failed with ${response.status}: ${(await response.text()).slice(0, 200)}`);
	const body = NerResponseSchema.parse(await response.json());
	return {
		found: NerEntitiesSchema.parse(JSON.parse(body.choices[0].message.content)).entities,
		offset: chunk.offset,
		tokens: body.usage.total_tokens,
	};
}

const REGEX_META = /[.*+?^${}()|[\]\\]/g;
const LATIN_START = /^[\p{Script=Latin}\p{N}]/u;
const LATIN_END = /[\p{Script=Latin}\p{N}]$/u;

/** Fallback lead check when GLiNER omits `start`: word-bounded for Latin/alphanumeric names so "Go" never matches "going". */
function appearsInLead(lead: string, key: string) {
	const before = LATIN_START.test(key) ? '(?<![\\p{Script=Latin}\\p{N}])' : '';
	const after = LATIN_END.test(key) ? '(?![\\p{Script=Latin}\\p{N}])' : '';
	if (!before && !after) return lead.includes(key);
	return new RegExp(`${before}${key.replace(REGEX_META, '\\$&')}${after}`, 'u').test(lead);
}

/** Each distinct name across the chunks, with a surname alone folded into the one full name it shortens. */
function collectSpans(chunks: readonly { found: FoundNames; offset: number }[], lead: string) {
	const spans = new Map<string, Span>();
	for (const { found, offset } of chunks)
		for (const { name: type } of NAMED_TYPES)
			for (const { text: name, confidence, start } of found[type] ?? []) {
				const key = spanKey(name);
				if (!key) continue;
				const span = spans.get(key) ?? {
					text: cleanName(name),
					type,
					confidence: 0,
					count: 0,
					lead: false,
					candidates: [],
					handle: false,
					subject: 0,
				};
				span.count++;
				span.handle ||= name.trim().startsWith('@');
				span.lead ||= start !== undefined ? offset + start < LEAD_LENGTH : appearsInLead(lead, key);
				if (confidence > span.confidence) {
					span.confidence = confidence;
					span.type = type;
				}
				spans.set(key, span);
			}
	const people = [...spans.values()].filter(({ type, text }) => type === 'person' && text.includes(' '));
	for (const [key, span] of spans) {
		if (span.type !== 'person' || span.text.includes(' ')) continue;
		const full = people.filter(({ text }) => [text.split(' ')[0], text.split(' ').at(-1)].some((part) => part?.toLowerCase() === key));
		if (full.length === 1) {
			full[0].count += span.count;
			full[0].lead ||= span.lead;
			spans.delete(key);
		}
	}
	return spans;
}

/** Each candidate once, at its best score: most alike first, then most used. */
function rankCandidates(found: Iterable<EntityCandidate>) {
	const best = new Map<string, EntityCandidate>();
	for (const candidate of found) if (candidate.score > (best.get(candidate.id)?.score ?? 0)) best.set(candidate.id, candidate);
	return [...best.values()].sort((a, b) => b.score - a.score || b.uses - a.uses);
}

/**
 * Stored entities each leading/frequent name may be, most alike first. An @handle of a known X
 * account is that account's entity, with nothing left to disambiguate.
 */
async function attachCandidates(spans: Map<string, Span>, env: CoreEnv) {
	const shortlisted = [...spans.entries()]
		.sort(([, a], [, b]) => Number(b.lead) - Number(a.lead) || b.count - a.count || b.confidence - a.confidence)
		.slice(0, MAX_CANDIDATE_SPANS);
	const shortlistedMap = new Map(shortlisted);
	const handles = shortlisted.filter(([, span]) => span.handle).map(([key]) => key);
	const keys = [...new Set(shortlisted.flatMap(([key]) => lookupKeys(key)))];
	const names = [...new Set(shortlisted.map(([, { text }]) => text.toLowerCase()))];
	const [stored, accounts] = await withCoreDb(env, (db) =>
		Promise.all([listEntityCandidates(db, keys, names), listHandleEntities(db, handles)]),
	);
	for (const account of accounts) {
		const span = shortlistedMap.get(account.handle);
		if (span) span.entity = { name: account.name, type: account.type, id: account.id };
	}
	for (const [key, span] of shortlisted) {
		const queries = new Set([...lookupKeys(key), span.text.toLowerCase()]);
		let found = rankCandidates(stored.filter((candidate) => queries.has(candidate.query) && mayBe(span, candidate)));
		// Single-use variants are noise once a name has several candidates.
		if (found.some(({ uses }) => uses >= 2)) found = found.filter(({ uses }) => uses >= 2);
		span.candidates = found.slice(0, MAX_CANDIDATES);
	}
	return shortlisted.map(([, span]) => span);
}

/** A product that keeps releasing is one entity: its versions, tiers and sizes are not entities of their own. */
const PRODUCT_LINE_RULE =
	'A version, tier or size of a product is that product line (Claude Opus 4.5 is Claude, GPT-5.4 is GPT), but a different product with a similar name is not (Claude Code is not Claude, Apple TV+ is not Apple TV).';

/** One stored candidate as Jev reads it among the choices. */
const candidateCriterion = ({ name, type, example }: EntityCandidate) => `${name}, a ${type}${example ? `, as in "${example}"` : ''}`;

/**
 * Whether a name no stored entity has may become one: GLiNER is sure of it, even when the text names it once. A person
 * named by one word (Bob, Ella) is too little to tell people apart unless the text leads with the name or repeats it.
 */
const mayBeNew = (span: Span) =>
	span.confidence >= NAMED_CONFIDENCE &&
	span.type !== 'place' &&
	(span.type !== 'person' || !isOneWordName(span.text) || span.lead || span.count >= 2);

/** Which stored candidate a name is, if any. */
function candidateQuestion(span: Span): JevQuestion {
	const criteria: Record<string, string> = Object.fromEntries(
		span.candidates.map((candidate, index) => [`c${index}`, candidateCriterion(candidate)]),
	);
	criteria.none = `None of these, or "${span.text}" is not a specific named thing here`;
	return { type: 'choice', instructions: `Which of these does "${span.text}" in the text refer to? ${PRODUCT_LINE_RULE}`, criteria };
}

/**
 * Whether a name is a proper name of its own, which makes it a new entity when it is no stored one. It is asked apart
 * from the candidates: as one more of their options it took probability from the right one, and a version of a product
 * became an entity beside its line.
 */
function namedQuestion(span: Span): JevQuestion {
	const generic =
		span.type === 'product'
			? 'a generic term, feature or description, or a version, tier or size of another product'
			: 'a generic term, role, feature or description';
	return { type: 'noul', instructions: `Is "${span.text}" the proper name of one specific ${span.type}, rather than ${generic}?` };
}

/**
 * One Jev call asks which leading/frequent names are main subjects of the text, disambiguates their stored
 * candidates, and checks whether an unmatched subject is a proper name of its own. Passing mentions are dropped.
 */
async function settleSpans(ranked: readonly Span[], text: string, env: CoreEnv, processingId: string) {
	const questions: Record<string, JevQuestion> = {};
	const subjects = ranked.filter((span) => span.entity || span.candidates.length || mayBeNew(span)).slice(0, MAX_SUBJECT_QUESTIONS);
	const asked: { index: number; span: Span; fresh: boolean }[] = [];
	for (const [index, span] of subjects.entries()) {
		questions[`s${index}`] = {
			type: 'noul',
			instructions: `Is "${span.text}" one of the main subjects of this text, rather than something it only mentions in passing?`,
		};
		if (span.entity) continue;
		const fresh = mayBeNew(span);
		if (span.candidates.length) questions[`q${index}`] = candidateQuestion(span);
		if (fresh) questions[`n${index}`] = namedQuestion(span);
		asked.push({ index, span, fresh });
	}
	if (!Object.keys(questions).length) return { questions: 0, tokens: 0, model: undefined };

	const result = await askJev(env, { feature: 'resource-entities', processing_id: processingId }, text, questions);
	for (const [index, span] of subjects.entries()) {
		const answer = result.answers[`s${index}`];
		if (answer && 'noul' in answer) span.subject = answer.noul;
	}
	for (const { index, span, fresh } of asked) {
		if (span.subject < SUBJECT_CONFIDENCE) continue;
		const which = result.answers[`q${index}`];
		const named = fresh ? result.answers[`n${index}`] : undefined;
		// A name unsure between stored candidates is neither: only one that is none of them may be new.
		if (which && 'choice' in which && which.choice !== 'none') {
			const picked = span.candidates[Number(which.choice.slice(1))];
			const sure = which.probabilities[which.choice] ?? 0;
			const needed =
				picked && normalizeEntityName(picked.name) === normalizeEntityName(span.text) ? SAME_NAME_CONFIDENCE : CANDIDATE_CONFIDENCE;
			if (picked && sure >= needed) span.entity = { name: picked.name, type: picked.type, id: picked.id };
		} else if (span.type !== 'place' && named && 'noul' in named && named.noul >= NEW_ENTITY_CONFIDENCE)
			span.entity = { name: span.text, type: span.type, rejected: span.candidates.map(({ id }) => id) };
	}
	return { questions: Object.keys(questions).length, tokens: result.usage.input_tokens, model: result.model };
}

/** Settled subject spans that refer to the same entity are folded into one, most named first. */
function collectEntities(spans: Iterable<Span>): ResourceEntity[] {
	const entities = new Map<string, { name: string; type: EntityType; id?: string; rejected?: string[]; names: string[]; count: number }>();
	for (const span of spans) {
		if (!span.entity || span.subject < SUBJECT_CONFIDENCE) continue;
		// A new name is one entity per type: the same name as another type is another thing.
		const key = span.entity.id ?? `${span.entity.type}:${normalizeEntityName(span.entity.name)}`;
		const entity = entities.get(key) ?? { ...span.entity, names: [], count: 0 };
		entity.count += span.count;
		entity.names.push(span.text);
		entities.set(key, entity);
	}
	return [...entities.values()].sort((a, b) => b.count - a.count).map(({ count: _, ...entity }) => entity);
}

/**
 * Relates corpus originals through the main subjects they share. GLiNER finds the names, stored entities
 * written with the same or a similar name are the candidates, and one Jev call says which names the text is
 * mainly about, picks the stored candidate each is, and tells a new name from a generic term.
 */
export async function extractResourceEntities(
	resource: Pick<DerivationSource, 'title' | 'content'>,
	env: CoreEnv,
	processingId: string,
): Promise<ResourceEntity[]> {
	const startedAt = performance.now();
	const text = `${resource.title ?? ''}\n${resource.content}`.trim().slice(0, ENTITY_TEXT_MAX_LENGTH);
	if (!text) return [];
	const chunks = await Promise.all(textChunks(text).map((chunk) => findNames(chunk, env)));
	const spans = collectSpans(chunks, text.slice(0, LEAD_LENGTH).toLowerCase());
	const shortlisted = await attachCandidates(spans, env);
	const link = await settleSpans(shortlisted, text, env, processingId);
	const entities = collectEntities(shortlisted);
	console.info({
		tag: 'AI',
		event: 'entities_completed',
		processing_id: processingId,
		latency_ms: Math.round(performance.now() - startedAt),
		names: spans.size,
		questions: link.questions,
		ner_tokens: chunks.reduce((sum, { tokens }) => sum + tokens, 0),
		link_tokens: link.tokens,
		link_model: link.model,
		entities: entities.length,
	});
	return entities;
}

/** Entities matched in one sweep, and how many at once. */
const MATCH_BATCH = 40;
const MATCH_CONCURRENCY = 4;
/** How sure Jev must be before two entities merge, since a wrong merge moves Resources. */
const MERGE_CONFIDENCE = 0.8;

type UnmatchedAccount = UnmatchedEntity & { scheme: EntityIdentitySource; value: string };

const ACCOUNT_KINDS: Record<EntityIdentitySource, string> = {
	twitter: 'An X account',
	youtube: 'A YouTube channel',
	lesswrong: 'A LessWrong user',
};

function describeAccount({ scheme, name, handle, titles }: UnmatchedAccount) {
	const lines = [`${ACCOUNT_KINDS[scheme]} named "${name}"${handle ? ` (@${handle})` : ''}.`];
	if (titles.length) lines.push('Its latest posts:', ...titles.map((title) => `- ${title}`));
	return lines.join('\n');
}

function describeEntity({ name, type, names, titles }: UnmatchedEntity) {
	const others = names.filter((written) => written !== name.toLowerCase());
	const lines = [`"${name}", a ${type}${others.length ? `, also written ${others.map((written) => `"${written}"`).join(', ')}` : ''}.`];
	if (titles.length) lines.push('Resources mainly about it:', ...titles.map((title) => `- ${title}`));
	return lines.join('\n');
}

/** A candidate as Jev reads it, saying when it is an account's entity. */
function accountCriterion(candidate: EntityCandidate) {
	return candidate.account
		? `${candidateCriterion(candidate)} (${ACCOUNT_KINDS[candidate.account].toLowerCase()})`
		: candidateCriterion(candidate);
}

/** Stored entities with a name like the entity's. */
async function listMatchCandidates(db: NodePgDatabase, entity: UnmatchedEntity, names: readonly string[], types?: readonly EntityType[]) {
	const found = await listEntityCandidates(
		db,
		names.map(normalizeEntityName).filter(Boolean),
		names.map((name) => name.toLowerCase()),
	);
	// A candidate few Resources name, with nothing to read about it, can be told apart only by its name.
	return rankCandidates(found)
		.filter(({ id, type, uses, example }) => id !== entity.id && (uses >= 2 || example) && (!types || types.includes(type)))
		.slice(0, MAX_CANDIDATES);
}

/** What an account may be. An account's entity is made a person, before anything is known of it. */
const ACCOUNT_TYPES = {
	person: 'An individual person',
	organization: 'A company, institution, publication, team, community or other group',
	product: 'A product, app, AI model, show, podcast or project',
} as const satisfies Partial<Record<EntityType, string>>;
/** Whose accounts are not all people: a company posts on X, and a YouTube channel is often a show. */
const TYPED_ACCOUNTS: readonly EntityIdentitySource[] = ['twitter', 'youtube'];
/** Jev is this sure of what an account is before its entity stops being a person. */
const ACCOUNT_TYPE_CONFIDENCE = 0.6;

/**
 * One account's entity against the stored entities with a name like the account's: Jev picks the one the account is,
 * which the account's entity merges into, or answers none. An entity is matched once, so no pair is asked twice. The
 * same call asks what an X account or a YouTube channel is, which an entity that stays its own then is.
 */
async function matchAccount(env: CoreEnv, db: NodePgDatabase, account: UnmatchedAccount) {
	const candidates = await listMatchCandidates(db, account, [account.name, account.handle ?? ''].filter(Boolean));
	const typed = TYPED_ACCOUNTS.includes(account.scheme);
	if (!candidates.length && !typed) return 0;
	const questions: Partial<Record<'account' | 'kind', JevChoiceQuestion>> = {};
	if (candidates.length) {
		const criteria: Record<string, string> = Object.fromEntries(
			candidates.map((candidate, index) => [`c${index}`, accountCriterion(candidate)]),
		);
		criteria.none = 'None of these, or not sure';
		questions.account = {
			type: 'choice',
			instructions:
				'Which of these is the same real-world person, organization or thing as this account? Something related but different, such as a product of a company or a company of its founder, is not the same. A similar name alone is not enough. If both an account and an entity fit, pick the entity.',
			criteria,
		};
	}
	if (typed) questions.kind = { type: 'choice', instructions: 'What is this account?', criteria: ACCOUNT_TYPES };
	const { answers } = await askJev(env, { feature: 'entity-matching', processing_id: account.id }, describeAccount(account), questions);
	const answer = answers.account;
	const picked = answer && answer.choice !== 'none' ? candidates[Number(answer.choice.slice(1))] : undefined;
	const merges = picked && answer && (answer.probabilities[answer.choice] ?? 0) >= MERGE_CONFIDENCE;
	if (!merges || !(await mergeEntities(db, account.id, picked.id))) {
		// It stays an entity of its own, and is what Jev says the account is.
		const kind = answers.kind;
		const type = kind && (kind.probabilities[kind.choice] ?? 0) >= ACCOUNT_TYPE_CONFIDENCE ? kind.choice : undefined;
		if (type && type in ACCOUNT_TYPES && type !== account.type) await setEntityType(db, account.id, type as keyof typeof ACCOUNT_TYPES);
		return 0;
	}
	console.info({
		tag: 'AI',
		event: 'entity_merged',
		by: 'account',
		account: `${account.scheme}:${account.value}`,
		name: account.name,
		into: picked.name,
	});
	return 1;
}

/**
 * An entity Resources are about against the stored entities named alike (including full names via alias trigrams), one
 * question each, since several may be it. Those Jev is sure are the same merge into the most used of them.
 */
async function matchNamedEntity(env: CoreEnv, db: NodePgDatabase, entity: UnmatchedEntity) {
	const candidates = await listMatchCandidates(db, entity, [entity.name, ...entity.names], LINKABLE_TYPES[entity.type]);
	if (!candidates.length) return 0;
	const questions: Record<string, JevNoulQuestion> = Object.fromEntries(
		candidates.map((candidate, index) => [
			`c${index}`,
			{
				type: 'noul',
				instructions: `Is "${entity.name}" described here the same thing as ${accountCriterion(candidate)}? ${PRODUCT_LINE_RULE} A company and its product, or a person and their company, are not the same. A similar name alone is not enough.`,
			},
		]),
	);
	const { answers } = await askJev(env, { feature: 'entity-matching', processing_id: entity.id }, describeEntity(entity), questions);
	const same = candidates.filter((_, index) => (answers[`c${index}`]?.noul ?? 0) >= MERGE_CONFIDENCE);
	console.info({
		tag: 'AI',
		event: 'entity_judged',
		name: entity.name,
		uses: entity.uses,
		same: same.map(({ name }) => name),
		different: candidates.filter((candidate) => !same.includes(candidate)).map(({ name }) => name),
	});
	const [winner, ...losers] = [{ id: entity.id, name: entity.name, uses: entity.uses }, ...same].sort((a, b) => b.uses - a.uses);
	let merged = 0;
	for (const loser of losers)
		if (await mergeEntities(db, loser.id, winner.id)) {
			console.info({ tag: 'AI', event: 'entity_merged', by: 'same_name', name: loser.name, into: winner.name });
			merged++;
		}
	return merged;
}

/**
 * Matches due entities against the others, a batch a sweep, most named first; a failed one waits a day. Each merge
 * logs which way found it (`by`). The sweep first removes the entities nothing holds.
 */
export async function matchEntities(env: CoreEnv, db: NodePgDatabase) {
	const removed = await removeOrphanEntities(db);
	if (removed) console.info({ tag: 'AI', event: 'entities_orphaned', removed });
	const entities = await claimUnmatchedEntities(db, MATCH_BATCH);
	const limit = pLimit(MATCH_CONCURRENCY);
	const merged = await Promise.all(
		entities.map((entity) =>
			limit(async () => {
				try {
					const merged = await (entity.scheme ? matchAccount(env, db, entity as UnmatchedAccount) : matchNamedEntity(env, db, entity));
					await finishEntityMatch(db, entity.id);
					return merged;
				} catch (error) {
					await deferEntityMatch(db, entity.id);
					console.warn({ tag: 'AI', event: 'entity_match_failed', entity_id: entity.id, error: String(error) });
					return 0;
				}
			}),
		),
	);
	if (entities.length)
		console.info({ tag: 'AI', event: 'entities_matched', entities: entities.length, merged: merged.reduce((sum, n) => sum + n, 0) });
}
