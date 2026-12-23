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

export const PDF_MIME = 'application/pdf';
