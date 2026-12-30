// Pure Resource image selection and Hosted Images URL mapping; Cloudflare I/O lives in image-rehosting.ts.
import type { Image, Nodes, Root } from 'mdast';
import { visit } from 'unist-util-visit';
import type { QuotedPost, ResourceCreator, ResourceKindMetadata } from './resource-kinds.ts';

const PREVIEW_IMAGE_TARGET_WIDTH = 1200;
const WORDPRESS_UPLOAD_PATH = /\/wp-content\/uploads\//i;

/** A body's pictures hosted beyond this many stay where their page keeps them. */
const MAX_BODY_IMAGES = 30;
/** Core keeps a page's muted autoplay loop as an image of the video file, which is no picture to host. */
export const LOOP_VIDEO_PATH = /\.(?:mp4|webm|m4v|mov)$/i;
/** An image's public delivery address: Images' own, or on this machine the one `cf dev` serves its local store from. */
const HOSTED_IMAGE_PATTERN =
	/^(?:https:\/\/imagedelivery\.net\/[a-zA-Z0-9_-]+|http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?\/__cf_local\/imagedelivery)\/([A-Za-z0-9._-]+)\/public$/;

/** The id Images knows a hosted image by, read from its delivery address; null for any other address. */
export function hostedImageId(url: string): string | null {
	return HOSTED_IMAGE_PATTERN.exec(url)?.[1] ?? null;
}

export function isHostedImageUrl(url: string): boolean {
	return hostedImageId(url) !== null;
}

type ResourceImageFields = Readonly<{
	creators: readonly ResourceCreator[];
	kindMetadata: ResourceKindMetadata | null;
	previewImageUrl: string | null;
	previewImageWidth?: number | null;
	previewImageHeight?: number | null;
	tree: Root;
}>;

function bodyImages(tree: Nodes): Image[] {
	const found: Image[] = [];
	visit(tree, 'image', (image) => {
		found.push(image);
	});
	return found;
}

/** A body picture's source as it is hosted by; null for one Core hosts already, a video loop, or an address that is not the web's. */
function bodyImageSource(image: Image): string | null {
	if (isHostedImageUrl(image.url)) return null;
	const url = normalizedResourceImageUrl(image.url);
	return url && !LOOP_VIDEO_PATH.test(new URL(url).pathname) ? url : null;
}

/**
 * Who a hosted image is kept for. Every image has one owner, so it is never shared and goes when its owner does:
 * `creator` is what Images lists an owner's images by, and `prefix` starts their ids.
 */
export type ImageOwner = Readonly<{ creator: string; prefix: string }>;

/** What is drawn from a PDF is named for its bytes, so another PDF read for the same Resource draws its own. */
export function drawnFromPdf(contentHash: string): string {
	return contentHash.slice(0, 16);
}

/** A Resource owns its preview, its attachments and the pictures Core makes for it. */
export function resourceImageOwner(resourceId: string): ImageOwner {
	return { creator: resourceId, prefix: `r-${resourceId}` };
}

/**
 * What a key names owns the images kept for it: an account its avatar. Images refuses to list by a creator holding a
 * colon, so the key is written as in the prefix.
 */
export function keyImageOwner(scheme: string, value: string): ImageOwner {
	const creator = `${scheme}-${value.replace(/[^A-Za-z0-9._-]/g, '_')}`;
	return { creator, prefix: `a-${creator}` };
}

export type HostedResourceImage = Readonly<{
	/** Its owner's `creator`. */
	owner: string;
	deliveryUrl: string;
	height: number | null;
	sourceUrl: string;
	width: number | null;
}>;

/** An external media URL parsed once and moved to https, or null when it is not a public http(s) URL. */
export function externalMediaUrl(rawUrl: string | null | undefined, baseUrl?: string): URL | null {
	const url = rawUrl?.trim() ? URL.parse(rawUrl, baseUrl) : null;
	if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) return null;
	url.protocol = 'https:';
	return url;
}

