import { NonRetryableError } from 'cloudflare:workflows';
import type { Heading, Root, RootContent } from 'mdast';
import { toString } from 'mdast-util-to-string';
import { isHostedImageUrl } from '../contracts/image-mapping';
import { resourceBody, stringifyMarkdown } from '../contracts/markdown';
import { isPaperIdentifierScheme } from '../contracts/paper-identity';
import { ResourceIdentifierSchema, ResourceIdentifiersSchema } from '../contracts/resource';
import { kindHas, RESOURCE_KINDS, ResourceCreatorsSchema } from '../contracts/resource-kinds';
import { resolveResourceUrl } from '../contracts/resource-url';
import { PDF_MIME } from '../contracts/storage-keys';
import type { AcquiredResource, SourceHints } from './types';

const comparable = (value: string) =>
	value
		.normalize('NFKC')
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]/gu, '');

/**
 * Whether a body opens with its Resource's title as a heading, which the reader already shows. A page's own heading
 * often differs from the title Core resolved (its site's name after it, another case, a subtitle), so it is the
 * title when either begins with the other and is most of it.
 */
function repeatsTitle(first: RootContent | undefined, title: string): first is Heading {
	if (first?.type !== 'heading') return false;
	const [shorter = '', longer = ''] = [comparable(toString(first, { includeImageAlt: false })), comparable(title)].sort(
		(a, b) => a.length - b.length,
	);
	return shorter.length >= 4 && longer.startsWith(shorter) && shorter.length >= longer.length * 0.4;
}

/**
 * The body without the page's own heading. A page has one h1, its title, which the reader shows from the Resource:
 * an editor's wording of it or a site's name after it is still that title, whatever the Resource's reads.
 */
export function withoutPageHeading(tree: Root): Root {
	const [first, ...rest] = tree.children;
	if (first?.type !== 'heading' || first.depth !== 1 || !rest.length) return tree;
	return rest.some((block) => block.type === 'heading' && block.depth === 1) ? tree : { ...tree, children: rest };
}

/** The body without that heading, unless it is all there is. Removed only once Core has resolved the title. */
function bodyWithoutTitle(tree: Root, title: string): Root {
	if (!repeatsTitle(tree.children[0], title) || tree.children.length < 2) return tree;
	return { ...tree, children: tree.children.slice(1) };
}

/**
 * The one normalization every adapter output passes through, before any paid enrichment: trims text, fills source
 * hints, resolves date, URLs, and checks the identity invariants the database also enforces.
 */
export function normalizeAcquiredResource(resource: AcquiredResource, hints?: SourceHints) {
	const title = resource.title?.trim() || null;
	const summary = resource.summary?.trim() || null;
	if (RESOURCE_KINDS[resource.kind].titled ? !title : title !== null || summary !== null) {
		throw new NonRetryableError('An untitled kind has no title or summary; every other Resource requires a title');
	}
	const body = resourceBody(resource.tree);
	const tree = title ? bodyWithoutTitle(body, title) : body;
	const kindMetadata = RESOURCE_KINDS[resource.kind].metadata.parse(resource.kindMetadata ?? null);
	// A post may be its media alone, such as a photo or GIF without a caption.
	if (!stringifyMarkdown(tree) && !(kindMetadata && 'attachments' in kindMetadata && kindMetadata.attachments.length))
		throw new NonRetryableError('Resolved Resource requires content');
	const source = resource.source.trim();
	if (!source) throw new NonRetryableError('Resolved Resource requires a source name');
	const resourcePlatform = resource.resourcePlatform ?? null;
	const identifiers = ResourceIdentifiersSchema.parse(resource.resourceIdentifiers ?? []);
	if (
		resourcePlatform !== null
			? !identifiers.length || identifiers.some(({ scheme }) => scheme !== resourcePlatform)
			: resource.kind === 'document'
				? identifiers.some((identifier) => !isPaperIdentifierScheme(identifier.scheme))
				: identifiers.length > 0
	) {
		throw new NonRetryableError('Resource identifiers do not match its identity');
	}
	// A kind read from a PDF is one whose PDF was read: its file is kept under its id.
	if (kindHas(resource.kind, 'pdf') !== (resource.fileType === PDF_MIME)) throw new NonRetryableError('Only a PDF is read as a document');
	const url = resource.url ?? null;
	const resolvedUrl = resolveResourceUrl(url);
	if (url !== null && !resolvedUrl) throw new NonRetryableError('Resource URL must be HTTP(S) without credentials');
	const subject = resolveResourceUrl(resource.subjectUrl);
	if (resource.subjectUrl && !subject) throw new NonRetryableError('Subject URL must be HTTP(S) without credentials');
	const parsedDate = Date.parse(resource.publishedDate ?? '');
	const publishedDate = Number.isNaN(parsedDate) ? (hints?.publishedDate ?? null) : new Date(parsedDate).toISOString();
	// A date in the future is a provider error; the Resource was published by today at the latest.
	const today = new Date().toISOString().slice(0, 10);
	const extraKeys = [
		...new Map(
			(resource.extraKeys ?? [])
				.map((key) => ResourceIdentifierSchema.parse({ ...key, preferred: false }))
				.filter((key) => !identifiers.some((id) => id.scheme === key.scheme && id.value === key.value))
				.map((key) => [`${key.scheme}:${key.value}`, key] as const),
		).values(),
	];
	return {
		...resource,
		resourcePlatform,
		resourceIdentifiers: identifiers,
		extraKeys,
		title,
		summary,
		tree,
		source,
		fileType: resource.fileType ?? null,
		// A paper's or a document's image is only its hosted first page, never its site's OG image.
		previewImageUrl: kindHas(resource.kind, 'pdf')
			? resource.previewImageUrl && isHostedImageUrl(resource.previewImageUrl)
				? resource.previewImageUrl
				: null
			: (resource.previewImageUrl ?? null),
		creators: ResourceCreatorsSchema.parse(resource.creators ?? []),
		kindMetadata,
		publishedDate: publishedDate && publishedDate.slice(0, 10) > today ? new Date(today).toISOString() : publishedDate,
		url: resolvedUrl?.url ?? null,
		normalizedUrl: resolvedUrl?.normalizedUrl ?? null,
		subject,
	};
}

/** A normalized Resource with the language its original is written in. */
export type NormalizedResource = ReturnType<typeof normalizeAcquiredResource> & Readonly<{ originalLang: string }>;
