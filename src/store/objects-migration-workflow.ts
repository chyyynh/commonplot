import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import { sql } from 'drizzle-orm';
import { objectKey, PDF_MIME, structuredPdfDocumentKey } from '../contracts/storage-keys';
import { withCoreDb } from './db';

/** Where bytes were kept by their SHA-256 before every file was kept under its stored object's id. */
const legacyKey = (contentHash: string) => `blobs/${contentHash}`;
const legacyOcrKey = (contentHash: string) => `${legacyKey(contentHash)}.structured-document.json`;

/** Stored objects, then papers, moved a page per step: one page reads and writes at most this many PDFs of 25 MB. */
const PAGE_SIZE = 10;
const PAGE_STEP = { retries: { limit: 5, delay: '10 seconds', backoff: 'exponential' }, timeout: '5 minutes' } as const;

/** Copies `from` to `to` with its metadata, unless `to` is there; false when `from` is not. */
async function copyObject(env: CoreEnv, from: string, to: string): Promise<boolean> {
	if (await env.R2.head(to)) return true;
	const source = await env.R2.get(from);
	if (!source) return false;
	await env.R2.put(to, await source.arrayBuffer(), { httpMetadata: source.httpMetadata, customMetadata: source.customMetadata });
	return true;
}

/** A stored object's bytes and parsed document, copied from where its content hash kept them to its own key. */
async function copyLegacyObject(env: CoreEnv, id: string, contentHash: string): Promise<boolean> {
	const copied = await copyObject(env, legacyKey(contentHash), objectKey(id));
	if (copied) await copyObject(env, legacyOcrKey(contentHash), structuredPdfDocumentKey(id));
	return copied;
}

/**
 * Moves what was kept by content hash under `blobs/` to the stored object that owns it, once, by hand
 * (`wrangler workflows trigger newsence-stored-objects-migration`). Every stored object is copied to `objects/<id>`; every
 * Resource that read a PDF by its hash gets a stored object of its own. Run again, it finds nothing left to move. The
 * `blobs/` objects and the pictures kept for `pdf:<hash>` stay until they are deleted by hand, after every PDF Resource
 * is resynced.
 */
export class StoredObjectsMigrationWorkflow extends WorkflowEntrypoint<CoreEnv> {
	async run(_event: WorkflowEvent<unknown>, step: WorkflowStep) {
		let objects = 0;
		let missingObjects = 0;
		for (let page = 0; ; page++) {
			const moved = await step.do(`move-objects-${page}`, PAGE_STEP, async () => {
				const { rows } = await withCoreDb(this.env, (db) =>
					db.execute<{ id: string; contentHash: string }>(sql`
						SELECT id::text, content_hash AS "contentHash" FROM stored_objects
						WHERE key LIKE 'blobs/%' ORDER BY id LIMIT ${PAGE_SIZE}
					`),
				);
				let missing = 0;
				for (const { id, contentHash } of rows) {
					if (!(await copyLegacyObject(this.env, id, contentHash))) missing++;
					await withCoreDb(this.env, (db) => db.execute(sql`UPDATE stored_objects SET key = ${objectKey(id)} WHERE id = ${id}::uuid`));
				}
				return { count: rows.length, missing };
			});
			objects += moved.count;
			missingObjects += moved.missing;
			if (moved.count < PAGE_SIZE) break;
		}

		let papers = 0;
		let missingPapers = 0;
		let cursor: string | null = null;
		for (let page = 0; ; page++) {
			const moved: { count: number; missing: number; cursor: string | null } = await step.do(`move-papers-${page}`, PAGE_STEP, async () => {
				// A Resource whose stored object was recorded but not yet filled is picked up again.
				const { rows } = await withCoreDb(this.env, (db) =>
					db.execute<{ id: string; pdfHash: string; pdfObjectId: string | null }>(sql`
							SELECT resource.id::text, resource.pdf_hash AS "pdfHash", resource.pdf_object_id::text AS "pdfObjectId"
							FROM resources resource
							LEFT JOIN stored_objects pdf ON pdf.id = resource.pdf_object_id
							WHERE resource.pdf_hash IS NOT NULL
							  AND (resource.pdf_object_id IS NULL OR (pdf.origin = 'fetched' AND pdf.status = 'pending'))
							  AND (${cursor}::uuid IS NULL OR resource.id > ${cursor}::uuid)
							ORDER BY resource.id LIMIT ${PAGE_SIZE}
						`),
				);
				let missing = 0;
				for (const { id, pdfHash, pdfObjectId } of rows) {
					const legacy = await this.env.R2.head(legacyKey(pdfHash));
					if (!legacy) {
						missing++;
						continue;
					}
					const objectId = pdfObjectId ?? (await recordPaperPdf(this.env, id, pdfHash, legacy.size));
					if (!objectId) continue;
					await copyLegacyObject(this.env, objectId, pdfHash);
					await withCoreDb(this.env, (db) =>
						db.execute(
							sql`UPDATE stored_objects SET status = 'ready', updated_at = NOW() WHERE id = ${objectId}::uuid AND status = 'pending'`,
						),
					);
				}
				return { count: rows.length, missing, cursor: rows.at(-1)?.id ?? null };
			});
			papers += moved.count - moved.missing;
			missingPapers += moved.missing;
			if (moved.count < PAGE_SIZE) break;
			cursor = moved.cursor;
		}
		console.info({ tag: 'STORAGE', event: 'objects_migrated', objects, missingObjects, papers, missingPapers });
		return { objects, missingObjects, papers, missingPapers };
	}
}

/** A pending stored object for the PDF a Resource read by its hash, and the Resource reading it; null if it gained one meanwhile. */
async function recordPaperPdf(env: CoreEnv, resourceId: string, contentHash: string, byteSize: number) {
	const id = crypto.randomUUID();
	return withCoreDb(env, (db) =>
		db.transaction(async (tx) => {
			await tx.execute(sql`
				INSERT INTO stored_objects (id, user_id, key, origin, status, file_name, media_type, byte_size, content_hash)
				VALUES (${id}::uuid, NULL, ${objectKey(id)}, 'fetched', 'pending', NULL, ${PDF_MIME}, ${byteSize}, ${contentHash})
			`);
			const { rowCount } = await tx.execute(
				sql`UPDATE resources SET pdf_object_id = ${id}::uuid WHERE id = ${resourceId}::uuid AND pdf_object_id IS NULL`,
			);
			if (!rowCount) {
				await tx.execute(sql`DELETE FROM stored_objects WHERE id = ${id}::uuid`);
				return null;
			}
			return id;
		}),
	);
}
