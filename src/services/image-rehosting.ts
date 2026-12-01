import { hash } from 'node:crypto';
// Shared media rehosting for every Resource platform; this is not the image Resource kind adapter.
import type { WorkflowStep } from 'cloudflare:workers';
import { NonRetryableError } from 'cloudflare:workflows';
import pLimit from 'p-limit';
import {
	type HostedResourceImage,
	type ImageOwner,
	isHostedImageUrl,
	PAPER_PAGE_SIZE,
	type ResourceImageSource,
	resourceImageOwner,
} from '../contracts/image-mapping';
import { crawlerUserAgent, errorMessage, fetchOk, limitByteStream } from './response';

const REHOST_TIMEOUT_MS = 8_000;
// Hosted Images rejects larger uploads.
const MAX_SOURCE_IMAGE_BYTES = 10 * 1024 * 1024;
const SOURCE_USER_AGENT = crawlerUserAgent('commonplot-media-rehost');
const IMAGE_LIST_PAGE = 100;
const NULL_IMAGE_DIMENSIONS = { height: null, width: null } as const;

type ImageDimensions = Readonly<Pick<HostedResourceImage, 'height' | 'width'>>;

async function fetchImageSource(sourceUrl: string): Promise<ArrayBuffer> {
	const response = await fetchOk(sourceUrl, {
		label: 'Image fetch',
		timeoutMs: REHOST_TIMEOUT_MS,
		// A gone or refused image stays gone; only a timeout or rate limit is worth another try.
		permanent: (status) => status >= 400 && status < 500 && status !== 408 && status !== 429,
		headers: { Accept: 'image/*', 'User-Agent': SOURCE_USER_AGENT },
	});
	const contentType = response.headers.get('content-type')?.toLowerCase();
	if (contentType && !contentType.startsWith('image/')) {
		await response.body?.cancel();
		throw new NonRetryableError(`not_an_image: ${contentType}`);
	}
	if (!response.body) throw new Error('missing_body');
	const body = limitByteStream(response.body, MAX_SOURCE_IMAGE_BYTES, () => new Error('too_large'));
	return new Response(body).arrayBuffer();
}

function deliveryUrl(image: ImageMetadata): string {
	const hosted = image.variants.find((variant) => variant.endsWith(`/${image.id}/public`))?.trim();
	if (!hosted || !isHostedImageUrl(hosted)) throw new Error('images_write_invalid: public delivery variant missing');
	return hosted;
}

async function probeImageDimensions(
	images: ImagesBinding,
	body: ReadableStream<Uint8Array> | Promise<ReadableStream<Uint8Array> | null>,
	sourceUrl: string,
): Promise<ImageDimensions> {
	try {
		const input = await body;
		if (!input) return NULL_IMAGE_DIMENSIONS;
		const info = await images.info(input);
		if (
			!('width' in info) ||
			!Number.isSafeInteger(info.width) ||
			!Number.isSafeInteger(info.height) ||
			info.width <= 0 ||
			info.height <= 0
		) {
			return NULL_IMAGE_DIMENSIONS;
		}
		return { height: info.height, width: info.width };
	} catch (error) {
		console.warn({
			tag: 'RESOURCE_IMAGE',
			event: 'dimensions_unavailable',
			source_host: URL.parse(sourceUrl)?.hostname ?? sourceUrl,
			error: errorMessage(error),
		});
		return NULL_IMAGE_DIMENSIONS;
	}
}

