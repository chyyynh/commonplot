import { z } from 'zod';

/**
 * What a Resource can be, kept here once: web-tanstack imports this file as is, so it imports only zod. Postgres keeps
 * the same lists in CHECK constraints, and `scripts/check-sql-schema.mjs` fails when the two differ.
 */

export const RESOURCE_CREATOR_ROLES = ['author', 'submitter', 'channel'] as const;
type ResourceCreatorRole = (typeof RESOURCE_CREATOR_ROLES)[number];
/** One credited name in `resources.byline`, and the platform account it was published from when there is one. */
export type ResourceBylineEntry = Readonly<{ role: ResourceCreatorRole; name: string; account?: ResourceCreator['account'] }>;
export const RESOURCE_LINK_KINDS = ['links_to', 'cites'] as const;
export type ResourceLinkKind = (typeof RESOURCE_LINK_KINDS)[number];
/** One printed bibliography entry stored in `resource_content.bibliography`. */
export type StoredReferenceEntry = Readonly<{
	ordinal: number;
	label: string | null;
	text: string;
	title: string | null;
	year: number | null;
	authors: string | null;
	venue: string | null;
	doi: string | null;
	arxivId: string | null;
}>;
/** An http(s) URL without credentials. */
export function httpUrlSchema(options: { normalize?: boolean } = {}) {
	return z.url({ ...options, protocol: /^https?$/ }).refine((value) => {
		const url = URL.parse(value);
		return !!url && !url.username && !url.password;
	}, 'URL credentials are not allowed');
}
const optionalHttpUrl = httpUrlSchema();
const ResourceCreatorSchema = z.strictObject({
	role: z.enum(RESOURCE_CREATOR_ROLES),
	/** The name the creator is credited by. */
	literal: z.string().trim().min(1),
	handle: z.string().trim().min(1).optional(),
	avatarUrl: optionalHttpUrl.optional(),
	profileUrl: optionalHttpUrl.optional(),
	verified: z.boolean().optional(),
	/** The platform account behind the byline, by the id the platform never reassigns. */
	get account() {
		return z.strictObject({ platform: z.enum(ENTITY_IDENTITY_SOURCES), id: z.string().trim().min(1) }).optional();
	},
});

export type ResourceCreator = Readonly<z.infer<typeof ResourceCreatorSchema>>;

export const ResourceMediaAttachmentSchema = z.strictObject({
	kind: z.enum(['image', 'video', 'animated']),
	url: optionalHttpUrl,
	playback: z.strictObject({ url: optionalHttpUrl, type: z.enum(['video/mp4', 'application/x-mpegurl']) }).optional(),
	width: z.int().positive().optional(),
	height: z.int().positive().optional(),
});

/** The post another one quotes, as it read when that one was acquired: it is kept with it, not as a Resource of its own. */
export const QuotedPostSchema = z.strictObject({
	url: optionalHttpUrl,
	/** Empty for a post that is only its pictures. */
	text: z.string(),
	creator: ResourceCreatorSchema,
	publishedAt: z.iso.datetime().optional(),
	attachments: z.array(ResourceMediaAttachmentSchema).max(16),
});
export type QuotedPost = Readonly<z.infer<typeof QuotedPostSchema>>;

/**
 * Every rule that depends on what a Resource is lives here, not in `kind === …` checks. A kind is what the Resource is;
 * where it came from is its platform, and what it discusses its subject.
 * - `metadata`: the stable attributes stored in `kind_metadata`.
 * - `medium`: what its content is, which picks how it is read.
 * - `titled`: the original has its own title; a post is only its text, and an image only what it shows.
 * - `sitePreview`: may borrow its site's preview image. A paper's and a document's image is its first page instead.
 * - `pdf`: rendered from a PDF, so its cover is its hosted first page and it opens as a PDF reader.
 *
 * Filters list the kinds in this order.
 */
/** A published work's record beyond its title, authors and date: each part where it is known. */
const PaperRecordSchema = z.strictObject({
	venue: z.string().trim().min(1).optional(),
	year: z.int().positive().optional(),
	citedByCount: z.int().nonnegative().optional(),
	referenceCount: z.int().nonnegative().optional(),
	pdfUrl: optionalHttpUrl.optional(),
});

