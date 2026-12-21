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
						WHERE key LIKE 'blobs/%' AND status <> 'deleting' ORDER BY id LIMIT ${PAGE_SIZE}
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

		// An upload old Core finished after the database migration reads its own file, as the migration made every other.
		const linkedUploads = await step.do('link-uploaded-pdfs', PAGE_STEP, async () => {
			const { rowCount } = await withCoreDb(this.env, (db) =>
				db.execute(sql`
					UPDATE resources SET pdf_object_id = stored_object_id
					WHERE stored_object_id IS NOT NULL AND pdf_object_id IS NULL AND file_type = ${PDF_MIME}
				`),
			);
			return rowCount ?? 0;
		});

		let papers = 0;
		let missingPapers = 0;
		let cursor: string | null = null;
		for (let page = 0; ; page++) {
			const moved: { count: number; missing: number; cursor: string | null } = await step.do(`move-papers-${page}`, PAGE_STEP, async () => {
				// A stored object whose copy was cut short is never read: it stays pending and is swept like any other.
				const { rows } = await withCoreDb(this.env, (db) =>
					db.execute<{ id: string; pdfHash: string }>(sql`
							SELECT id::text, pdf_hash AS "pdfHash" FROM resources
							WHERE pdf_hash IS NOT NULL AND pdf_object_id IS NULL
							  AND (${cursor}::uuid IS NULL OR id > ${cursor}::uuid)
							ORDER BY id LIMIT ${PAGE_SIZE}
						`),
				);
				let missing = 0;
				for (const { id, pdfHash } of rows) {
					const legacy = await this.env.R2.head(legacyKey(pdfHash));
					if (!legacy) {
						missing++;
						continue;
					}
					const objectId = await beginPaperPdf(this.env, pdfHash, legacy.size);
					await copyLegacyObject(this.env, objectId, pdfHash);
					await publishPaperPdf(this.env, objectId, id);
				}
				return { count: rows.length, missing, cursor: rows.at(-1)?.id ?? null };
			});
			papers += moved.count - moved.missing;
			missingPapers += moved.missing;
			if (moved.count < PAGE_SIZE) break;
			cursor = moved.cursor;
		}
		console.info({ tag: 'STORAGE', event: 'objects_migrated', objects, missingObjects, linkedUploads, papers, missingPapers });
		return { objects, missingObjects, linkedUploads, papers, missingPapers };
	}
}

/** A pending stored object for a PDF a Resource read by its hash, no Resource's yet. */
async function beginPaperPdf(env: CoreEnv, contentHash: string, byteSize: number) {
	const id = crypto.randomUUID();
	await withCoreDb(env, (db) =>
		db.execute(sql`
			INSERT INTO stored_objects (id, user_id, key, origin, status, file_name, media_type, byte_size, content_hash)
			VALUES (${id}::uuid, NULL, ${objectKey(id)}, 'fetched', 'pending', NULL, ${PDF_MIME}, ${byteSize}, ${contentHash})
		`),
	);
	return id;
}

/** The copied PDF becomes the Resource's, unless it gained one meanwhile: then the copy is let go. */
async function publishPaperPdf(env: CoreEnv, objectId: string, resourceId: string) {
	await withCoreDb(env, (db) =>
		db.transaction(async (tx) => {
			const { rowCount } = await tx.execute(
				sql`UPDATE resources SET pdf_object_id = ${objectId}::uuid WHERE id = ${resourceId}::uuid AND pdf_object_id IS NULL`,
			);
			await tx.execute(sql`
				UPDATE stored_objects SET status = ${rowCount ? 'ready' : 'deleting'}, updated_at = NOW()
				WHERE id = ${objectId}::uuid AND status = 'pending'
			`);
		}),
	);
}
