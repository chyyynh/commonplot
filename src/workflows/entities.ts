import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import pLimit from 'p-limit';
import { z } from 'zod';
import { cleanText } from '../contracts/markdown';
import { entityKey, type ResourceEntity } from '../contracts/resource';
import { type EntityIdentitySource, type EntityType } from '../contracts/resource-kinds';
import { askJev, type JevQuestion } from '../services/jev';
import { withCoreDb } from '../store/db';
import type { DerivationSource } from '../store/derivations';
import {
	type EntityCandidate,
	listEntityCandidates,
	listHandleEntities,
	claimUnmatchedEntities,
	listFullNames,
	listProductLines,
	mergeEntities,
	removeOrphanEntities,
	setEntityType,
	deferEntityMatch,
	finishEntityMatch,
	type UnmatchedEntity,
} from '../store/entities';

const FASTINO_URL = 'https://api.fastino.ai/v1/chat/completions';
const NER_MODEL = 'fastino/gliner2.5-multi-v1';
const ENTITY_TEXT_MAX_LENGTH = 20_000;
/** GLiNER reads 4,096 tokens at most; sentences are packed up to this many characters. */
const NER_CHUNK_LENGTH = 1_500;
const NER_CONCURRENCY = 4;
const LEAD_LENGTH = 400;
const MAX_CANDIDATES = 10;
/** Questions per Jev call; one of them asks what the text is about. */
const MAX_LINK_QUESTIONS = 63;
/** Entities kept for one text: a long piece names more, and the least named of them are left out. */
const MAX_ENTITIES = 32;
/** Names asked whether they are a main subject: the leading and most repeated ones, where subjects are. */
const MAX_SUBJECT_QUESTIONS = 16;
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
	entity?: { name: string; type: EntityType; key?: string };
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
	const keys = names.map(entityKey).filter(Boolean);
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
	const chunks: string[] = [];
	let current = '';
	for (const { segment } of sentences.segment(text)) {
		// Code or unpunctuated text forms one long sentence; cut it at the chunk length.
		for (let start = 0; start < segment.length; start += NER_CHUNK_LENGTH) {
			const piece = segment.slice(start, start + NER_CHUNK_LENGTH);
			if (current && current.length + piece.length > NER_CHUNK_LENGTH) {
				chunks.push(current);
				current = '';
			}
			current += piece;
		}
	}
	return [...chunks, current].filter((chunk) => chunk.trim());
}

const NerResponseSchema = z.object({
	choices: z.array(z.object({ message: z.object({ content: z.string() }) })).min(1),
	usage: z.object({ total_tokens: z.number() }),
});
const NerEntitiesSchema = z.object({
	entities: z.partialRecord(z.enum(NAMED_TYPES.map(({ name }) => name)), z.array(z.object({ text: z.string(), confidence: z.number() }))),
});
type FoundNames = z.infer<typeof NerEntitiesSchema>['entities'];

/** Names GLiNER finds in one chunk, with their types. */
async function findNames(chunk: string, env: CoreEnv) {
	const response = await fetch(FASTINO_URL, {
		method: 'POST',
		headers: { authorization: `Bearer ${env.FASTINO_API_KEY}`, 'content-type': 'application/json' },
		body: JSON.stringify({
			model: NER_MODEL,
			store: false,
			messages: [{ role: 'user', content: chunk }],
			schema: { entities: NAMED_TYPES },
		}),
		signal: AbortSignal.timeout(30_000),
	});
	if (!response.ok) throw new Error(`Fastino NER failed with ${response.status}: ${(await response.text()).slice(0, 200)}`);
	const body = NerResponseSchema.parse(await response.json());
	return { found: NerEntitiesSchema.parse(JSON.parse(body.choices[0].message.content)).entities, tokens: body.usage.total_tokens };
}

