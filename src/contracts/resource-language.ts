import type { ContentTranslationLang } from './languages';
import { RESOURCE_KINDS, type ResourceKind } from './resource-kinds';

/**
 * What Jev may answer an original's language is: every translation language, plus the ones a reader may need converted
 * or translated. Any other language is `und`; `zxx` is no prose at all.
 */
export const DETECTED_LANGUAGES = {
	en: 'English',
	'zh-Hant': 'Chinese written in Traditional characters',
	'zh-Hans': 'Chinese written in Simplified characters',
	ja: 'Japanese',
	ko: 'Korean',
} as const satisfies Record<ContentTranslationLang, string> & Record<string, string>;

/**
 * Whether an original is already written in `lang`, a region (`en-US`) included: its title and text are then that
 * language's, and nothing is translated into it.
 */
export function isWrittenInOriginal(originalLang: string, lang: ContentTranslationLang): boolean {
	return originalLang === lang || originalLang.startsWith(`${lang}-`);
}

/** Kinds whose content is read as words and may be translated (prose kinds and video transcripts). */
export function isTranslatableKind(kind: ResourceKind): boolean {
	const { medium } = RESOURCE_KINDS[kind];
	return medium === 'text' || medium === 'video';
}

/** The one translation policy: whatever is read as words translates into every language but its own. */
export function isTranslatable(resource: { kind: ResourceKind; originalLang: string }, lang: ContentTranslationLang): boolean {
	return isTranslatableKind(resource.kind) && !isWrittenInOriginal(resource.originalLang, lang);
}

/** Longer automatic translations wait for a reader to request and pay for them. */
export const MAX_AUTOMATIC_CONTENT_CHARACTERS = 150_000;

/** Where a Resource's translation into one language stands: read, on its way, to be asked for, or not to be had. */
export type ContentTranslationState = 'ready' | 'running' | 'available' | 'none';

/** The one reading of a Resource and its translation row into `lang`, which Core admits by and a reader's page shows. */
export function contentTranslationState(
	resource: { kind: ResourceKind; originalLang: string; revision: number; characters: number },
	translation: { status: string | null; revision: number | null; hasContent: boolean } | undefined,
	lang: ContentTranslationLang,
): ContentTranslationState {
	if (!resource.characters || !isTranslatable(resource, lang)) return 'none';
	if (translation?.status === 'done' && translation.hasContent) return 'ready';
	if (translation?.revision !== resource.revision) return 'available';
	// Of this revision: on its way, or done with nothing to write, which asking again would find done and wait forever.
	return translation.status === 'pending' ? 'running' : translation.status === 'done' ? 'none' : 'available';
}
