/**
 * The R2 key layout, which Web imports too: nothing else builds a key. Every file is one `stored_objects` row and is
 * kept under its id, so it has one owner: the user who stored it, or, with no user, the Resource that reads it.
 */
export function objectKey(id: string): string {
	return `objects/${id}`;
}

/** Core's parsed-document derivative of a stored PDF, which goes with it. */
export function structuredPdfDocumentKey(resourceId: string): string {
	return `${objectKey(resourceId)}.structured-document.json`;
}

/** A passage read aloud, by its clip's name (`speechClipName`). Nothing owns a clip: it is its words in one voice. */
export function speechKey(name: string): string {
	return `speech/${name}.mp3`;
}

/** When the clip `name` says each of its characters (`SpeechTiming`). */
export function speechTimingKey(name: string): string {
	return `speech/${name}.json`;
}

export const PDF_MIME = 'application/pdf';
