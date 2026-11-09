/**
 * The languages Core writes a Resource's text in, kept here once: web-tanstack imports this file as is, so it imports
 * nothing. Every titled Resource gets a card in each summary language, its title and summary written together rather
 * than translated one by one; its content is translated only into a content translation language.
 */
export const SUMMARY_LANGS = ['zh-Hant', 'en', 'ja'] as const;
export type SummaryLang = (typeof SUMMARY_LANGS)[number];

/** How a prompt names each Unicode script a summary language is written in. */
export const SCRIPT_NAMES = { Han: 'Chinese characters', Hiragana: 'hiragana', Katakana: 'katakana', Latin: 'Latin letters' } as const;

/**
 * Each summary language as a prompt names it and checks it. `scripts` are the Unicode scripts its prose is written in;
 * output in any other script, Latin and Greek aside, is a word the model left untranslated, and the prompt's rule on
 * names comes from them too. `marks`, where given, are scripts its prose always shows, which tell it from a language
 * written in the same scripts (Japanese from Chinese). `style` is any convention of the language beyond that.
 */
export const LANGUAGES = {
	'zh-Hant': {
		name: 'Taiwan Traditional Chinese (繁體中文, zh-Hant)',
		scripts: ['Han'],
		style:
			'Use Taiwan vocabulary and full-width punctuation, except half-width parentheses with a space outside each: ReSum (Wu et al., 2025) 是. Years, dates, amounts and measurements are Arabic numerals (2030 年, 11 月 9 日, 90%), never 二○三○年.',
	},
	en: { name: 'English', scripts: ['Latin'], style: '' },
	ja: {
		name: 'Japanese (日本語, ja)',
		scripts: ['Han', 'Hiragana', 'Katakana'],
		marks: ['Hiragana', 'Katakana'],
		style:
			'Write natural Japanese as a Japanese publication would, never Chinese. Names and terms Japanese keeps in Latin letters stay in them (OpenAI, TSMC, SRAM, iPhone); others take their usual katakana. Use half-width Latin letters and Arabic numerals, and full-width Japanese punctuation (、。「」).',
	},
} as const satisfies Record<
	SummaryLang,
	{
		name: string;
		scripts: readonly (keyof typeof SCRIPT_NAMES)[];
		marks?: readonly (keyof typeof SCRIPT_NAMES)[];
		style: string;
	}
>;

export const CONTENT_TRANSLATION_LANGS = ['zh-Hant', 'en', 'ja'] as const satisfies readonly SummaryLang[];
export type ContentTranslationLang = (typeof CONTENT_TRANSLATION_LANGS)[number];

/** The languages a monitor discovery's content translates into without a reader asking; the rest wait for one. */
export const AUTOMATIC_TRANSLATION_LANGS = ['zh-Hant'] as const satisfies readonly ContentTranslationLang[];
