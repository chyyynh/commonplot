/**
 * The R2 key layout, which Web imports too: nothing else builds a key. Bytes are stored once by content, so every
 * owner of the same bytes, and the paper an upload was read as, share one object; `stored_objects` records owners.
 */
export const BLOB_KEY_PREFIX = 'blobs/';
export const STRUCTURED_DOCUMENT_SUFFIX = '.structured-document.json';

/** `name` is the SHA-256 of the bytes, or the object id of a streamed file. */
export function blobKey(name: string): string {
	return `${BLOB_KEY_PREFIX}${name}`;
}

/** Core's parsed-document derivative of a stored PDF. */
export function structuredPdfDocumentKey(pdfKey: string): string {
	return `${pdfKey}${STRUCTURED_DOCUMENT_SUFFIX}`;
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

/**
 * The advisory lock namespace a blob's key is locked under (`pg_advisory_xact_lock(namespace, hashtext(key))`): Web purges
 * a blob only while holding it and finding nothing that reads the blob, and Core holds it to commit a Resource that does.
 */
export const BLOB_LOCK_NAMESPACE = 330571;