function storedDimension(value: unknown): number | null {
	return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

/**
 * Dimensions are kept in the image's metadata at upload. An image stored before that is probed instead:
 * metadata is never updated after upload, since an update can corrupt a Hosted Image's original.
 */
async function hostedDimensions(images: ImagesBinding, image: ImageMetadata, sourceUrl: string): Promise<ImageDimensions> {
	const meta = image.meta ?? {};
	if ('width' in meta && 'height' in meta) return { height: storedDimension(meta.height), width: storedDimension(meta.width) };
	return probeImageDimensions(images, images.hosted.image(image.id).bytes(), sourceUrl);
}

async function hostedImage(images: ImagesBinding, imageId: string): Promise<ImageMetadata | null> {
	try {
		return await images.hosted.image(imageId).details();
	} catch (error) {
		throw new Error(`images_read_error: ${errorMessage(error)}`);
	}
}

type ImageUpload = Readonly<{ bytes: ArrayBuffer; filename: string; metadata?: Record<string, unknown> }>;

/**
 * The image `name` of `owner`, uploaded from `load` only when it is missing. Its id starts with its owner's prefix, a
 * single path segment (the local store reads an id up to its first slash), and `creator` is what lists an owner's images.
 */
async function storedImage(
	images: ImagesBinding,
	owner: ImageOwner,
	name: string,
	load: () => Promise<ImageUpload>,
): Promise<ImageMetadata> {
	const imageId = `${owner.prefix}-${name}`;
	const existing = await hostedImage(images, imageId);
	if (existing) return existing;
	const startedAt = performance.now();
	const { bytes, filename, metadata } = await load();
	try {
		const image = await images.hosted.upload(bytes, { id: imageId, creator: owner.creator, filename, metadata, requireSignedURLs: false });
		console.info({
			tag: 'RESOURCE_IMAGE',
			event: 'original_ready',
			duration_ms: Math.round(performance.now() - startedAt),
			image_id: imageId,
		});
		return image;
	} catch (error) {
		// Another Workflow may have stored the same image first.
		const raced = await hostedImage(images, imageId).catch(() => null);
		if (raced) return raced;
		throw new Error(`images_write_error: ${errorMessage(error)}`);
	}
}

/** One stored page per paper and PDF, so another PDF renders anew; `render` runs only when it is missing. */
export async function hostedPaperPage(images: ImagesBinding, resourceId: string, pdf: string, render: () => Promise<ArrayBuffer>) {
	const image = await storedImage(images, resourceImageOwner(resourceId), hash('sha256', `paper-page-v2:${pdf}`, 'hex'), async () => ({
		bytes: await render(),
		filename: 'paper-page.png',
		metadata: { resourceId, ...PAPER_PAGE_SIZE },
	}));
	return { deliveryUrl: deliveryUrl(image), ...PAPER_PAGE_SIZE };
}

/** One stored copy per owner and source URL (already normalized by `resourceImageSources`), so acquiring a Resource again reuses its images. */
export async function rehostResourceImage(
	images: ImagesBinding,
	{ url: sourceUrl, owner }: ResourceImageSource,
): Promise<HostedResourceImage> {
	const image = await storedImage(images, owner, hash('sha256', sourceUrl, 'hex'), async () => {
		const bytes = await fetchImageSource(sourceUrl);
		const dimensions = await probeImageDimensions(images, new Blob([bytes]).stream(), sourceUrl);
		const filename = new URL(sourceUrl).pathname.split('/').filter(Boolean).at(-1)?.slice(0, 180) || 'resource-image';
		return { bytes, filename, metadata: { sourceUrl, ...dimensions } };
	});
	return { owner: owner.creator, deliveryUrl: deliveryUrl(image), sourceUrl, ...(await hostedDimensions(images, image, sourceUrl)) };
}

/** An image Core made itself, such as a figure cropped from a PDF, as a hosted one of `owner`: stored once by its bytes. */
export async function hostImageBytes(images: ImagesBinding, owner: ImageOwner, bytes: Uint8Array, filename: string) {
	const image = await storedImage(images, owner, hash('sha256', bytes, 'hex'), async () => ({
		// A copy: a Node buffer may be a view of a larger pooled one.
		bytes: bytes.slice().buffer,
		filename,
		metadata: await probeImageDimensions(images, new Blob([bytes.slice()]).stream(), filename),
	}));
	const meta = image.meta ?? {};
	return { url: deliveryUrl(image), width: storedDimension(meta.width), height: storedDimension(meta.height) };
}

/** An image hosted before images had owners: its id is `resource-` and the hash of its source or bytes, shared by all who used it. */
const LEGACY_IMAGE_ADDRESS = /\/(resource-([a-f0-9]{64}))\/public$/;

/** The id of the ownerless image at `url`; null for any other address. */
export function legacyImageId(url: string): string | null {
	return LEGACY_IMAGE_ADDRESS.exec(url)?.[1] ?? null;
}

/**
 * `owner`'s own copy of the ownerless image at `url`, read from Images, so a source that is gone is no loss; null when
 * `url` is not such an image or Images no longer has it. The copy keeps the hash, which is what a site's default card
 * is known by.
 */
export async function copyLegacyImage(images: ImagesBinding, owner: ImageOwner, url: string) {
	const [, legacyId, name] = LEGACY_IMAGE_ADDRESS.exec(url) ?? [];
	if (!legacyId || !name) return null;
	const legacy = await hostedImage(images, legacyId);
	if (!legacy) return null;
	const image = await storedImage(images, owner, name, async () => {
		const bytes = await images.hosted.image(legacyId).bytes();
		if (!bytes) throw new Error(`images_read_error: ${legacyId} has no bytes`);
		return { bytes: await new Response(bytes).arrayBuffer(), filename: legacy.filename ?? 'image', metadata: legacy.meta };
	});
	return deliveryUrl(image);
}

/** Deletes every image kept for the owner `creator`, and says how many there were. */
export async function deleteOwnedImages(images: ImagesBinding, creator: string): Promise<number> {
	let deleted = 0;
	for (;;) {
		// Each page is deleted before the next is listed, so the list is always what remains.
		const page = await images.hosted.list({ creator, limit: IMAGE_LIST_PAGE });
		for (const { id } of page.images) if (await images.hosted.image(id).delete()) deleted += 1;
		if (page.listComplete || !page.images.length) return deleted;
	}
}

export async function stageResourceImages(
	env: CoreEnv,
	step: WorkflowStep,
	processingId: string,
	sources: readonly ResourceImageSource[],
): Promise<HostedResourceImage[]> {
	if (sources.length === 0) return [];
	// Step names follow source order, so replay stays deterministic however the pool interleaves.
	const images = await pLimit(3).map(sources, (source, index) =>
		step
			.do(
				`rehost-resource-image-v5-${index}`,
				// An optional image (a preview or avatar) is tried once; nothing waits on it.
				{ retries: { limit: source.optional ? 0 : 3, delay: '5 seconds', backoff: 'exponential' }, timeout: '10 minutes' },
				() => rehostResourceImage(env.IMAGES, source),
			)
			.catch((error: unknown) => {
				if (!source.optional) throw error;
				console.warn({
					tag: 'RESOURCE_IMAGE',
					event: 'optional_image_skipped',
					processing_id: processingId,
					source_host: new URL(source.url).hostname,
					error: errorMessage(error),
				});
				return null;
			}),
	);
	const ready = images.filter((image) => image !== null);
	console.info({ tag: 'RESOURCE_IMAGE', event: 'eager_rehost_completed', processing_id: processingId, ready: ready.length });
	return ready;
}
