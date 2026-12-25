/**
 * The languages Core writes a Resource's text in, kept here once: web-tanstack imports this file as is, so it imports
 * nothing.
 */
export const CONTENT_TRANSLATION_LANGS = ['zh-Hant', 'en', 'ja'] as const;
export type ContentTranslationLang = (typeof CONTENT_TRANSLATION_LANGS)[number];

/** The languages a monitor discovery's content translates into without a reader asking; the rest wait for one. */
export const AUTOMATIC_TRANSLATION_LANGS = ['zh-Hant'] as const satisfies readonly ContentTranslationLang[];