export const RESOURCE_KINDS = {
	/** An article or a discussion thread on the web. */
	blog: { metadata: z.null(), medium: 'text', titled: true, sitePreview: true, pdf: false },
	post: {
		metadata: z.strictObject({ attachments: z.array(ResourceMediaAttachmentSchema).max(16), quote: QuotedPostSchema.optional() }),
		medium: 'text',
		titled: false,
		sitePreview: false,
		pdf: false,
	},
	video: {
		metadata: z.strictObject({
			durationSeconds: z.int().positive().optional(),
			hasTranscript: z.boolean().optional(),
		}),
		medium: 'video',
		titled: true,
		sitePreview: false,
		pdf: false,
	},
	paper: {
		metadata: PaperRecordSchema,
		medium: 'text',
		titled: true,
		sitePreview: false,
		pdf: true,
	},
	/** A web page that is not read as prose: a repository, documentation, a reference entry, a product page or a listing. It is shown as its preview image and title, and opens the original. */
	page: { metadata: z.null(), medium: 'page', titled: true, sitePreview: true, pdf: false },
	/**
	 * A PDF, fetched from a URL or uploaded. One identified as a published work carries its record, as a paper does;
	 * one that is not carries none.
	 */
	document: { metadata: PaperRecordSchema.nullable(), medium: 'text', titled: true, sitePreview: false, pdf: true },
	/** A picture. Its text is what Core read in it: what it shows, then the words written in it. */
	image: {
		/** Its size in pixels; null until Core has read it. */
		metadata: z.strictObject({ width: z.int().positive(), height: z.int().positive() }).nullable(),
		medium: 'image',
		titled: false,
		sitePreview: false,
		pdf: false,
	},
} as const satisfies Record<
	string,
	{
		metadata: z.ZodType;
		medium: ResourceMedium;
		titled: boolean;
		sitePreview: boolean;
		pdf: boolean;
	}
>;

export type ResourceKind = keyof typeof RESOURCE_KINDS;
type ResourceMedium = 'text' | 'video' | 'image' | 'page';
export type ResourceKindMetadata = z.infer<(typeof RESOURCE_KINDS)[ResourceKind]['metadata']>;
export const RESOURCE_KIND_NAMES = Object.keys(RESOURCE_KINDS) as ResourceKind[];

/** The kinds whose `rule` is true, for SQL `kind IN (…)` filters. */
export type ResourceKindRule = 'titled' | 'sitePreview' | 'pdf';

export function resourceKindsWhere(rule: ResourceKindRule, value = true): ResourceKind[] {
	return RESOURCE_KIND_NAMES.filter((kind) => RESOURCE_KINDS[kind][rule] === value);
}

/** The kinds whose `rule` holds. */
export type ResourceKindWith<R extends ResourceKindRule> = {
	[K in ResourceKind]: (typeof RESOURCE_KINDS)[K][R] extends true ? K : never;
}[ResourceKind];

export function kindHas<R extends ResourceKindRule>(kind: ResourceKind, rule: R): kind is ResourceKindWith<R> {
	return RESOURCE_KINDS[kind][rule];
}

/** Platforms a Resource can belong to (independent of its `kind`). */
export const RESOURCE_PLATFORM_NAMES = ['lesswrong', 'hackernews', 'twitter', 'youtube'] as const;
export type ResourcePlatform = (typeof RESOURCE_PLATFORM_NAMES)[number];

export const ResourceCreatorsSchema = z.array(ResourceCreatorSchema);
export type ResourceMediaAttachment = Readonly<z.infer<typeof ResourceMediaAttachmentSchema>>;

export const PAPER_IDENTIFIER_SCHEMES = ['doi', 'arxiv', 'openalex'] as const;
/** Every `resource_keys` scheme: the URLs a Resource was asked by, its paper identifiers, and its platform id. */
export const RESOURCE_KEY_SCHEMES = ['url', ...PAPER_IDENTIFIER_SCHEMES, ...RESOURCE_PLATFORM_NAMES] as const;

export const ENTITY_TYPES = ['person', 'organization', 'product', 'work', 'event'] as const;
export type EntityType = (typeof ENTITY_TYPES)[number];

/** The platforms whose accounts are entities: a byline's account, and what an X or YouTube monitor follows. */
export const ENTITY_IDENTITY_SOURCES = ['lesswrong', 'twitter', 'youtube'] as const satisfies readonly ResourcePlatform[];
export type EntityIdentitySource = (typeof ENTITY_IDENTITY_SOURCES)[number];
/** What an account shows, as its latest Resource had it; its name is its entity's and each byline's. */
export type EntityIdentityProfile = Readonly<{ handle?: string; avatarUrl?: string; profileUrl?: string; verified?: boolean }>;

/**
 * Case, width, spacing, dashes and punctuation never tell two entities apart. A parenthetical qualifier,
 * the maker, does only for a single bare word ("Pi (Inflection AI)"); a longer or versioned name is
 * already specific, so "GPT-6 Astra (OpenAI)" is "GPT-6 Astra".
 */
export function normalizeEntityName(name: string): string {
	const normalized = name.normalize('NFKC').toLowerCase().trim();
	const bare = normalized.replace(/\s*\([^)]*\)\s*$/u, '');
	const specific = bare !== normalized && (/\s/u.test(bare) || /\d/u.test(bare));
	return (specific ? bare : normalized).replace(/[\s\p{Pd}_.·・'’"]+/gu, '');
}
