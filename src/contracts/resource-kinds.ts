import { z } from 'zod';

/**
 * What a Resource can be, kept here once: web-tanstack imports this file as is, so it imports only zod. Postgres keeps
 * the same lists in CHECK constraints, and `scripts/check-sql-schema.mjs` fails when the two differ.
 */

export const RESOURCE_CREATOR_ROLES = ['author', 'editor', 'submitter', 'channel'] as const;
/** An http(s) URL without credentials. */
export function httpUrlSchema(options: { normalize?: boolean } = {}) {
	return z.url({ ...options, protocol: /^https?$/ }).refine((value) => {
		const url = URL.parse(value);
		return !!url && !url.username && !url.password;
	}, 'URL credentials are not allowed');
}
const optionalHttpUrl = httpUrlSchema();
const ResourceCreatorSchema = z
	.strictObject({
		role: z.enum(RESOURCE_CREATOR_ROLES),
		given: z.string().trim().min(1).optional(),
		family: z.string().trim().min(1).optional(),
		literal: z.string().trim().min(1).optional(),
		handle: z.string().trim().min(1).optional(),
		avatarUrl: optionalHttpUrl.optional(),
		profileUrl: optionalHttpUrl.optional(),
		verified: z.boolean().optional(),
		/** The platform account behind the byline, by the id the platform never reassigns. */
		get account() {
			return z.strictObject({ platform: z.enum(ENTITY_IDENTITY_SOURCES), id: z.string().trim().min(1) }).optional();
		},
	})
	.refine((creator) => creator.given || creator.family || creator.literal, 'Creator must have a name');

export type ResourceCreator = Readonly<z.infer<typeof ResourceCreatorSchema>>;

/** The name a creator is credited by. */
export const creatorName = (creator: ResourceCreator) => creator.literal ?? [creator.given, creator.family].filter(Boolean).join(' ');

export const ResourceMediaAttachmentSchema = z.strictObject({
	kind: z.enum(['image', 'video', 'animated']),
	url: optionalHttpUrl,
	playback: z.strictObject({ url: optionalHttpUrl, type: z.enum(['video/mp4', 'application/x-mpegurl']) }).optional(),
	width: z.int().positive().optional(),
	height: z.int().positive().optional(),
});

/**
 * Every rule that depends on what a Resource is lives here, not in `kind === …` checks. A kind is what the Resource is;
 * where it came from is its platform, and what it discusses its subject.
 * - `metadata`: the stable attributes stored in `kind_metadata`.
 * - `medium`: what its content is, which picks how it is read.
 * - `titled`: the original has its own title; a post is only its text, and an image only what it shows.
 * - `sitePreview`: may borrow its site's preview image.
 * - `searchable`: may enter the search corpus.
 */
export const RESOURCE_KINDS = {
	/** An article or a discussion thread on the web. */
	blog: { metadata: z.null(), medium: 'text', titled: true, sitePreview: true, searchable: true },
	/** A web page that is not an article: a repository, documentation, a reference entry, a product page or a listing. */
	page: { metadata: z.null(), medium: 'text', titled: true, sitePreview: true, searchable: true },
	post: {
		metadata: z.strictObject({ attachments: z.array(ResourceMediaAttachmentSchema).max(16) }),
		medium: 'text',
		titled: false,
		sitePreview: false,
		searchable: true,
	},
	video: {
		metadata: z.strictObject({ durationSeconds: z.int().positive().optional() }),
		medium: 'video',
		titled: true,
		sitePreview: false,
		searchable: true,
	},
	paper: {
		metadata: z.strictObject({
			venue: z.string().trim().min(1).optional(),
			year: z.int().positive().optional(),
			citedByCount: z.int().nonnegative().optional(),
			referenceCount: z.int().nonnegative().optional(),
			pdfUrl: optionalHttpUrl.optional(),
		}),
		medium: 'text',
		titled: true,
		sitePreview: true,
		searchable: true,
	},
	/** A PDF that is not a paper: fetched from a URL, or uploaded. */
	document: { metadata: z.null(), medium: 'text', titled: true, sitePreview: false, searchable: true },
	/** A picture. Its text is what Core read in it: what it shows, then the words written in it. */
	image: {
		/** Its size in pixels; null until Core has read it. */
		metadata: z.strictObject({ width: z.int().positive(), height: z.int().positive() }).nullable(),
		medium: 'image',
		titled: false,
		sitePreview: false,
		searchable: true,
	},
} as const satisfies Record<
	string,
	{
		metadata: z.ZodType;
		medium: ResourceMedium;
		titled: boolean;
		sitePreview: boolean;
		searchable: boolean;
	}
>;

export type ResourceKind = keyof typeof RESOURCE_KINDS;
export type ResourceMedium = 'text' | 'video' | 'image';
export type ResourceKindMetadata = z.infer<(typeof RESOURCE_KINDS)[ResourceKind]['metadata']>;
export const RESOURCE_KIND_NAMES = Object.keys(RESOURCE_KINDS) as ResourceKind[];

/** The kinds whose `rule` is true, for SQL `kind IN (…)` filters. */
export type ResourceKindRule = 'titled' | 'sitePreview' | 'searchable';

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

/** The platforms a Resource is recognised on, and the kinds each hosts. A tweet is a post, or a blog when it publishes an X Article. */
export const RESOURCE_PLATFORM_KINDS = {
	lesswrong: ['blog'],
	hackernews: ['blog'],
	twitter: ['post', 'blog'],
	youtube: ['video'],
} as const satisfies Record<string, readonly ResourceKind[]>;

export type ResourcePlatform = keyof typeof RESOURCE_PLATFORM_KINDS;
export const RESOURCE_PLATFORM_NAMES = Object.keys(RESOURCE_PLATFORM_KINDS) as ResourcePlatform[];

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
