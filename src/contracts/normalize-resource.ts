import type { Heading, Root, RootContent } from 'mdast';
import { toString } from 'mdast-util-to-string';
import type { AcquiredResource, SourceHints } from './acquired-resource';
import { cleanText, parseMarkdown, stringifyMarkdown } from './markdown';
import { isPaperIdentifierScheme } from './paper-identity';
import { ResourceIdentifiersSchema } from './resource';
import { RESOURCE_KINDS, RESOURCE_PLATFORM_KINDS, ResourceCreatorsSchema } from './resource-kinds';
import { resolveResourceUrl } from './resource-url';

const comparable = (value: string) => cleanText(value.normalize('NFC'));

/** Whether a body opens with its Resource's title as a heading, which the reader already shows. */
function repeatsTitle(first: RootContent | undefined, title: string): first is Heading {
	return first?.type === 'heading' && comparable(toString(first, { includeImageAlt: false })) === comparable(title);
}

/** The body without that heading, unless it is all there is; its Markdown is generated again. */
function bodyWithoutTitle(tree: Root, title: string): { tree: Root; content: string } | null {
	if (!repeatsTitle(tree.children[0], title) || tree.children.length < 2) return null;
	const body: Root = { ...tree, children: tree.children.slice(1) };
	return { tree: body, content: stringifyMarkdown(structuredClone(body)).trim() };
}

/** Remove a duplicate heading only after Core has resolved the resource title. */
function withoutDuplicateResourceTitle(markdown: string, title: string): string {
	const first = parseMarkdown(markdown).children[0];
	if (!repeatsTitle(first, title)) return markdown;
	const end = first.position?.end.offset;
	if (end === undefined) return markdown;
	const body = markdown.slice(end).trimStart();
	return body || markdown;
}

/**
 * The one normalization every adapter output passes through, before any paid enrichment: trims text, fills source
 * hints, resolves date, URLs, and checks the identity invariants the database also enforces.
 */
export function normalizeAcquiredResource(resource: AcquiredResource, hints?: SourceHints) {
	const title = resource.title?.trim() || null;
	const summary = resource.summary?.trim() || hints?.summary?.trim() || null;
	if (RESOURCE_KINDS[resource.kind].titled ? !title : title !== null || summary !== null) {
		throw new TypeError('An untitled kind has no title or summary; every other Resource requires a title');
	}
	const titled = resource.tree && title ? bodyWithoutTitle(resource.tree, title) : null;
	const tree = titled?.tree ?? resource.tree;
	const content = (
		titled?.content ?? (title && !resource.tree ? withoutDuplicateResourceTitle(resource.content, title) : resource.content)
	).trim();
	const kindMetadata = RESOURCE_KINDS[resource.kind].metadata.parse(resource.kindMetadata);
	// A post may be its media alone, such as a photo or GIF without a caption.
	if (!content && !(kindMetadata && 'attachments' in kindMetadata && kindMetadata.attachments.length))
		throw new TypeError('Resolved Resource requires content');
	const source = resource.source.trim();
	if (!source) throw new TypeError('Resolved Resource requires a source name');
	const identifiers = ResourceIdentifiersSchema.parse(resource.resourceIdentifiers);
	if (
		resource.resourcePlatform !== null
			? !(RESOURCE_PLATFORM_KINDS[resource.resourcePlatform] as readonly string[]).includes(resource.kind) ||
				!identifiers.length ||
				identifiers.some(({ scheme }) => scheme !== resource.resourcePlatform)
			: resource.kind === 'paper'
				? !identifiers.length || identifiers.some((identifier) => !isPaperIdentifierScheme(identifier.scheme))
				: identifiers.length > 0
	) {
		throw new TypeError('Resource identifiers do not match its identity');
	}
	if (resource.resourcePlatform === 'youtube' ? !resource.youtube : resource.youtube !== undefined) {
		throw new TypeError('YouTube data requires a YouTube video Resource');
	}
	const resolvedUrl = resolveResourceUrl(resource.url);
	if (resource.url !== null && !resolvedUrl) throw new TypeError('Resource URL must be HTTP(S) without credentials');
	const subject = resolveResourceUrl(resource.subjectUrl);
	if (resource.subjectUrl !== null && !subject) throw new TypeError('Subject URL must be HTTP(S) without credentials');
	const parsedDate = Date.parse(resource.publishedDate ?? '');
	const publishedDate = Number.isNaN(parsedDate) ? (hints?.publishedDate ?? null) : new Date(parsedDate).toISOString();
	// A date in the future is a provider error; the Resource was published by today at the latest.
	const today = new Date().toISOString().slice(0, 10);
	return {
		...resource,
		title,
		summary,
		content,
		...(tree ? { tree } : {}),
		source,
		resourceIdentifiers: identifiers,
		creators: ResourceCreatorsSchema.parse(resource.creators),
		kindMetadata,
		publishedDate: publishedDate && publishedDate.slice(0, 10) > today ? new Date(today).toISOString() : publishedDate,
		url: resolvedUrl?.url ?? null,
		normalizedUrl: resolvedUrl?.normalizedUrl ?? null,
		subject,
	};
}

/** A normalized Resource with the language its original is written in. */
export type NormalizedResource = ReturnType<typeof normalizeAcquiredResource> & Readonly<{ originalLang: string }>;
