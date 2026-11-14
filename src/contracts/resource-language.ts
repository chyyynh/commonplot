import { LANGUAGES, SUMMARY_LANGS, type SummaryLang } from './languages';
import { RESOURCE_KINDS, type ResourceKind } from './resource-kinds';

/**
 * What Jev may answer an original's language is: every summary language, so a summary is never rewritten in its own
 * language, plus the ones a reader may need converted or translated. Any other language is `und`, which is written
 * in each summary language like the rest; `zxx` is no prose at all.
 */
export const DETECTED_LANGUAGES = {
	en: 'English',
	'zh-Hant': 'Chinese written in Traditional characters',
	'zh-Hans': 'Chinese written in Simplified characters',
	ja: 'Japanese',
	ko: 'Korean',
} as const satisfies Record<SummaryLang, string> & Record<string, string>;

// Script extensions, so a mark shared by scripts counts for each: Japanese's long vowel ー is in no single script.
const scriptClass = (scripts: readonly string[]) => scripts.map((script) => `\\p{Script_Extensions=${script}}`).join('');

/**
 * Each summary language's patterns, built once: a word foreign to it, a letter of its own scripts, and its marks.
 * The global ones are used only with `match`, which never keeps lastIndex across calls.
 */
const SCRIPT_PATTERNS = Object.fromEntries(
	SUMMARY_LANGS.map((lang) => {
		const language = LANGUAGES[lang];
		return [
			lang,
			{
				foreign: new RegExp(`[^${scriptClass([...language.scripts, 'Latin', 'Greek'])}\\P{L}]+`, 'gu'),
				own: new RegExp(`[${scriptClass(language.scripts)}]`, 'gu'),
				marks: 'marks' in language ? new RegExp(`[${scriptClass(language.marks)}]`, 'u') : null,
			},
		];
	}),
) as Record<SummaryLang, { foreign: RegExp; own: RegExp; marks: RegExp | null }>;

/**
 * The words of a text in a script foreign to `lang`: neither its own scripts nor Latin or Greek, which spell names
 * anywhere. Each is one the model left untranslated (a Korean company name in a Chinese summary).
 */
export function foreignWords(text: string, lang: SummaryLang): string[] {
	return [...new Set(text.match(SCRIPT_PATTERNS[lang].foreign))];
}

/** A text's letters against `lang`: those in its own scripts, and whether any word is foreign to it. */
function scriptCounts(text: string, lang: SummaryLang) {
	const { scripts } = LANGUAGES[lang];
	const letters = text.match(/\p{L}/gu)?.length ?? 0;
	const own = text.match(SCRIPT_PATTERNS[lang].own)?.length ?? 0;
	// A model that breaks off mid-reply sometimes spells the rest as `\uXXXX` escapes.
	const foreign = foreignWords(text, lang).length > 0 || /\\u[\da-f]{4}/iu.test(text);
	return { letters, own, latinScript: (scripts as readonly string[]).includes('Latin'), foreign };
}

/**
 * Whether generated prose reads as `lang`: no word is foreign to it, it shows the language's marks (kana in Japanese),
 * and the language's own scripts carry at least half of the words.
 */
export function isWrittenIn(text: string, lang: SummaryLang): boolean {
	const { letters, own, latinScript, foreign } = scriptCounts(text, lang);
	if (!letters || foreign) return false;
	const { marks } = SCRIPT_PATTERNS[lang];
	if (marks && !marks.test(text)) return false;
	if (latinScript) return own > 0;
	// Latin names count as words, so prose naming products in English still reads as written in `lang`.
	const nameWords = text.match(/[\p{Script=Latin}\p{Script=Greek}]+/gu)?.length ?? 0;
	return own / (own + nameWords) >= 0.5;
}

/** Whether a title may stand in `lang`: no script foreign to it. A title may be names alone, such as "GPT-5". */
export function isTitleIn(text: string, lang: SummaryLang): boolean {
	return text.trim() !== '' && !scriptCounts(text, lang).foreign;
}

/**
 * Whether an original is already written in `lang`, a region (`en-US`) included: its title and text are then that
 * language's, and nothing is translated into it.
 */
export function isWrittenInOriginal(originalLang: string, lang: SummaryLang): boolean {
	return originalLang === lang || originalLang.startsWith(`${lang}-`);
}

/** The one translation policy: whatever is read as words translates into every language but its own. */
export function isTranslatable(resource: { kind: ResourceKind; originalLang: string }, lang: SummaryLang): boolean {
	return RESOURCE_KINDS[resource.kind].medium !== 'image' && !isWrittenInOriginal(resource.originalLang, lang);
}

/** Longer automatic translations wait for a reader to request and pay for them. */
export const MAX_AUTOMATIC_CONTENT_CHARACTERS = 150_000;

/** Where a Resource's translation into one language stands: read, on its way, to be asked for, or not to be had. */
export type ContentTranslationState = 'ready' | 'running' | 'available' | 'none';

/** The one reading of a Resource and its translation row into `lang`, which Core admits by and a reader's page shows. */
export function contentTranslationState(
	resource: { kind: ResourceKind; originalLang: string; textHash: string | null; characters: number },
	translation: { status: string | null; inputHash: string | null; hasContent: boolean } | undefined,
	lang: SummaryLang,
): ContentTranslationState {
	if (!resource.textHash || !resource.characters || !isTranslatable(resource, lang)) return 'none';
	if (translation?.status === 'done' && translation.hasContent) return 'ready';
	if (translation?.inputHash !== resource.textHash) return 'available';
	// Of this text: on its way, or done with nothing to write, which asking again would find done and wait forever.
	return translation.status === 'pending' ? 'running' : translation.status === 'done' ? 'none' : 'available';
}
