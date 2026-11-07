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
			return z.strictObject({ platform: z.enum(RESOURCE_PLATFORM_NAMES), id: z.string().trim().min(1) }).optional();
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
 * - `titled`: the original has its own title; a post is only its text.
 * - `translatable`: gets automatic zh-Hant and English localization.
 * - `sitePreview`: may borrow its site's preview image.
 * - `searchable`: may enter the search corpus.
 */
export const RESOURCE_KINDS = {
	/** An article or a discussion thread on the web. */
	blog: { metadata: z.null(), medium: 'text', titled: true, translatable: true, sitePreview: true, searchable: true },
	/** A web page that is not an article: a repository, documentation, a reference entry, a product page or a listing. */
	page: { metadata: z.null(), medium: 'text', titled: true, translatable: true, sitePreview: true, searchable: true },
	post: {
		metadata: z.strictObject({ attachments: z.array(ResourceMediaAttachmentSchema).max(16) }),
		medium: 'text',
		titled: false,
		translatable: true,
		sitePreview: false,
		searchable: true,
	},
	video: {
		metadata: z.strictObject({ durationSeconds: z.int().positive().optional() }),
		medium: 'video',
		titled: true,
		translatable: true,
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
		translatable: true,
		sitePreview: true,
		searchable: true,
	},
	/** A PDF that is not a paper: fetched from a URL, or uploaded. */
	document: { metadata: z.null(), medium: 'text', titled: true, translatable: false, sitePreview: false, searchable: true },
	/** A generated audio file, such as a podcast. */
	audio: { metadata: z.null(), medium: 'audio', titled: true, translatable: false, sitePreview: false, searchable: false },
	image: { metadata: z.null(), medium: 'image', titled: true, translatable: false, sitePreview: false, searchable: false },
} as const satisfies Record<
	string,
	{
		metadata: z.ZodType;
		medium: ResourceMedium;
		titled: boolean;
		translatable: boolean;
		sitePreview: boolean;
		searchable: boolean;
	}
>;

export type ResourceKind = keyof typeof RESOURCE_KINDS;
export type ResourceMedium = 'text' | 'video' | 'audio' | 'image';
export type ResourceKindMetadata = z.infer<(typeof RESOURCE_KINDS)[ResourceKind]['metadata']>;
export const RESOURCE_KIND_NAMES = Object.keys(RESOURCE_KINDS) as ResourceKind[];

/** The kinds whose `rule` is true, for SQL `kind IN (…)` filters. */
export type ResourceKindRule = 'titled' | 'translatable' | 'sitePreview' | 'searchable';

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

export const ENTITY_TYPES = ['person', 'organization', 'product', 'work', 'event', 'place', 'concept'] as const;
export type EntityType = (typeof ENTITY_TYPES)[number];

/** Where an entity has an identity of its own: a platform account, or a website by its registered domain. */
export const ENTITY_KEY_SCHEMES = [...RESOURCE_PLATFORM_NAMES, 'web'] as const;
export type EntityKeyScheme = ResourcePlatform | 'web';
/** What an account shows, as its latest Resource had it; its name is its entity's and each byline's. */
export type EntityKeyProfile = Readonly<{ handle?: string; avatarUrl?: string; profileUrl?: string; verified?: boolean }>;
