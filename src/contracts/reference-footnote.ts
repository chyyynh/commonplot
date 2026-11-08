/**
 * A citation is a Markdown footnote reference whose identifier names its `resource_references` row:
 * `[^paper-arxiv-12]` is the paper's 12th reference, read from arXiv's HTML (`sdt` from its PDF).
 * The body stores only the marker; readers add the entry from that row (bodies stored before
 * 2026-11-08 also carry it as the footnote's definition). The identifiers are stored in Resource
 * bodies and their translations, so the format never changes.
 */
export type ReferenceSource = 'arxiv' | 'sdt';

const REFERENCE_FOOTNOTE = /^paper-(?:arxiv|sdt)-([1-9]\d*)$/;

export function referenceFootnoteId(source: ReferenceSource, ordinal: number): string {
	return `paper-${source}-${ordinal}`;
}

/** The `resource_references` ordinal a footnote identifier cites; null for an author's own note. */
export function referenceOrdinal(identifier: string): number | null {
	const match = REFERENCE_FOOTNOTE.exec(identifier);
	return match ? Number(match[1]) : null;
}
