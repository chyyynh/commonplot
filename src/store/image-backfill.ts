import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Root } from 'mdast';
import { presentBodyImages, relocateBodyImages } from '../contracts/image-mapping';
import { stringifyMarkdown } from '../contracts/markdown';
import type { ResourceKindMetadata } from '../contracts/resource-kinds';
import { carryImagesToTranslations } from './resources';

/** How an ownerless image's address reads inside stored text. */
const LEGACY_ID_SQL = sql`'resource-[a-f0-9]{64}'`;

type Pictures = Parameters<typeof presentBodyImages>[1];

/** The next Resources after `after`, in id order, with the images each one shows. */
export async function loadImageBackfillPage(db: NodePgDatabase, after: string | null, through: string | null, limit: number) {
	const { rows } = await db.execute<{
		id: string;
		preview: string | null;
		kindMetadata: ResourceKindMetadata | null;
		tree: Root | null;
		textHash: string | null;
		arxivId: string | null;
	}>(sql`
		SELECT resource.id::text, resource.og_image_url AS preview, resource.kind_metadata AS "kindMetadata", resource.text_hash AS "textHash",
		       (SELECT key.value FROM resource_keys key WHERE key.resource_id = resource.id AND key.scheme = 'arxiv' LIMIT 1) AS "arxivId",
		       (SELECT body.tree FROM resource_content body WHERE body.resource_id = resource.id) AS tree
		FROM resources resource
		WHERE (${after}::uuid IS NULL OR resource.id > ${after}::uuid) AND (${through}::uuid IS NULL OR resource.id <= ${through}::uuid)
		ORDER BY resource.id
		LIMIT ${limit}
	`);
	return rows;
}

/**
 * Points a Resource at its own copies: `moved` names each ownerless address's replacement, and `pictures` what its
 * body's pictures now say. The row is read again under its lock, so a Resource written meanwhile keeps what it was
 * given and only an address still the old one is replaced. None of this is text: its hash and its cards stay.
 */
export async function writeBackfilledImages(
	db: NodePgDatabase,
	resourceId: string,
	moved: ReadonlyMap<string, string>,
	pictures: Pictures,
) {
	if (!moved.size && !pictures.size) return;
	await db.transaction(async (tx) => {
		const { rows } = await tx.execute<{ preview: string | null; kindMetadata: ResourceKindMetadata | null }>(sql`
			SELECT og_image_url AS preview, kind_metadata AS "kindMetadata" FROM resources WHERE id = ${resourceId}::uuid FOR UPDATE
		`);
		const stored = rows[0];
		if (!stored) return;
		const preview = stored.preview === null ? undefined : moved.get(stored.preview);
		if (preview) await tx.execute(sql`UPDATE resources SET og_image_url = ${preview} WHERE id = ${resourceId}::uuid`);
		const metadata = stored.kindMetadata;
		if (metadata && 'attachments' in metadata && metadata.attachments.some((attachment) => moved.has(attachment.url)))
			await tx.execute(sql`
				UPDATE resources SET kind_metadata = ${JSON.stringify({
					...metadata,
					attachments: metadata.attachments.map((attachment) => ({ ...attachment, url: moved.get(attachment.url) ?? attachment.url })),
				})}::jsonb
				WHERE id = ${resourceId}::uuid
			`);
		if (!pictures.size) return;
		const body = await tx.execute<{ tree: Root }>(
			sql`SELECT tree FROM resource_content WHERE resource_id = ${resourceId}::uuid FOR UPDATE`,
		);
		const tree = body.rows[0]?.tree;
		if (!tree) return;
		if (presentBodyImages(tree, pictures))
			await tx.execute(sql`UPDATE resource_content SET tree = ${JSON.stringify(tree)}::jsonb WHERE resource_id = ${resourceId}::uuid`);
		await carryImagesToTranslations(tx, resourceId, tree);
	});
}

/**
 * Moves the pictures of a body whose own address is an ownerless image, a figure Core cut from a PDF, to the copies
 * `moved` names, in the original and its translations. A picture's address is part of the text, so the text's hash
 * changes with it; what was derived from the text read nothing of a picture's address and now names the new hash,
 * so no card or translation is made again. False when the original changed since `textHash`.
 */
