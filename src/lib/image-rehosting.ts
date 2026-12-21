import { hash } from 'node:crypto';
// Shared media rehosting for every Resource platform; this is not the image Resource kind adapter.
import type { WorkflowStep } from 'cloudflare:workers';
import { NonRetryableError } from 'cloudflare:workflows';
import pLimit from 'p-limit';
import { type HostedResourceImage, type ImageOwner, isHostedImageUrl, type ResourceImageSource } from '../contracts/image-mapping';
import { crawlerUserAgent, errorMessage, fetchOk, readBoundedBytes } from './response';

const REHOST_TIMEOUT_MS = 8_000;
// Hosted Images rejects larger uploads.
const MAX_SOURCE_IMAGE_BYTES = 10 * 1024 * 1024;
const SOURCE_USER_AGENT = crawlerUserAgent('commonplot-media-rehost');
const IMAGE_LIST_PAGE = 100;
/** Pictures of one Resource hosted at once: as many connections as one Worker invocation may have waiting for an answer. */
const REHOST_CONCURRENCY = 6;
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
	const bytes = await readBoundedBytes(response, MAX_SOURCE_IMAGE_BYTES, 'Image');
	if (!bytes.byteLength) throw new Error('missing_body');
	return bytes;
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

async function uploadImage(
	images: ImagesBinding,
	owner: ImageOwner,
	name: string,
	{ bytes, filename, metadata }: ImageUpload,
): Promise<ImageMetadata> {
	const imageId = `${owner.prefix}-${name}`;
	const startedAt = performance.now();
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
	const existing = await hostedImage(images, `${owner.prefix}-${name}`);
	if (existing) return existing;
	return uploadImage(images, owner, name, await load());
}

/**
 * One stored copy per owner and source URL (already normalized by `resourceImageSources`), so acquiring a Resource again
 * reuses its images. A new owner has none, so its image is uploaded without looking for it first.
 */
async function rehostResourceImage(
	images: ImagesBinding,
	{ url: sourceUrl, owner }: ResourceImageSource,
	newOwner: boolean,
): Promise<HostedResourceImage> {
	const name = hash('sha256', sourceUrl, 'hex');
	const load = async () => {
		const bytes = await fetchImageSource(sourceUrl);
		const dimensions = await probeImageDimensions(images, new Blob([bytes]).stream(), sourceUrl);
		const filename = new URL(sourceUrl).pathname.split('/').filter(Boolean).at(-1)?.slice(0, 180) || 'resource-image';
		return { bytes, filename, metadata: { sourceUrl, ...dimensions } };
	};
	const image = newOwner ? await uploadImage(images, owner, name, await load()) : await storedImage(images, owner, name, load);
	return { owner: owner.creator, deliveryUrl: deliveryUrl(image), sourceUrl, ...(await hostedDimensions(images, image, sourceUrl)) };
}

export type HostedPicture = Readonly<{ url: string; width: number | null; height: number | null }>;

function hostedPicture(image: ImageMetadata): HostedPicture {
	const meta = image.meta ?? {};
	return { url: deliveryUrl(image), width: storedDimension(meta.width), height: storedDimension(meta.height) };
}

/** The image `name` kept for `owner`, when it is stored. */
export async function ownedImage(images: ImagesBinding, owner: ImageOwner, name: string): Promise<HostedPicture | null> {
	const image = await hostedImage(images, `${owner.prefix}-${name}`);
	return image && hostedPicture(image);
}

/** An image Core made itself, such as an area cropped from a PDF, as the hosted image `name` of `owner`, stored once. */
export async function hostOwnedImage(
	images: ImagesBinding,
	owner: ImageOwner,
	name: string,
	bytes: Uint8Array,
	filename: string,
	dimensions?: ImageDimensions,
) {
	// A copy: a Node buffer may be a view of a larger pooled one.
	const copy = bytes.slice();
	const image = await uploadImage(images, owner, name, {
		bytes: copy.buffer,
		filename,
		metadata: dimensions ?? (await probeImageDimensions(images, new Blob([copy]).stream(), filename)),
	});
	return hostedPicture(image);
}

/** The images kept for the owner `creator` whose ids start with `prefix`, every page of them. */
async function listOwnedImages(images: ImagesBinding, creator: string, prefix = ''): Promise<ImageMetadata[]> {
	const listed: ImageMetadata[] = [];
	let cursor: string | undefined;
	do {
		const page = await images.hosted.list({ creator, limit: IMAGE_LIST_PAGE, cursor });
		listed.push(...page.images.filter(({ id }) => id.startsWith(prefix)));
		cursor = page.listComplete ? undefined : page.cursor;
	} while (cursor);
	return listed;
}

/** The images of `owner` whose names start with `name`, by name: one listing, however many there are. */
export async function ownedImagesNamed(images: ImagesBinding, owner: ImageOwner, name: string): Promise<Map<string, HostedPicture>> {
	const prefix = `${owner.prefix}-`;
	const listed = await listOwnedImages(images, owner.creator, `${prefix}${name}`);
	return new Map(listed.map((image) => [image.id.slice(prefix.length), hostedPicture(image)]));
}

/** Deletes every image kept for the owner `creator`, and says how many there were. */
export async function deleteOwnedImages(images: ImagesBinding, creator: string): Promise<number> {
	let deleted = 0;
	for (const { id } of await listOwnedImages(images, creator)) if (await images.hosted.image(id).delete()) deleted += 1;
	return deleted;
}

/** Hosts every source. `newResourceId` is the Resource this run makes, if it does: nothing is stored under it yet. */
export async function stageResourceImages(
	env: CoreEnv,
	step: WorkflowStep,
	processingId: string,
	sources: readonly ResourceImageSource[],
	newResourceId: string | null,
): Promise<HostedResourceImage[]> {
	if (sources.length === 0) return [];
	// Step names follow source order, so replay stays deterministic however the pool interleaves.
	const images = await pLimit(REHOST_CONCURRENCY).map(sources, (source, index) =>
		step
			.do(
				`rehost-resource-image-v5-${index}`,
				// An optional image (a preview or avatar) is tried once; nothing waits on it.
				{ retries: { limit: source.optional ? 0 : 3, delay: '5 seconds', backoff: 'exponential' }, timeout: '10 minutes' },
				() => rehostResourceImage(env.IMAGES, source, source.owner.creator === newResourceId),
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
	return images.filter((image) => image !== null);
}
