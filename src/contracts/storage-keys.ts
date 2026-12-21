/**
 * The R2 key layout, which Web imports too: nothing else builds a key. Every file is one `stored_objects` row and is
 * kept under its id, so it has one owner: the user who stored it, or, with no user, the Resource that reads it.
 */
export function objectKey(id: string): string {
	return `objects/${id}`;
}

/** Core's parsed-document derivative of a stored PDF, which goes with it. */
export function structuredPdfDocumentKey(objectId: string): string {
	return pdfDocumentKey(objectKey(objectId));
}

/** The parsed document of the PDF kept under `key`. */
export function pdfDocumentKey(key: string): string {
	return `${key}.structured-document.json`;
}

/**
 * A PDF fetched anew for a Resource that has one, read from here until the write that keeps it makes it the Resource's
 * file, `objectKey(resourceId)`; what a reader opens never changes before its text does.
 */
export function stagedPdfKey(resourceId: string): string {
	return `staged/${resourceId}`;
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