export async function relocateStoredBodyImages(
	db: NodePgDatabase,
	resourceId: string,
	textHash: string,
	moved: ReadonlyMap<string, string>,
) {
	return db.transaction(async (tx) => {
		const stored = await tx.execute<{ textHash: string | null }>(
			sql`SELECT text_hash AS "textHash" FROM resources WHERE id = ${resourceId}::uuid FOR UPDATE`,
		);
		if (stored.rows[0]?.textHash !== textHash) return false;
		const body = await tx.execute<{ tree: Root }>(
			sql`SELECT tree FROM resource_content WHERE resource_id = ${resourceId}::uuid FOR UPDATE`,
		);
		const tree = body.rows[0]?.tree;
		if (!tree || !relocateBodyImages(tree, moved)) return false;
		const content = stringifyMarkdown(tree);
		await tx.execute(sql`
			UPDATE resource_content SET (tree, characters) = (${JSON.stringify(tree)}::jsonb, char_length(${content}::text))
			WHERE resource_id = ${resourceId}::uuid
		`);
		await tx.execute(sql`
			UPDATE resources SET text_hash = MD5(jsonb_build_array(original_lang, title, ${content}::text)::text) WHERE id = ${resourceId}::uuid
		`);
		await tx.execute(sql`
			UPDATE resource_derivations derivation SET input_hash = resource.text_hash
			FROM resources resource
			WHERE resource.id = ${resourceId}::uuid AND derivation.resource_id = resource.id AND derivation.input_hash = ${textHash}
		`);
		const translations = await tx.execute<{ lang: string; tree: Root }>(sql`
			SELECT lang, tree FROM resource_derivations
			WHERE resource_id = ${resourceId}::uuid AND kind = 'translation' AND tree IS NOT NULL
		`);
		for (const translation of translations.rows) {
			if (!relocateBodyImages(translation.tree, moved)) continue;
			await tx.execute(sql`
				UPDATE resource_derivations SET tree = ${JSON.stringify(translation.tree)}::jsonb
				WHERE resource_id = ${resourceId}::uuid AND kind = 'translation' AND lang = ${translation.lang}
			`);
		}
		return true;
	});
}

/** The next accounts after `after` whose avatar is an ownerless image. */
export async function loadLegacyAvatars(db: NodePgDatabase, after: string | null, limit: number) {
	const { rows } = await db.execute<{ scheme: string; value: string; avatarUrl: string; key: string }>(sql`
		SELECT scheme, value, profile->>'avatarUrl' AS "avatarUrl", scheme || ':' || value AS key
		FROM entity_keys
		WHERE profile->>'avatarUrl' ~ ('/' || ${LEGACY_ID_SQL} || '/public$') AND (${after}::text IS NULL OR scheme || ':' || value > ${after})
		ORDER BY scheme || ':' || value
		LIMIT ${limit}
	`);
	return rows;
}

/** Gives an account its own avatar, unless a newer one arrived meanwhile. */
export async function writeBackfilledAvatar(db: NodePgDatabase, scheme: string, value: string, from: string, to: string) {
	await db.execute(sql`
		UPDATE entity_keys SET profile = jsonb_set(profile, '{avatarUrl}', to_jsonb(${to}::text))
		WHERE scheme = ${scheme} AND value = ${value} AND profile->>'avatarUrl' = ${from}
	`);
}

/**
 * The ownerless images the next Resources after `after` still show anywhere: as a preview, an attachment, or in a body
 * or a translation, where a figure Core cut from a PDF keeps its first address. `cursor` is null after the last page.
 */
export async function referencedLegacyImages(db: NodePgDatabase, after: string | null, limit: number) {
	const { rows } = await db.execute<{ cursor: string | null; ids: string[] }>(sql`
		WITH page AS (
			SELECT id, og_image_url, kind_metadata FROM resources WHERE ${after}::uuid IS NULL OR id > ${after}::uuid ORDER BY id LIMIT ${limit}
		), shown AS (
			SELECT COALESCE(page.og_image_url, '') || ' ' || COALESCE(page.kind_metadata::text, '') AS text FROM page
			UNION ALL SELECT body.tree::text FROM resource_content body JOIN page ON page.id = body.resource_id
			UNION ALL SELECT derived.tree::text FROM resource_derivations derived JOIN page ON page.id = derived.resource_id WHERE derived.tree IS NOT NULL
		)
		SELECT (SELECT max(id::text) FROM page) AS cursor,
		       COALESCE((SELECT array_agg(DISTINCT found[1]) FROM shown, regexp_matches(shown.text, ${LEGACY_ID_SQL}, 'g') found), '{}') AS ids
	`);
	return { cursor: rows[0]?.cursor ?? null, ids: rows[0]?.ids ?? [] };
}

/** The ownerless images accounts still show as avatars. */
export async function referencedLegacyAvatars(db: NodePgDatabase) {
	const { rows } = await db.execute<{ id: string }>(sql`
		SELECT DISTINCT substring(profile->>'avatarUrl' from ${LEGACY_ID_SQL}) AS id FROM entity_keys
		WHERE profile->>'avatarUrl' ~ ${LEGACY_ID_SQL}
	`);
	return rows.map(({ id }) => id);
}

/** The ownerless images people's documents still show: a document may hold a picture copied from a Resource. */
export async function referencedLegacyDocumentImages(db: NodePgDatabase) {
	const { rows } = await db.execute<{ id: string }>(sql`
		SELECT DISTINCT found[1] AS id FROM user_documents document, regexp_matches(document.content::text, ${LEGACY_ID_SQL}, 'g') found
	`);
	return rows.map(({ id }) => id);
}