function positiveInteger(value: string | null): number | null {
	if (!value || !/^\d+$/.test(value)) return null;
	const parsed = Number(value);
	return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

export function normalizedResourceImageUrl(rawUrl: string | null | undefined, baseUrl?: string): string | null {
	const url = externalMediaUrl(rawUrl, baseUrl);
	if (!url) return null;
	const normalized = url.toString();
	if (!WORDPRESS_UPLOAD_PATH.test(url.pathname)) return normalized;
	const width = positiveInteger(url.searchParams.get('w'));
	const resizeWidth = positiveInteger(url.searchParams.get('resize')?.split(',')[0] ?? null);
	if ((width ?? resizeWidth ?? PREVIEW_IMAGE_TARGET_WIDTH) >= PREVIEW_IMAGE_TARGET_WIDTH) return normalized;

	url.searchParams.set('w', String(PREVIEW_IMAGE_TARGET_WIDTH));
	for (const parameter of ['crop', 'h', 'height', 'resize']) url.searchParams.delete(parameter);
	return url.toString();
}

/** An image to host for its owner; an optional one is decoration, dropped when it cannot be hosted. */
export type ResourceImageSource = Readonly<{ url: string; owner: ImageOwner; optional: boolean }>;

/**
 * Every image the Resource `resourceId` references, in a stable order, each for its owner: the Resource's own, its
 * body's pictures among them, and an avatar for its creator's account. A creator without an account has nowhere to keep one. A preview, an avatar or a quoted post's picture that
 * nothing else uses is optional: it is decoration, so a dead one is dropped instead of failing the Resource.
 */
export function resourceImageSources(resource: ResourceImageFields, resourceId: string): ResourceImageSource[] {
	const sources = new Map<string, ResourceImageSource>();
	const add = (candidate: string | null | undefined, owner: ImageOwner, optional = false) => {
		if (candidate === null || candidate === undefined) return;
		const url = normalizedResourceImageUrl(candidate);
		if (!url) throw new TypeError('Resource image source URL is invalid');
		const key = sourceKey(owner.creator, url);
		sources.set(key, { url, owner, optional: optional && (sources.get(key)?.optional ?? true) });
	};
	const own = resourceImageOwner(resourceId);
	const attachments = attachmentUrls(resource.kindMetadata);
	add(attachments[0], own);
	if (resource.previewImageUrl && !isHostedImageUrl(resource.previewImageUrl)) add(resource.previewImageUrl, own, true);
	for (const url of attachments.slice(1)) add(url, own);
	for (const { avatarUrl, account } of resource.creators) if (account) add(avatarUrl, keyImageOwner(account.platform, account.id), true);
	// What a quoted post shows is this Resource's copy, its author's avatar too: the post it quotes is no Resource.
	const quote = quotedPost(resource.kindMetadata);
	add(quote?.creator.avatarUrl, own, true);
	for (const { url } of quote?.attachments ?? []) add(url, own, true);
	// A body's pictures stay readable where their page keeps them, so each is optional, and only the first ones are hosted.
	const pictures = new Set(bodyImages(resource.tree).flatMap((image) => bodyImageSource(image) ?? []));
	for (const url of [...pictures].slice(0, MAX_BODY_IMAGES)) add(url, own, true);
	return [...sources.values()];
}

function sourceKey(creator: string, url: string) {
	return `${creator}\n${url}`;
}

function attachmentUrls(metadata: ResourceKindMetadata | null): string[] {
	return metadata && 'attachments' in metadata ? metadata.attachments.map((item) => item.url) : [];
}

function quotedPost(metadata: ResourceKindMetadata | null): QuotedPost | undefined {
	return metadata && 'quote' in metadata ? metadata.quote : undefined;
}

export type HostedPreview = Readonly<{ previewImageWidth: number | null; previewImageHeight: number | null }>;

/**
 * Substitute Hosted Images URLs for every source of the Resource `resourceId`; a preview or avatar that could not be
 * hosted is dropped. A post's own picture stays where it was published until it is hosted. A body's picture keeps its
 * address, which is what it is, and gains where it is hosted and its size.
 */
export function withHostedImages<T extends ResourceImageFields>(
	resource: T,
	resourceId: string,
	images: readonly HostedResourceImage[],
): T & HostedPreview {
	const bySource = new Map(images.map((image) => [sourceKey(image.owner, image.sourceUrl), image]));
	const hostedFor = (owner: ImageOwner, rawUrl: string) => bySource.get(sourceKey(owner.creator, normalizedResourceImageUrl(rawUrl) ?? ''));
	const hosted = (rawUrl: string) => hostedFor(resourceImageOwner(resourceId), rawUrl);
	const metadata = resource.kindMetadata;
	const hostedQuote = ({ creator: { avatarUrl, ...creator }, ...quote }: QuotedPost): QuotedPost => {
		const avatar = avatarUrl && hosted(avatarUrl)?.deliveryUrl;
		return {
			...quote,
			creator: { ...creator, ...(avatar ? { avatarUrl: avatar } : {}) },
			attachments: quote.attachments.flatMap((attachment) => {
				const image = hosted(attachment.url);
				return image ? [{ ...attachment, url: image.deliveryUrl }] : [];
			}),
		};
	};
	const alreadyHostedPreview = resource.previewImageUrl !== null && isHostedImageUrl(resource.previewImageUrl);
	const preview = resource.previewImageUrl === null || alreadyHostedPreview ? undefined : hosted(resource.previewImageUrl);
	const pictures = new Map<string, ImagePresentation>();
	for (const image of bodyImages(resource.tree)) {
		const copy = hosted(image.url);
		if (copy && bodyImageSource(image)) pictures.set(image.url, presentation(copy.deliveryUrl, copy.width, copy.height));
	}
	// A new tree: the Markdown of the one acquired is already kept by its object.
	const tree = pictures.size ? structuredClone(resource.tree) : resource.tree;
	if (pictures.size) presentBodyImages(tree, pictures);
	return {
		...resource,
		tree,
		creators: resource.creators.map(({ avatarUrl, ...creator }) => {
			const { account } = creator;
			const avatar = avatarUrl === undefined || !account ? undefined : hostedFor(keyImageOwner(account.platform, account.id), avatarUrl);
			return avatar ? { ...creator, avatarUrl: avatar.deliveryUrl } : creator;
		}),
		kindMetadata:
			metadata && 'attachments' in metadata
				? {
						...metadata,
						attachments: metadata.attachments.map((attachment) => ({
							...attachment,
							url: hosted(attachment.url)?.deliveryUrl ?? attachment.url,
						})),
						...(metadata.quote ? { quote: hostedQuote(metadata.quote) } : {}),
					}
				: metadata,
		previewImageUrl: alreadyHostedPreview ? resource.previewImageUrl : (preview?.deliveryUrl ?? null),
		previewImageWidth: alreadyHostedPreview ? (resource.previewImageWidth ?? null) : (preview?.width ?? null),
		previewImageHeight: alreadyHostedPreview ? (resource.previewImageHeight ?? null) : (preview?.height ?? null),
	};
}

/**
 * The Resource before its pictures are hosted: each shows from where it was published. An account's avatar waits, as the
 * account may have a hosted one already.
 */
export function withSourceImages<T extends ResourceImageFields>(resource: T): T & HostedPreview {
	const sized = resource.previewImageUrl !== null && isHostedImageUrl(resource.previewImageUrl);
	return {
		...resource,
		creators: resource.creators.map(({ avatarUrl: _, ...creator }) => creator),
		previewImageWidth: sized ? (resource.previewImageWidth ?? null) : null,
		previewImageHeight: sized ? (resource.previewImageHeight ?? null) : null,
	};
}

/** Where a body's picture is hosted and how large it is: what a reader needs to hold its place before it loads. */
type ImagePresentation = Pick<Image, 'hosted' | 'width' | 'height'>;

function presentation(hosted: string | undefined, width: number | null | undefined, height: number | null | undefined): ImagePresentation {
	return { ...(hosted ? { hosted } : {}), ...(width && height ? { width, height } : {}) };
}

/** What `tree`'s pictures say of where they are hosted and their size, by their address. */
export function bodyImagePresentations(tree: Root): Map<string, ImagePresentation> {
	const pictures = new Map<string, ImagePresentation>();
	for (const image of bodyImages(tree)) {
		const shown = presentation(image.hosted, image.width, image.height);
		if (Object.keys(shown).length) pictures.set(image.url, shown);
	}
	return pictures;
}

/** Gives `tree`'s pictures what `pictures` says of theirs, and says whether any changed. */
export function presentBodyImages(tree: Root, pictures: ReadonlyMap<string, ImagePresentation>): boolean {
	let changed = false;
	for (const image of bodyImages(tree)) {
		const shown = pictures.get(image.url);
		if (!shown || (image.hosted === shown.hosted && image.width === shown.width && image.height === shown.height)) continue;
		for (const field of ['hosted', 'width', 'height'] as const) delete image[field];
		Object.assign(image, shown);
		changed = true;
	}
	return changed;
}
