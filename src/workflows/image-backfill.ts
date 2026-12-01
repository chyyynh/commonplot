import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import pLimit from 'p-limit';
import {
	bodyImagePresentations,
	bodyImageUrls,
	keyImageOwner,
	resourceImageOwner,
	resourceImageSources,
	withHostedImages,
} from '../contracts/image-mapping';
import { copyLegacyImage, legacyImageId, rehostResourceImage } from '../services/image-rehosting';
import { errorMessage } from '../services/response';
import { withCoreDb } from '../store/db';
import {
	loadImageBackfillPage,
	loadLegacyAvatars,
	referencedLegacyAvatars,
	referencedLegacyDocumentImages,
	referencedLegacyImages,
	relocateStoredBodyImages,
	writeBackfilledAvatar,
	writeBackfilledImages,
} from '../store/image-backfill';

/** Few Resources a step: each may fetch thirty pictures from its page's site. */
const RESOURCE_PAGE = 5;
const AVATAR_PAGE = 20;
const PAGE_STEP = { retries: { limit: 3, delay: '20 seconds', backoff: 'exponential' }, timeout: '15 minutes' } as const;

/**
 * An optional id range `(after, through]`, and `limit`, the Resources a trial run stops after. Several runs split the
 * Resources by range; the accounts are one list, so one run alone walks them, the one given `avatars`.
 */
export type ImageBackfillParams = { after?: string; through?: string; limit?: number; avatars?: boolean };
type Counts = { resources: number; copied: number; hosted: number; unhosted: number; figures: number };

/**
 * Gives every stored Resource, in id order, and then every account its own images, as one acquired today has: a copy
 * of each ownerless preview, attachment and avatar, read from Images, and its body's pictures hosted from their page.
 * Nothing of this is text, so no card or translation is made again; a picture its site no longer serves stays as it was.
 */
export class ImageBackfillWorkflow extends WorkflowEntrypoint<CoreEnv, ImageBackfillParams> {
	async run(event: WorkflowEvent<ImageBackfillParams>, step: WorkflowStep) {
		const { through = null, limit = Infinity } = event.payload;
		const total: Counts = { resources: 0, copied: 0, hosted: 0, unhosted: 0, figures: 0 };
		let cursor = event.payload.after ?? null;
		for (let page = 0; !event.payload.avatars && total.resources < limit; page++) {
			const done: Counts & { cursor: string | null } = await step.do(`resources-${page}`, PAGE_STEP, () => this.resources(cursor, through));
			if (!done.cursor) break;
			cursor = done.cursor;
			for (const key of ['resources', 'copied', 'hosted', 'unhosted', 'figures'] as const) total[key] += done[key];
		}
		let avatars = 0;
		for (let page = 0, after: string | null = null; event.payload.avatars; page++) {
			const done: { cursor: string | null; copied: number } = await step.do(`avatars-${page}`, PAGE_STEP, () => this.avatars(after));
			if (!done.cursor) break;
			after = done.cursor;
			avatars += done.copied;
		}
		const result = { ...total, avatars, cursor };
		console.info({ tag: 'IMAGE_BACKFILL', event: 'completed', ...result });
		return result;
	}

	private async resources(after: string | null, through: string | null): Promise<Counts & { cursor: string | null }> {
		const page = await withCoreDb(this.env, (db) => loadImageBackfillPage(db, after, through, RESOURCE_PAGE));
		const counts: Counts = { resources: page.length, copied: 0, hosted: 0, unhosted: 0, figures: 0 };
		for (const resource of page) {
			const owner = resourceImageOwner(resource.id);
			const attachments = resource.kindMetadata && 'attachments' in resource.kindMetadata ? resource.kindMetadata.attachments : [];
			const moved = new Map<string, string>();
			for (const url of [resource.preview, ...attachments.map((attachment) => attachment.url)]) {
				if (!url || !legacyImageId(url) || moved.has(url)) continue;
				const copy = await copyLegacyImage(this.env.IMAGES, owner, url);
				if (copy) moved.set(url, copy);
			}
			// The body's pictures alone: what else the Resource shows already has an address of its own.
			const body = resource.tree ? { creators: [], kindMetadata: null, previewImageUrl: null, tree: resource.tree } : null;
			const sources = body ? resourceImageSources(body, resource.id) : [];
			const images = await pLimit(3).map(sources, (source) =>
				rehostResourceImage(this.env.IMAGES, source).catch((error: unknown) => {
					console.warn({ tag: 'IMAGE_BACKFILL', event: 'picture_unhosted', resource_id: resource.id, error: errorMessage(error) });
					return null;
				}),
			);
			const hosted = images.filter((image) => image !== null);
			const pictures = body ? bodyImagePresentations(withHostedImages(body, resource.id, hosted).tree) : new Map();
			await withCoreDb(this.env, (db) => writeBackfilledImages(db, resource.id, moved, pictures));
			counts.figures += await this.figures(resource);
			counts.copied += moved.size;
			counts.hosted += hosted.length;
			counts.unhosted += sources.length - hosted.length;
		}
		console.info({ tag: 'IMAGE_BACKFILL', event: 'resources', after, ...counts });
		return { ...counts, cursor: page.at(-1)?.id ?? null };
	}

