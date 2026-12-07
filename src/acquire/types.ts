import type { Root } from 'mdast';
import type { PaperIdentity } from '../contracts/paper-identity';
import type { ResourceIdentifier } from '../contracts/resource';
import type { ResourceCreator, ResourceKind, ResourceKindMetadata, ResourcePlatform } from '../contracts/resource-kinds';
import type { ReferenceCitation } from './paper/citations';

/** One reader line: whole sentences from one speaker, timed from its first cue. */
export type YouTubeTranscriptLine = Readonly<{ speakerTurn: boolean; startTime: number; text: string }>;

export type YouTubeChapter = { title: string; startTime: number; endTime?: number };

export type YouTubeTranscript = Readonly<{
	/** Null when YouTube's bot check withheld the captions: whether the video has any is unknown, so a later run may fetch them. */
	lines: YouTubeTranscriptLine[] | null;
	chapters: YouTubeChapter[];
}>;

/** Where a paper's full text came from. */
export type PaperContentSource = 'pdf' | 'arxiv_pdf' | 'openalex_pdf' | 'page';

// Adapters share an output contract; each adapter owns its mapping and identity.
export type AcquiredResource = {
	/** The bibliography in order: a `cite` names an entry by its 1-based position. */
	references?: readonly ({
		label: string | null;
		text: string;
		doi: string | null;
		arxivId: string | null;
	} & ReferenceCitation)[];
	kind: ResourceKind;
	resourcePlatform?: ResourcePlatform | null;
	resourceIdentifiers?: ResourceIdentifier[];
	url?: string | null;
	/** Null only for untitled kinds: a post is an author and text, an image what it shows. */
	title?: string | null;
	summary?: string | null;
	/** The body as the tree its adapter built; `normalizeAcquiredResource` applies `resourceBody`. */
	tree: Root;
	source: string;
	/** Only papers report one, for the ingest log. */
	contentSource?: PaperContentSource;
	publishedDate?: string | null;
	creators?: ResourceCreator[];
	kindMetadata?: ResourceKindMetadata;
	fileType?: string | null;
	/** The stored PDF a PDF representation was read from, by SHA-256. */
	pdfHash?: string;
	previewImageUrl?: string | null;
	subjectUrl?: string | null;
	/** Non-preferred alias keys carried across redirects (e.g. a Hacker News thread pointing at a linked article). */
	extraKeys?: readonly ExtraResourceKey[];
	/** Only YouTube videos carry a transcript. */
	youtube?: YouTubeTranscript;
};

/** An alias key attached to a Resource without claiming its primary platform identity. */
export type ExtraResourceKey = Readonly<Pick<ResourceIdentifier, 'scheme' | 'value'>>;

/** A platform extractor's Resource; `platformExtractor` stamps its registered platform, identifiers, and canonical URL. */
export type PlatformResource = Omit<AcquiredResource, 'resourcePlatform' | 'resourceIdentifiers' | 'url'>;

/** A web page or a PDF as read, before acquisition decides what it is and which work it is. */
export type ReadDocument = Omit<AcquiredResource, 'kind' | 'resourcePlatform' | 'resourceIdentifiers'> & {
	/** What a PDF prints on its first page, or a page in its `citation_*` tags: the DOI or arXiv id and title its work is looked up by. */
	printed?: Pick<PaperIdentity, 'doi' | 'arxivId'> & { title: string | null };
};

/** What any URL or response extractor returns to the acquisition pipeline. */
export type ExtractionResult =
	| { outcome: 'resource'; resource: AcquiredResource }
	| { outcome: 'document'; document: ReadDocument }
	| { outcome: 'redirect'; url: string; extraKeys?: readonly ExtraResourceKey[] };

/** Post-fetch HTML enhancer for CMS/forum software detected from page HTML (e.g. Discourse) rather than fixed hostnames. */
export type HtmlEnhancer = (html: string, url: string) => Promise<{ bodyHtml: string; read?: Partial<ReadDocument> } | null>;

/** Hints a source monitor or a subject carrier already resolved for a draft. */
export type SourceHints = Readonly<{ summary?: string; publishedDate?: string }>;

/** A PDF upload as Web describes it; its bytes live under `blobKey(contentHash)`. */
export type StoredPdf = Readonly<{ contentHash: string; fileName: string | null }>;

/** An uploaded image; its bytes live under `blobKey(contentHash)`. Its caption is written in `lang`, its uploader's language. */
export type StoredImage = Readonly<{ contentHash: string; mediaType: string; lang: string | null }>;

/** Everything acquisition needs, resolved before any adapter runs. */
export type AcquisitionInput = Readonly<
	| {
			kind: 'url';
			url: string;
			identifiers?: ResourceIdentifier[];
			/** The PDF a stored paper already keeps, by its bytes: a reacquisition reads it before the paper's web page. */
			storedPdfHash?: string;
			sourceHints?: SourceHints;
	  }
	| { kind: 'storedPdf'; objectId: string; pdf: StoredPdf }
	| { kind: 'storedImage'; image: StoredImage }
>;