/** Each distinct name across the chunks, with a surname alone folded into the one full name it shortens. */
function collectSpans(chunks: readonly FoundNames[]) {
	const spans = new Map<string, Span>();
	for (const found of chunks)
		for (const { name: type } of NAMED_TYPES)
			for (const { text: name, confidence } of found[type] ?? []) {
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
				span.confidence = Math.max(span.confidence, confidence);
				spans.set(key, span);
			}
	const people = [...spans.values()].filter(({ type, text }) => type === 'person' && text.includes(' '));
	for (const [key, span] of spans) {
		if (span.type !== 'person' || span.text.includes(' ')) continue;
		const full = people.filter(({ text }) => [text.split(' ')[0], text.split(' ').at(-1)].some((part) => part?.toLowerCase() === key));
		if (full.length === 1) {
			full[0].count += span.count;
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
 * Stored entities each name may be, most alike first, and whether the text opens with it. An @handle of a known X
 * account is that account's entity, with nothing left to ask.
 */
async function attachCandidates(spans: Map<string, Span>, text: string, env: CoreEnv) {
	const lead = text.slice(0, LEAD_LENGTH).toLowerCase();
	const handles = [...spans].filter(([, span]) => span.handle).map(([key]) => key);
	const keys = [...new Set([...spans.keys()].flatMap(lookupKeys))];
	const names = [...new Set([...spans.values()].map(({ text }) => text.toLowerCase()))];
	const [stored, accounts] = await withCoreDb(env, (db) =>
		Promise.all([listEntityCandidates(db, keys, names), listHandleEntities(db, handles)]),
	);
	for (const account of accounts) {
		const span = spans.get(account.handle);
		if (span) span.entity = { name: account.name, type: account.type, key: account.key };
	}
	for (const [key, span] of spans) {
		const queries = new Set([...lookupKeys(key), span.text.toLowerCase()]);
		let found = rankCandidates(stored.filter((candidate) => queries.has(candidate.query) && mayBe(span, candidate)));
		// Single-use variants are noise once a name has several candidates.
		if (found.some(({ uses }) => uses >= 2)) found = found.filter(({ uses }) => uses >= 2);
		span.lead = lead.includes(key);
		span.candidates = found.slice(0, MAX_CANDIDATES);
	}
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
 * One Jev call settles each name, leading and most repeated names first, and asks of each whether it is one of the
 * text's main subjects: one question a name, so a text may have several subjects or none. Sets each settled span's entity and how
 * sure Jev is that it is a subject; returns the questions asked.
 *
 * A name no stored entity has becomes one only as a subject of the text. One a text names in passing, and no other
 * text is about, would be an entity of its own that nothing leads to: two in three were, each matched against the
 * rest for nothing. So only the names asked about as subjects are asked whether they are proper names.
 */
async function settleSpans(spans: Iterable<Span>, text: string, env: CoreEnv, processingId: string) {
	const ranked = [...spans].sort((a, b) => Number(b.lead) - Number(a.lead) || b.count - a.count || b.confidence - a.confidence);
	const questions: Record<string, JevQuestion> = {};
	const subjects = ranked
		.filter((span) => span.entity || span.candidates.length || span.confidence >= NAMED_CONFIDENCE)
		.slice(0, MAX_SUBJECT_QUESTIONS);
	const mayBeSubject = new Set(subjects);
	const asked: { id: string; span: Span; fresh: boolean }[] = [];
	for (const span of ranked) {
		if (asked.length >= MAX_LINK_QUESTIONS) break;
		const fresh = mayBeNew(span) && mayBeSubject.has(span);
		if (span.entity || !(span.candidates.length || fresh)) continue;
		const id = `q${asked.length}`;
		if (span.candidates.length) questions[id] = candidateQuestion(span);
		if (fresh) questions[`n${asked.length}`] = namedQuestion(span);
		asked.push({ id, span, fresh });
	}
	for (const [index, span] of subjects.entries())
		questions[`s${index}`] = {
			type: 'noul',
			instructions: `Is "${span.text}" one of the main subjects of this text, rather than something it only mentions in passing?`,
		};
	if (!Object.keys(questions).length) return { questions: 0, tokens: 0, model: undefined };

	const result = await askJev(env, { feature: 'resource-entities', processing_id: processingId }, text, questions);
	for (const [index, span] of subjects.entries()) {
		const answer = result.answers[`s${index}`];
		if (answer && 'noul' in answer) span.subject = answer.noul;
	}
	for (const { id, span, fresh } of asked) {
		const which = result.answers[id];
		const named = fresh ? result.answers[`n${id.slice(1)}`] : undefined;
		// A name unsure between stored candidates is neither: only one that is none of them may be new.
		if (which && 'choice' in which && which.choice !== 'none') {
			const picked = span.candidates[Number(which.choice.slice(1))];
			const sure = which.probabilities[which.choice] ?? 0;
			const needed = picked && entityKey(picked.name) === entityKey(span.text) ? SAME_NAME_CONFIDENCE : CANDIDATE_CONFIDENCE;
			if (picked && sure >= needed) span.entity = { name: picked.name, type: picked.type, key: picked.key };
		} else if (
			span.type !== 'place' &&
			span.subject >= SUBJECT_CONFIDENCE &&
			named &&
			'noul' in named &&
			named.noul >= NEW_ENTITY_CONFIDENCE
		)
			span.entity = { name: span.text, type: span.type };
	}
	return { questions: Object.keys(questions).length, tokens: result.usage.input_tokens, model: result.model };
}

/**
 * Settled names that are one entity are one entity, a subject when the text is mainly about any of its names; subjects
 * and then the most named are kept. The site and the authors (`credited`) are kept only as subjects, as a company's
 * blog is about its own models.
 */
function collectEntities(spans: Iterable<Span>, credited: readonly string[]): ResourceEntity[] {
	const entities = new Map<string, { name: string; type: EntityType; subject: boolean; key?: string; names: string[]; count: number }>();
	for (const span of spans) {
		if (!span.entity) continue;
		const key = span.entity.key ?? entityKey(span.entity.name);
		const entity = entities.get(key) ?? { ...span.entity, subject: false, names: [], count: 0 };
		entity.subject ||= span.subject >= SUBJECT_CONFIDENCE;
		entity.count += span.count;
		entity.names.push(span.text);
		entities.set(key, entity);
	}
	const creditedKeys = new Set(credited.map(entityKey));
	return [...entities.values()]
		.filter((entity) => entity.subject || !creditedKeys.has(entityKey(entity.name)))
		.sort((a, b) => Number(b.subject) - Number(a.subject) || b.count - a.count)
		.slice(0, MAX_ENTITIES)
		.map(({ count: _, ...entity }) => entity);
}

/**
 * Relates corpus originals through the named things they share. GLiNER finds the names, stored entities
 * written with the same or a similar name are the candidates, and one Jev call picks the candidate each name is,
 * tells a new name from a generic term, and says which names the text is mainly about.
 */
export async function extractResourceEntities(
	resource: Pick<DerivationSource, 'title' | 'content' | 'source' | 'byline'>,
	env: CoreEnv,
	processingId: string,
): Promise<ResourceEntity[]> {
	const startedAt = performance.now();
	const text = `${resource.title ?? ''}\n${resource.content}`.trim().slice(0, ENTITY_TEXT_MAX_LENGTH);
	if (!text) return [];
	const limit = pLimit(NER_CONCURRENCY);
	const chunks = await Promise.all(textChunks(text).map((chunk) => limit(() => findNames(chunk, env))));
	const spans = collectSpans(chunks.map(({ found }) => found));
	await attachCandidates(spans, text, env);
	const link = await settleSpans(spans.values(), text, env, processingId);
	const entities = collectEntities(spans.values(), [resource.source, ...resource.byline]);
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
		subjects: entities.filter(({ subject }) => subject).length,
	});
	return entities;
}

/** Entities matched in one sweep, and how many at once. */
const MATCH_BATCH = 300;
const MATCH_CONCURRENCY = 4;
/** How sure Jev must be before two entities merge, since a wrong merge moves Resources and followers. */
const MERGE_CONFIDENCE = 0.8;
/** Asked from the name alone, Jev gives Claude 0.7 and GPT 0.55 as a product's name, and Pro, v4 or Studio under 0.4. */
const PRODUCT_LINE_NAMED = 0.5;

type UnmatchedAccount = UnmatchedEntity & { scheme: EntityIdentitySource; value: string };

const ACCOUNT_KINDS: Record<EntityIdentitySource, string> = {
	twitter: 'An X account',
	youtube: 'A YouTube channel',
	hackernews: 'A Hacker News user',
	lesswrong: 'A LessWrong user',
	web: 'A website',
};

function describeAccount({ scheme, value, name, handle, titles }: UnmatchedAccount) {
	const lines = [`${ACCOUNT_KINDS[scheme]} named "${name}"${handle ? ` (@${handle})` : ''}${scheme === 'web' ? ` at ${value}` : ''}.`];
	if (titles.length) lines.push('Its latest posts:', ...titles.map((title) => `- ${title}`));
	return lines.join('\n');
}

function describeEntity({ name, type, names, titles }: UnmatchedEntity) {
	const others = names.filter((written) => written !== name.toLowerCase());
	const lines = [`"${name}", a ${type}${others.length ? `, also written ${others.map((written) => `"${written}"`).join(', ')}` : ''}.`];
	if (titles.length) lines.push('Resources mainly about it:', ...titles.map((title) => `- ${title}`));
	return lines.join('\n');
}

/** A candidate as Jev reads it, saying when it is itself an account rather than an entity Resources name. */
function accountCriterion(candidate: EntityCandidate) {
	const kind = ACCOUNT_KINDS[candidate.key.split(':')[0] as EntityIdentitySource];
	return kind ? `${candidateCriterion(candidate)} (${kind.toLowerCase()})` : candidateCriterion(candidate);
}

/** Stored entities with a name like the entity's. */
async function listMatchCandidates(db: NodePgDatabase, entity: UnmatchedEntity, names: readonly string[], types?: readonly EntityType[]) {
	const found = await listEntityCandidates(
		db,
		names.map(entityKey).filter(Boolean),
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
	const questions: Record<string, JevQuestion> = {};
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
	const picked = answer && 'choice' in answer && answer.choice !== 'none' ? candidates[Number(answer.choice.slice(1))] : undefined;
	const merges = picked && answer && 'probabilities' in answer && (answer.probabilities[answer.choice] ?? 0) >= MERGE_CONFIDENCE;
	if (!merges || !(await mergeEntities(db, account.id, picked.id))) {
		// It stays an entity of its own, and is what Jev says the account is.
		const kind = answers.kind;
		const type = kind && 'choice' in kind && (kind.probabilities[kind.choice] ?? 0) >= ACCOUNT_TYPE_CONFIDENCE ? kind.choice : undefined;
		if (type && type in ACCOUNT_TYPES && type !== account.type) await setEntityType(db, account.id, type as keyof typeof ACCOUNT_TYPES);
		return 0;
	}
	console.info({
		tag: 'AI',
		event: 'entity_merged',
		by: 'account',
		account: `${account.scheme}:${account.value}`,
		name: account.name,
		into: picked.key,
	});
	return 1;
}

/** Questions asking whether a product is a version of each product line its name starts with. */
function productLineQuestions(name: string, lines: readonly { name: string }[]): Record<string, JevQuestion> {
	return Object.fromEntries(
		lines.map((line, index) => [
			`line${index}`,
			{
				type: 'choice',
				instructions: `What is "${name}"?`,
				criteria: {
					version: `A model, version, tier, size or edition of ${line.name} itself`,
					separate: `A separate app, tool, feature, service, platform or program that carries the ${line.name} name`,
					unrelated: 'Something unrelated that only shares the name',
				},
			},
		]),
	);
}

/** How sure Jev is that each product line's name is a product's, asked once a sweep from the name alone. */
type LineNames = Map<string, Promise<number>>;

/** Whether a product line's name is a product's (Claude, GPT) rather than a generic word (Pro, v4); asked apart from any version, which would sway it. */
function lineNamed(env: CoreEnv, named: LineNames, line: { id: string; name: string }) {
	let sure = named.get(line.id);
	if (!sure) {
		sure = askJev(env, { feature: 'entity-matching', processing_id: line.id }, `"${line.name}", a product name.`, {
			named: {
				type: 'noul',
				instructions: `Is "${line.name}" on its own the name of one specific product or product line, rather than a generic word, tier or version number?`,
			},
		}).then(({ answers }) => (answers.named && 'noul' in answers.named ? answers.named.noul : 0));
		// A failed question is asked again by the next entity.
		sure.catch(() => named.delete(line.id));
		named.set(line.id, sure);
	}
	return sure;
}

/**
 * A person named by one word (Biden, Elon) against the people whose full name that word begins or ends: Jev reads what
 * Resources say about them and picks the one meant, which the name merges into.
 */
async function matchFullName(env: CoreEnv, db: NodePgDatabase, entity: UnmatchedEntity) {
	const people = await listFullNames(db, entity.id, entity.name);
	if (!people.length) return 0;
	const criteria: Record<string, string> = Object.fromEntries(people.map((person, index) => [`c${index}`, `${person.name}, a person`]));
	criteria.none = 'None of these, different people in different texts, or not sure';
	const { answers } = await askJev(env, { feature: 'entity-matching', processing_id: entity.id }, describeEntity(entity), {
		who: { type: 'choice', instructions: `Which person is "${entity.name}" in these texts?`, criteria },
	});
	const answer = answers.who;
	if (!answer || !('choice' in answer) || answer.choice === 'none') return 0;
	const person = people[Number(answer.choice.slice(1))];
	if (!person || (answer.probabilities[answer.choice] ?? 0) < MERGE_CONFIDENCE) return 0;
	if (!(await mergeEntities(db, entity.id, person.id))) return 0;
	console.info({ tag: 'AI', event: 'entity_merged', by: 'full_name', name: entity.name, into: person.key });
	return 1;
}

/**
 * An entity Resources name against the stored entities named alike, one question each, since several may be it. Those
 * Jev is sure are the same merge into the most named of them. A product that
 * is a version of a product line its name starts with (Claude Opus 4.5 of Claude) merges into that line instead.
 */
async function matchNamedEntity(env: CoreEnv, db: NodePgDatabase, entity: UnmatchedEntity, named: LineNames) {
	if (entity.type === 'person' && !/\s/u.test(entity.name)) {
		const merged = await matchFullName(env, db, entity);
		if (merged) return merged;
	}
	const types = LINKABLE_TYPES[entity.type];
	const [candidates, lines] = await Promise.all([
		listMatchCandidates(db, entity, [entity.name, ...entity.names], types),
		entity.type === 'product' ? listProductLines(db, entity.id, entity.name) : [],
	]);
	if (!candidates.length && !lines.length) return 0;
	const questions: Record<string, JevQuestion> = {
		...Object.fromEntries(
			candidates.map((candidate, index) => [
				`c${index}`,
				{
					type: 'noul',
					instructions: `Is "${entity.name}" described here the same thing as ${accountCriterion(candidate)}? ${PRODUCT_LINE_RULE} A company and its product, or a person and their company, are not the same. A similar name alone is not enough.`,
				},
			]),
		),
		...productLineQuestions(entity.name, lines),
	};
	const [{ answers }, lineSure] = await Promise.all([
		askJev(env, { feature: 'entity-matching', processing_id: entity.id }, describeEntity(entity), questions),
		Promise.all(lines.map((line) => lineNamed(env, named, line))),
	]);
	const sure = (id: string) => {
		const answer = answers[id];
		return answer && 'noul' in answer ? answer.noul : 0;
	};
	const line = lines.find((_, index) => {
		const answer = answers[`line${index}`];
		const version = answer && 'probabilities' in answer ? (answer.probabilities.version ?? 0) : 0;
		return version >= MERGE_CONFIDENCE && lineSure[index] >= PRODUCT_LINE_NAMED;
	});
	const same = candidates.filter((_, index) => sure(`c${index}`) >= MERGE_CONFIDENCE);
	console.info({
		tag: 'AI',
		event: 'entity_judged',
		name: entity.name,
		uses: entity.uses,
		line: line?.key,
		same: same.map(({ key }) => key),
		different: candidates.filter((candidate) => !same.includes(candidate)).map(({ key }) => key),
	});
	// A version merges into its line alone: what it was judged the same as may be the wider line itself.
	const self = { id: entity.id, key: entity.name, uses: entity.uses };
	const [winner, ...losers] = line ? [line, self] : [self, ...same].sort((a, b) => b.uses - a.uses);
	let merged = 0;
	for (const loser of losers)
		if (await mergeEntities(db, loser.id, winner.id)) {
			console.info({ tag: 'AI', event: 'entity_merged', by: line ? 'product_line' : 'same_name', name: loser.key, into: winner.key });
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
	const named: LineNames = new Map();
	const merged = await Promise.all(
		entities.map((entity) =>
			limit(async () => {
				try {
					const merged = await (entity.scheme
						? matchAccount(env, db, entity as UnmatchedAccount)
						: matchNamedEntity(env, db, entity, named));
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