	/**
	 * A figure Core cut from a paper's PDF has no source: its address in the body is the image itself. Each ownerless
	 * one is copied for whoever a paper acquired today keeps them for, its arXiv id, or else the Resource, and the body
	 * moves to the copies.
	 */
	private async figures(resource: Awaited<ReturnType<typeof loadImageBackfillPage>>[number]): Promise<number> {
		const { id, tree, textHash, arxivId } = resource;
		const ownerless = tree && textHash ? [...new Set(bodyImageUrls(tree).filter((url) => legacyImageId(url)))] : [];
		if (!ownerless.length || !textHash) return 0;
		const owner = arxivId ? keyImageOwner('arxiv', arxivId) : resourceImageOwner(id);
		const moved = new Map<string, string>();
		for (const url of ownerless) {
			const copy = await copyLegacyImage(this.env.IMAGES, owner, url);
			if (copy) moved.set(url, copy);
		}
		if (!moved.size) return 0;
		return (await withCoreDb(this.env, (db) => relocateStoredBodyImages(db, id, textHash, moved))) ? moved.size : 0;
	}

	private async avatars(after: string | null) {
		const page = await withCoreDb(this.env, (db) => loadLegacyAvatars(db, after, AVATAR_PAGE));
		let copied = 0;
		for (const { scheme, value, avatarUrl } of page) {
			const copy = await copyLegacyImage(this.env.IMAGES, keyImageOwner(scheme, value), avatarUrl);
			if (!copy) continue;
			await withCoreDb(this.env, (db) => writeBackfilledAvatar(db, scheme, value, avatarUrl, copy));
			copied += 1;
		}
		console.info({ tag: 'IMAGE_BACKFILL', event: 'avatars', after, accounts: page.length, copied });
		return { cursor: page.at(-1)?.key ?? null, copied };
	}
}

const REFERENCE_PAGE = 200;
/** As many as a step may delete within its subrequests: one to list them and one for each. */
const LIST_PAGE = 500;
const DELETE_CONCURRENCY = 8;
/** More ownerless images still shown than this, and the backfill has not run: nothing is deleted. */
const MAX_REFERENCED = 5000;

/** `dryRun` counts what would go and deletes nothing; it is the default, and a deletion cannot be undone. */
export type LegacyImagePurgeParams = { dryRun?: boolean };

/**
 * Deletes the ownerless images nothing shows any more, after the backfill gave every Resource and account its own.
 * It first reads every place an image is shown, people's documents among them, and keeps what it finds there, such as
 * a figure Core cut from a PDF, whose address is in a paper's text. An image hosted while it runs has an owner and is never listed.
 */
export class LegacyImagePurgeWorkflow extends WorkflowEntrypoint<CoreEnv, LegacyImagePurgeParams> {
	async run(event: WorkflowEvent<LegacyImagePurgeParams>, step: WorkflowStep) {
		const dryRun = event.payload.dryRun !== false;
		const kept = new Set(await step.do('shown-avatars', PAGE_STEP, () => withCoreDb(this.env, referencedLegacyAvatars)));
		for (const id of await step.do('shown-documents', PAGE_STEP, () => withCoreDb(this.env, referencedLegacyDocumentImages))) kept.add(id);
		for (let page = 0, after: string | null = null; ; page++) {
			const shown: { cursor: string | null; ids: string[] } = await step.do(`shown-${page}`, PAGE_STEP, () =>
				withCoreDb(this.env, (db) => referencedLegacyImages(db, after, REFERENCE_PAGE)),
			);
			for (const id of shown.ids) kept.add(id);
			if (!shown.cursor) break;
			after = shown.cursor;
		}
		if (kept.size > MAX_REFERENCED) throw new Error(`${kept.size} ownerless images are still shown: run the image backfill first`);
		const counts = { listed: 0, kept: 0, deleted: 0 };
		for (let page = 0, cursor: string | undefined; ; page++) {
			const done: typeof counts & { next?: string } = await step.do(`purge-${page}`, PAGE_STEP, async () => {
				const list = await this.env.IMAGES.hosted.list({ limit: LIST_PAGE, sortOrder: 'asc', ...(cursor ? { cursor } : {}) });
				// An owned image names its owner; Web's account avatars are not `resource-`.
				const ownerless = list.images.filter((image) => !image.creator && /^resource-[a-f0-9]{64}$/.test(image.id));
				const unshown = ownerless.filter((image) => !kept.has(image.id));
				const gone = dryRun
					? unshown.map(() => true)
					: await pLimit(DELETE_CONCURRENCY).map(unshown, (image) => this.env.IMAGES.hosted.image(image.id).delete());
				const page = { listed: ownerless.length, kept: ownerless.length - unshown.length, deleted: gone.filter(Boolean).length };
				return { ...page, ...(list.listComplete || !list.cursor ? {} : { next: list.cursor }) };
			});
			for (const key of ['listed', 'kept', 'deleted'] as const) counts[key] += done[key];
			if (!done.next) break;
			cursor = done.next;
		}
		const result = { dryRun, shown: kept.size, ...counts };
		console.info({ tag: 'IMAGE_BACKFILL', event: 'purged', ...result });
		return result;
	}
}
