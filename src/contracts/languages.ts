/**
 * The languages Core writes a Resource's text in, kept here once: web-tanstack imports this file as is, so it imports
 * nothing.
 */
export const CONTENT_TRANSLATION_LANGS = ['zh-Hant', 'en', 'ja'] as const;
export type ContentTranslationLang = (typeof CONTENT_TRANSLATION_LANGS)[number];

/** The languages a monitor discovery's content translates into without a reader asking; the rest wait for one. */
export const AUTOMATIC_TRANSLATION_LANGS = ['zh-Hant'] as const satisfies readonly ContentTranslationLang[];

/** Each supported language as prompts name it, with its writing conventions (used by image captions). */
export const LANGUAGES = {
	'zh-Hant': {
		name: 'Taiwan Traditional Chinese (繁體中文, zh-Hant)',
		style:
			'Use Taiwan vocabulary and full-width punctuation, except half-width parentheses with a space outside each: ReSum (Wu et al., 2025) 是. Years, dates, amounts and measurements are Arabic numerals (2030 年, 11 月 9 日, 90%), never 二○三○年.',
	},
	en: { name: 'English', style: '' },
	ja: {
		name: 'Japanese (日本語, ja)',
		style:
			'Write natural Japanese as a Japanese publication would, never Chinese. Names and terms Japanese keeps in Latin letters stay in them (OpenAI, TSMC, SRAM, iPhone); others take their usual katakana. Use half-width Latin letters and Arabic numerals, and full-width Japanese punctuation (、。「」).',
	},
} as const satisfies Record<ContentTranslationLang, { name: string; style: string }>;
