import type { Root } from 'mdast';
import type { PaperIdentity } from '../contracts/paper-identity';
import type { ResourceIdentifier } from '../contracts/resource';
import type {
	ResourceCreator,
	ResourceKind,
	ResourceKindMetadata,
	ResourcePlatform,
	StoredReferenceEntry,
} from '../contracts/resource-kinds';

/** One reader line: whole sentences from one speaker, timed from its first cue. */
export type YouTubeTranscriptLine = Readonly<{ speakerTurn: boolean; startTime: number; text: string }>;

export type YouTubeChapter = { title: string; startTime: number; endTime?: number };

/** Where a paper's full text came from. */
export type PaperContentSource = 'pdf' | 'arxiv_pdf' | 'openalex_pdf';

// Adapters share an output contract; each adapter owns its mapping and identity.
export type AcquiredResource = {
	/** The bibliography in order: a `cite` names an entry by its 1-based position. */
	references?: readonly Omit<StoredReferenceEntry, 'ordinal'>[];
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
	/** The stored object a PDF representation was read from, which the Resource reads as its PDF. */
	pdfObjectId?: string;
	previewImageUrl?: string | null;
	previewImageWidth?: number | null;
	previewImageHeight?: number | null;
	/** What it discusses: shown with it when commonplot already has that Resource, never brought in for it. */
	subjectUrl?: string | null;
	/** Non-preferred alias keys carried across redirects (e.g. a Hacker News thread pointing at a linked article). */
	extraKeys?: readonly ExtraResourceKey[];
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

/** Hints a source monitor already resolved for a draft. */
export type SourceHints = Readonly<{ publishedDate?: string }>;

/**
 * A stored PDF, kept under `objectKey(objectId)`. `contentHash` is the SHA-256 of its bytes, which names what is drawn
 * from it.
 */
export type StoredPdf = Readonly<{ objectId: string; contentHash: string; fileName: string | null }>;

/** An uploaded image, kept under `objectKey(objectId)`. Its caption is written in `lang`, its uploader's language. */
export type StoredImage = Readonly<{ objectId: string; mediaType: string; lang: string | null }>;

/** Everything acquisition needs, resolved before any adapter runs. */
export type AcquisitionInput = Readonly<
	| {
			kind: 'url';
			url: string;
			identifiers?: ResourceIdentifier[];
			/** The PDF the Resource already reads as: a reacquisition reads it rather than fetch one again. */
			storedPdf?: StoredPdf;
			sourceHints?: SourceHints;
	  }
	/** An upload: its uploader's own Resource, which a work it is read as only describes. */
	| { kind: 'storedPdf'; pdf: StoredPdf }
	| { kind: 'storedImage'; image: StoredImage }
>;
