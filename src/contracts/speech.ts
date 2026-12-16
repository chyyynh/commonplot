// What a voice reads of a body, and how its clips are named. A body is read a passage at a time: a heading or a
// paragraph as its words alone, a long one in parts. A passage's clip is stored once by what it says and who says it,
// so the same words are the same clip in every Resource, revision and reader.
import { hash } from 'node:crypto';
import type { Nodes, Root } from 'mdast';

/**
 * Who reads: an OpenRouter speech model, run like the text models with the product's key stored on the gateway, and
 * billed by the character. A clip asked for with its timing is answered whole, a paragraph within two to four seconds.
 * A clip's name covers both, so changing either makes new clips.
 */
export const SPEECH_MODEL = 'x-ai/grok-voice-tts-1.0';
export const SPEECH_VOICE = 'ara';

/** The languages the voice is told it is reading, and the regions it wants named for three of them. */
const SPOKEN_LANGUAGES = new Set(['en', 'zh', 'ja', 'ko', 'fr', 'de', 'hi', 'id', 'it', 'ru', 'tr', 'vi', 'bn']);
const SPOKEN_REGIONS: Readonly<Record<string, string>> = { es: 'es-ES', pt: 'pt-BR', ar: 'ar-SA' };
export const SPEECH_LANGUAGE = /^(?:auto|[a-z]{2}(?:-[A-Z]{2})?)$/u;

/** What the voice is told a body in `lang` is written in; any other language it works out from the words. */
export function speechLanguage(lang: string | null | undefined): string {
	const primary = lang?.toLowerCase().split('-')[0] ?? '';
	return SPOKEN_LANGUAGES.has(primary) ? primary : (SPOKEN_REGIONS[primary] ?? 'auto');
}

/** One clip: the block of the body it is read from, by ID, and the words said. */
export type SpeechPassage = Readonly<{ block: string; text: string }>;

/** When a clip says its words: `starts[i]` is the second the `i`th code point of `text` begins. A voice that timed nothing leaves both empty. */
export type SpeechTiming = { text: string; starts: number[] };

/** Blocks nobody reads aloud: what is looked at, and notes that are read where they are referred to. */
const UNREAD = new Set(['code', 'math', 'table', 'container', 'embed', 'html', 'footnoteDefinition', 'definition', 'yaml']);
/** Inlines that stand in the words without being said. */
const UNSAID = new Set(['footnoteReference', 'cite', 'citeGroup', 'inlineMath', 'image', 'imageReference', 'html']);
const SAYS_SOMETHING = /[\p{L}\p{N}]/u;
const ADDRESS = /^(?:https?:\/\/|mailto:|www\.)\S+$|^[^\s@]+@[^\s@]+\.[^\s@]+$/iu;
/** A raised reference mark, where a body writes its notes that way. */
const REFERENCE_MARK = /^[\d\s,*†‡[\]()]+$/u;

function said(node: Nodes): string {
	if (UNSAID.has(node.type)) return '';
	if (node.type === 'text' || node.type === 'inlineCode') return node.value;
	if (node.type === 'break') return ' ';
	if (!('children' in node)) return '';
	const words = node.children.map(said).join('');
	// A link written as its own address says nothing a listener can use.
	if (node.type === 'link' && ADDRESS.test(words.trim())) return '';
	if (node.type === 'superscript' && REFERENCE_MARK.test(words)) return '';
	return words;
}

/** Scripts written a syllable or a word to the character, which take as long to say as two or three letters. */
const WIDE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/** How long words take to say, in Han characters: about six a second in this voice. */
function speechLength(text: string): number {
	let length = 0;
	for (const character of text) length += WIDE.test(character) ? 1 : 0.4;
	return length;
}

/** About how many seconds `text` takes to say, before its clip tells. */
export function speechSeconds(text: string): number {
	return Math.round((speechLength(text) / 6) * 10) / 10;
}

/** A passage this long is about half a minute of sound and four seconds in the making, which a listener waits once. */
const MAX_PASSAGE_LENGTH = 160;

/** `text` cut where `granularity` allows, each piece as long as fits a passage. */
function filled(text: string, granularity: 'sentence' | 'word' | 'grapheme'): string[] {
	// A sentence longer than a passage is cut between its words, and a word that long between its letters.
	const finer = granularity === 'sentence' ? 'word' : granularity === 'word' ? 'grapheme' : null;
	const pieces: string[] = [];
	let piece = '';
	for (const { segment } of new Intl.Segmenter(undefined, { granularity }).segment(text)) {
		const fitting = finer && speechLength(segment) > MAX_PASSAGE_LENGTH ? filled(segment, finer) : [segment];
		for (const next of fitting) {
			if (piece.trim() && speechLength(piece + next) > MAX_PASSAGE_LENGTH) {
				pieces.push(piece);
				piece = '';
			}
			piece += next;
		}
	}
	return piece.trim() ? [...pieces, piece] : pieces;
}

/**
 * The passages of `tree`, in the order they are read. `ids` names the blocks a reader's page shows (`blockIds`, or
 * `translatedBlockIds` for a translation's tree), and a block the page cannot point at is not read.
 */
export function speechPassages(tree: Root, ids: ReadonlyMap<Nodes, string>): SpeechPassage[] {
	const passages: SpeechPassage[] = [];
	const read = (node: Nodes) => {
		if (UNREAD.has(node.type)) return;
		if (node.type === 'heading' || node.type === 'paragraph') {
			const block = ids.get(node);
			const text = said(node).replace(/\s+/g, ' ').trim();
			if (!block || !SAYS_SOMETHING.test(text)) return;
			const parts = speechLength(text) > MAX_PASSAGE_LENGTH ? filled(text, 'sentence') : [text];
			for (const part of parts) if (SAYS_SOMETHING.test(part)) passages.push({ block, text: part.trim() });
			return;
		}
		if ('children' in node) for (const child of node.children) read(child);
	};
	read(tree);
	return passages;
}

/** The longest text one clip is made from; a passage, cut to `MAX_PASSAGE_LENGTH`, is 400 characters at most. */
export const MAX_CLIP_CHARACTERS = 2_000;
export const SPEECH_CLIP_NAME = /^[a-f\d]{64}$/u;

/** A clip's name: the voice, the language it reads in (`speechLanguage`) and the words. */
export function speechClipName(text: string, language: string): string {
	return hash('sha256', `${SPEECH_MODEL}\n${SPEECH_VOICE}\n${language}\n${text}`, 'hex');
}
