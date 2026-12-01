// Pure Resource image selection and Hosted Images URL mapping; Cloudflare I/O lives in image-rehosting.ts.
import type { ResourceCreator, ResourceKindMetadata } from './resource-kinds.ts';

const PREVIEW_IMAGE_TARGET_WIDTH = 1200;
const WORDPRESS_UPLOAD_PATH = /\/wp-content\/uploads\//i;

type ResourceImageFields = Readonly<{
	creators: readonly ResourceCreator[];
	kindMetadata: ResourceKindMetadata | null;
	previewImageUrl: string | null;
}>;

/**
 * Who a hosted image is kept for. Every image has one owner, so it is never shared and goes when its owner does:
 * `creator` is what Images lists an owner's images by, and `prefix` starts their ids.
 */
export type ImageOwner = Readonly<{ creator: string; prefix: string }>;

/** A Resource owns its preview, its attachments and the pictures Core makes for it. */
export function resourceImageOwner(resourceId: string): ImageOwner {
	return { creator: resourceId, prefix: `r-${resourceId}` };
}

/** What a key names owns the images kept for it: an account its avatar, a paper's arXiv id the figures cut from its PDF. */
export function keyImageOwner(scheme: string, value: string): ImageOwner {
	return { creator: `${scheme}:${value}`, prefix: `a-${scheme}-${value.replace(/[^A-Za-z0-9._-]/g, '_')}` };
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
 * Every image the Resource `resourceId` references, in a stable order, each for its owner: the Resource's own, and an
 * avatar for its creator's account. A creator without an account has nowhere to keep one. A preview or avatar that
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
	add(resource.previewImageUrl, own, true);
	for (const url of attachments.slice(1)) add(url, own);
	for (const { avatarUrl, account } of resource.creators) if (account) add(avatarUrl, keyImageOwner(account.platform, account.id), true);
	return [...sources.values()];
}

function sourceKey(creator: string, url: string) {
	return `${creator}\n${url}`;
}

function attachmentUrls(metadata: ResourceKindMetadata | null): string[] {
	return metadata && 'attachments' in metadata ? metadata.attachments.map((item) => item.url) : [];
}

export type HostedPreview = Readonly<{ previewImageWidth: number | null; previewImageHeight: number | null }>;

/** Substitute Hosted Images URLs for every source of the Resource `resourceId`; a preview or avatar that could not be hosted is dropped. */
export function withHostedImages<T extends ResourceImageFields>(
	resource: T,
	resourceId: string,
	images: readonly HostedResourceImage[],
): T & HostedPreview {
	const bySource = new Map(images.map((image) => [sourceKey(image.owner, image.sourceUrl), image]));
	const hostedFor = (owner: ImageOwner, rawUrl: string) => bySource.get(sourceKey(owner.creator, normalizedResourceImageUrl(rawUrl) ?? ''));
	const hosted = (rawUrl: string) => hostedFor(resourceImageOwner(resourceId), rawUrl);
	const required = (rawUrl: string) => {
		const image = hosted(rawUrl);
		if (!image) throw new TypeError('Resource image was not hosted');
		return image.deliveryUrl;
	};
	const metadata = resource.kindMetadata;
	const preview = resource.previewImageUrl === null ? undefined : hosted(resource.previewImageUrl);
	return {
		...resource,
		creators: resource.creators.map(({ avatarUrl, ...creator }) => {
			const { account } = creator;
			const avatar = avatarUrl === undefined || !account ? undefined : hostedFor(keyImageOwner(account.platform, account.id), avatarUrl);
			return avatar ? { ...creator, avatarUrl: avatar.deliveryUrl } : creator;
		}),
		kindMetadata:
			metadata && 'attachments' in metadata
				? { ...metadata, attachments: metadata.attachments.map((attachment) => ({ ...attachment, url: required(attachment.url) })) }
				: metadata,
		previewImageUrl: preview?.deliveryUrl ?? null,
		previewImageWidth: preview?.width ?? null,
		previewImageHeight: preview?.height ?? null,
	};
}

/** A paper card's image: about the top half of a first page, large enough for a card on a dense screen. */
export const PAPER_PAGE_SIZE = { width: 640, height: 414 } as const;
