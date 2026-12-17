import { hash } from 'node:crypto';
import { NonRetryableError } from 'cloudflare:workflows';
import { type SQL, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Root } from 'mdast';
import { linkedResourceUrls, resourceLinks } from '../acquire/links';
import type { NormalizedResource } from '../acquire/normalize';
import type { AcquisitionInput } from '../acquire/types';
import { numberBlocks } from '../contracts/block-ids';
import { type HostedPreview, normalizedResourceImageUrl } from '../contracts/image-mapping';
import { AUTOMATIC_TRANSLATION_LANGS, CONTENT_TRANSLATION_LANGS, type ContentTranslationLang } from '../contracts/languages';
import { clipExcerpt, excerptOf, stringifyMarkdown } from '../contracts/markdown';
import { canonicalPaperUrl, paperIdentifiersFromIdentity } from '../contracts/paper-identity';
import { ResourceIdentifiersSchema } from '../contracts/resource';
import {
	type EntityIdentityProfile,
	type ResourceBylineEntry,
	type ResourceKind,
	type ResourcePlatform,
	RESOURCE_KINDS,
	type StoredReferenceEntry,
} from '../contracts/resource-kinds';
import { isTranslatable } from '../contracts/resource-language';
import { type ResolvedResourceUrl, ResourceUrlSchema } from '../contracts/resource-url';
import { BLOB_LOCK_NAMESPACE, blobKey, PDF_MIME } from '../contracts/storage-keys';
import { normalizeEntityName } from '../derive/entities';
import { pendingDerivations, syncDerivations } from '../derive/workflow';
import { kindWhere, lockKeys, MATCHING_KEY_IDS_SQL, READABLE_ORIGINAL_SQL, REQUEST_LOCK } from './db';

/**
 * In the transaction that wrote or kept the Resource: locks the lead's key so no joiner races this settle, settles
 * every request waiting on that key, attaches any unchanged subject carrier, and returns carriers + user imports.
 */
async function fulfillRequests(tx: NodePgDatabase, requestId: string, resourceId: string, qualityScore: number | null = null) {
	const { rows: locked } = await tx.execute<{ key: string }>(sql`
		SELECT target_key AS key, pg_advisory_xact_lock(hashtextextended(${REQUEST_LOCK}::text || target_key, 0))
		FROM resource_requests WHERE id = ${requestId}::uuid
	`);
	const key = locked[0]?.key ?? null;
	if (!key) return { carriers: [], imports: [] };
	const { rows } = await tx.execute<{ carriers: string[]; imports: string[] }>(sql`
		WITH waiting AS MATERIALIZED (
			SELECT id, requester, parent_resource_id, parent_revision
			FROM resource_requests
			WHERE target_key = ${key} AND status = 'pending'
			ORDER BY created_at
			FOR UPDATE
		), alias_key AS (
			-- The URL asked for finds this Resource next time, even when it redirected to another one.
			INSERT INTO resource_keys (resource_id, scheme, value, preferred)
			SELECT ${resourceId}::uuid, 'url', substr(${key}::text, 5), false
			WHERE ${key}::text LIKE 'url:%'
			ON CONFLICT (scheme, value) DO NOTHING
		), carriers AS (
			UPDATE resources resource SET subject_resource_id = ${resourceId}::uuid, updated_at = NOW()
			FROM waiting
			WHERE waiting.requester = 'subject'
			  AND resource.id = waiting.parent_resource_id
			  AND resource.revision = waiting.parent_revision
			  AND ${READABLE_ORIGINAL_SQL}
			  AND resource.id <> ${resourceId}::uuid
			RETURNING resource.id
		), fulfilled AS (
			UPDATE resource_requests req SET
				resource_id = ${resourceId}::uuid,
				quality_score = COALESCE(${qualityScore}::real, req.quality_score),
				updated_at = NOW(),
				status = CASE WHEN req.requester = 'subject' AND NOT EXISTS (SELECT 1 FROM carriers c WHERE c.id = req.parent_resource_id)
				              THEN 'failed' ELSE 'fulfilled' END,
				error = CASE WHEN req.requester = 'subject' AND NOT EXISTS (SELECT 1 FROM carriers c WHERE c.id = req.parent_resource_id)
				             THEN 'Subject carrier was reacquired or is no longer eligible' END
			WHERE req.id IN (SELECT id FROM waiting)
			RETURNING req.id::text, req.requester
		)
		SELECT
			COALESCE((SELECT jsonb_agg(id::text) FROM carriers), '[]'::jsonb) AS carriers,
			COALESCE((SELECT jsonb_agg(id) FROM fulfilled WHERE requester = 'user'), '[]'::jsonb) AS imports
	`);
	return rows[0] ?? { carriers: [], imports: [] };
}

/** What persistence writes: the normalized Resource, its hosted images, and its quality score (null when not judged). */
type HostedResource = NormalizedResource & HostedPreview & Readonly<{ qualityScore: number | null }>;

/** A draft writes an original only where none is readable yet; an existing Resource is reacquired under its single active lead. */
export type ResourcePersistenceTarget =
	/** `id` is the one a new row takes, which its images are already kept under; `uploadId` is the stored object of an upload that identified this draft. */
	| Readonly<{ kind: 'draft'; id: string; uploadId?: string }>
	| Readonly<{ kind: 'existing'; resourceId: string; force?: boolean; rederive?: boolean }>
	/** An unidentified upload's file Resource, which Core writes with its stored object's id. */
	| Readonly<{ kind: 'upload'; objectId: string }>;

/** A reacquired original this much shorter than the stored one is kept out unless forced (error or challenge pages). */
const MIN_REACQUIRED_CONTENT_RATIO = 0.5;

/** A Resource row as its transaction sees it, locked; also what persistence hands its follow-ups. */
type StoredResource = Readonly<{
	id: string;
	hasOriginal: boolean;
	originalChars: number;
	subjectResourceId: string | null;
	revision: number;
	kind: ResourceKind;
	fileType: string | null;
	resourcePlatform: ResourcePlatform | null;
	originalLang: string;
	url: string | null;
}>;

/** Locked root row with its stored body metadata, loaded in one query to avoid a second `resource_content` read. */
type LockedRoot = StoredResource &
	Readonly<{
		previousTree: Root | null;
		previousNextBlockId: number | null;
		hasTranscript: boolean;
	}>;

/** A write replaced the original, or a degraded reacquisition / duplicate draft kept the stored one. */
type PersistOutcome = 'written' | 'kept';

/** Use the same candidates for admission, canonical persistence, and subject attachment. */
async function findResourceCandidates(
	db: NodePgDatabase,
	identities: readonly { normalizedUrl: string | null; identifiers: ResolvedResourceUrl['identifiers'] }[],
) {
	if (!identities.length) return [];
	const { rows } = await db.execute<{
		owners: { id: string; hasOriginal: boolean }[];
	}>(sql`
		SELECT COALESCE(jsonb_agg(jsonb_build_object(
		  'id', resource.id, 'hasOriginal', ${READABLE_ORIGINAL_SQL}))
		  FILTER (WHERE resource.id IS NOT NULL), '[]'::jsonb) AS owners
		FROM jsonb_array_elements(${JSON.stringify(identities.map(({ normalizedUrl, identifiers }) => ({ normalizedUrl, identifiers })))}::jsonb) WITH ORDINALITY AS input(value, ordinal)
		LEFT JOIN LATERAL (${MATCHING_KEY_IDS_SQL(sql`input.value`)}) candidate ON true
		LEFT JOIN resources resource ON resource.id = candidate.id
		GROUP BY input.ordinal ORDER BY input.ordinal
	`);
	return rows.map(({ owners }) => owners);
}

/** The one Resource an identity names; none when it names none or several. */
function soleOwner<T>(candidates: readonly T[]): T | null {
	return candidates.length === 1 ? candidates[0]! : null;
}

/** Admission only reuses an unambiguous public identity with a readable original. */
export async function findResourcesByUrls(db: NodePgDatabase, urls: readonly ResolvedResourceUrl[]) {
	const candidates = await findResourceCandidates(db, urls);
	return urls.map(({ url, normalizedUrl }, index) => {
		const owner = soleOwner(candidates[index]!);
		return { url, normalizedUrl, resourceId: owner?.hasOriginal ? owner.id : null };
	});
}

async function lockResource(db: NodePgDatabase, resourceId: string): Promise<StoredResource> {
	const resource = await lockResourceIfAny(db, resourceId, false);
	if (!resource) throw new Error(`Resource ${resourceId} was not found`);
	return resource;
}

async function lockResourceIfAny(db: NodePgDatabase, resourceId: string, includeBody: true): Promise<LockedRoot | null>;
async function lockResourceIfAny(db: NodePgDatabase, resourceId: string, includeBody?: false): Promise<StoredResource | null>;
async function lockResourceIfAny(db: NodePgDatabase, resourceId: string, includeBody = false): Promise<LockedRoot | StoredResource | null> {
	const result = await db.execute<LockedRoot>(sql`
		SELECT resource.id::text, resource.kind, resource.url,
		       resource.original_lang AS "originalLang", resource.file_type AS "fileType", resource.resource_platform AS "resourcePlatform",
		       resource.subject_resource_id::text AS "subjectResourceId",
		       COALESCE((${kindWhere(sql`resource.kind`, 'titled', false)} OR BTRIM(resource.title) <> '') AND body.resource_id IS NOT NULL, false)
		         AS "hasOriginal",
		       COALESCE(body.characters, 0) AS "originalChars",
		       resource.revision
		       ${
							includeBody
								? sql`, body.tree AS "previousTree", body.next_block_id AS "previousNextBlockId", COALESCE((resource.kind_metadata ->> 'hasTranscript')::boolean, false) AS "hasTranscript"`
								: sql``
						}
		FROM resources resource
		LEFT JOIN resource_content body ON body.resource_id = resource.id
		WHERE resource.id = ${resourceId}::uuid
		FOR UPDATE OF resource
	`);
	return result.rows[0] ?? null;
}

/** The lock namespace an account's entity is made under: `<platform>:<id>`. */
const ACCOUNT_LOCK = 'entity-account:';

/** The account a monitor's entries are credited to. */
const CURATOR_USERNAME = 'curator';

/**
 * Who a new Resource is credited to, from the request that leads its write: the curator for a monitor's entry, the
 * user who imported a link or uploaded the file a paper was read from, or the carrier's adder for its subject.
 */
function addedBySql(requestId: string) {
	return sql`(
		SELECT CASE
			WHEN request.requester = 'monitor' THEN (SELECT curator.id FROM "user" curator WHERE curator.username = ${CURATOR_USERNAME})
			WHEN request.requester = 'user' THEN request.user_id
			WHEN request.requester = 'subject' THEN (SELECT carrier.added_by_user_id FROM resources carrier WHERE carrier.id = request.parent_resource_id)
		END
		FROM resource_requests request WHERE request.id = ${requestId}::uuid
	)`;
}

async function writeCanonicalResource(
	db: NodePgDatabase,
	resourceId: string,
	resource: HostedResource,
	content: string,
	root: LockedRoot | null,
	rederive: boolean,
	subjectResourceId: string | null,
	requestId: string,
	storedObjectId: string | null,
	backfillLinks: boolean,
): Promise<StoredResource> {
	const existing = root !== null;
	const translatableLangs = CONTENT_TRANSLATION_LANGS.filter((lang) => isTranslatable(resource, lang));
	const columns = sql`
		kind, resource_platform, source_name, title, excerpt, url, file_type, pdf_hash, original_lang, published_date,
		og_image_url, og_image_width, og_image_height, kind_metadata, byline, subject_resource_id, revision, quality_score,
		updated_at
	`;
	// A block the stored body already holds keeps its ID; the row is locked, so no other write numbers it meanwhile.
	const previousBody =
		root?.previousTree && root.previousNextBlockId !== null ? { tree: root.previousTree, next: root.previousNextBlockId } : null;
	if (existing) {
		const hasTranscript = Boolean(resource.kindMetadata && 'hasTranscript' in resource.kindMetadata && resource.kindMetadata.hasTranscript);
		if (resource.resourcePlatform === 'youtube' && root.hasTranscript && !hasTranscript)
			throw new NonRetryableError('YouTube reacquisition returned no captions for an existing transcript');
		// Clear what the write CTE replaces (plus obsolete derivations) in one statement: the CTE's inserts share one
		// snapshot with any delete beside them, so they would collide with the rows it removes.
		await db.execute(sql`
			WITH cleared_keys AS (
				DELETE FROM resource_keys WHERE resource_id = ${resourceId}::uuid AND scheme NOT IN ('url', 'hackernews')
			), cleared_preferred AS (
				UPDATE resource_keys SET preferred = false
				WHERE resource_id = ${resourceId}::uuid AND scheme = 'url' AND preferred AND value IS DISTINCT FROM ${resource.normalizedUrl}
			), cleared_links AS (
				DELETE FROM resource_links WHERE source_resource_id = ${resourceId}::uuid
			), cleared_derivations AS (
				DELETE FROM resource_derivations
				WHERE resource_id = ${resourceId}::uuid
				  AND NOT (kind = 'entities' AND lang = '')
				  AND NOT (kind = 'translation' AND lang = ANY(${sql.param(translatableLangs)}::text[]))
			), cleared_authored_only AS (
				DELETE FROM resource_entities
				WHERE resource_id = ${resourceId}::uuid AND authored AND NOT subject
			)
			UPDATE resource_entities SET authored = false, author_position = NULL
			WHERE resource_id = ${resourceId}::uuid AND authored AND subject
		`);
	}
	// A new revision of the original when its language, title or text changed, or a rederive asks for one: what was
	// derived from the previous one is made again. Block IDs are no part of the text.
	const changed = (previousBody ? stringifyMarkdown(previousBody.tree) : '') !== content;
	const revision = existing
		? sql`CASE WHEN ${rederive || changed}::boolean
		          OR original_lang IS DISTINCT FROM ${resource.originalLang}::text OR title IS DISTINCT FROM ${resource.title}::text
		      THEN revision + 1 ELSE revision END`
		: sql`1`;
	// Icons and small avatars are dropped here; host-wide default cards are detected and cleared after commit.
	const preview = previewForWrite(resource);
	// A paper's or a document's image is its first page, hosted apart from acquisition, so acquiring it again keeps that;
	// the picture of what was something else before is its site's, and goes.
	const keepsImage = sql`(${resource.kind === 'paper' || resource.kind === 'document'}::boolean AND kind IN ('paper', 'document'))`;
	const body = numberBlocks(resource.tree, previousBody);
	const tree = JSON.stringify(body.tree);
	// A web page's opening words are its menus and buttons, so only its site's own description says what it is.
	const excerpt = !RESOURCE_KINDS[resource.kind].titled
		? null
		: resource.kind === 'page'
			? clipExcerpt(resource.summary)
			: (resource.kind === 'paper' && clipExcerpt(resource.summary)) || excerptOf(body.tree);
	const byline: ResourceBylineEntry[] = resource.creators.map(({ role, literal }) => ({ role, name: literal }));
	const values = sql`
		${resource.kind}, ${resource.resourcePlatform}, ${resource.source}, ${resource.title}, ${excerpt}, ${resource.url},
		${resource.fileType}, ${existing ? sql`COALESCE(${resource.pdfHash ?? null}, pdf_hash)` : (resource.pdfHash ?? null)}, ${resource.originalLang}, ${resource.publishedDate}::timestamptz,
		${
			existing
				? sql`CASE WHEN ${keepsImage} THEN og_image_url ELSE ${preview.url} END,
				      CASE WHEN ${keepsImage} THEN og_image_width ELSE ${preview.width}::integer END,
				      CASE WHEN ${keepsImage} THEN og_image_height ELSE ${preview.height}::integer END`
				: sql`${preview.url}, ${preview.width}, ${preview.height}`
		},
		${resource.kindMetadata === null ? null : JSON.stringify(resource.kindMetadata)}::jsonb, ${JSON.stringify(byline)}::jsonb, ${subjectResourceId}::uuid,
		${revision},
		${existing ? sql`COALESCE(${resource.qualityScore}::real, quality_score)` : sql`${resource.qualityScore}::real`}, NOW()
	`;
	const bibliography: StoredReferenceEntry[] | null = resource.references?.length
		? resource.references.map((reference, index) => ({ ordinal: index + 1, ...reference }))
		: null;
	const keys = [
		...(resource.normalizedUrl ? [{ scheme: 'url', value: resource.normalizedUrl, preferred: true }] : []),
		...resource.resourceIdentifiers,
		...resource.extraKeys,
	];
	const accountCreators = resource.creators.flatMap(({ account, literal, handle, avatarUrl, profileUrl, verified }, position) =>
		account
			? [
					{
						position,
						name: literal,
						names: [literal, handle ?? '']
							.map((name) => ({ key: normalizeEntityName(name), name: name.toLowerCase() }))
							.filter(({ key }) => key),
						scheme: account.platform,
						value: account.id,
						profile: { handle, avatarUrl, profileUrl, verified } satisfies EntityIdentityProfile,
					},
				]
			: [],
	);
	const outboundLinks = [
		...resourceLinks(resource.tree, [resource.normalizedUrl, resource.subject?.normalizedUrl ?? null]).map(
			({ normalizedUrl, identifiers }, index) => ({ kind: 'links_to' as const, ordinal: index + 1, normalizedUrl, identifiers }),
		),
		...(bibliography ?? []).flatMap(({ ordinal, doi, arxivId }) => {
			const identity = { ...(doi ? { doi } : {}), ...(arxivId ? { arxivId } : {}) };
			return doi || arxivId
				? [
						{
							kind: 'cites' as const,
							ordinal,
							normalizedUrl: canonicalPaperUrl(identity),
							identifiers: paperIdentifiersFromIdentity(identity),
						},
					]
				: [];
		}),
	];
	const backfillUrls = backfillLinks ? linkedResourceUrls(resource.normalizedUrl, resource.resourceIdentifiers) : [];

	// One data-modifying CTE writes the Resource, its content (and bibliography), keys, authored entities/identities
	// (under the locks already taken in `claimRow`), and outbound links + citations in a single round trip.
	const { rows } = await db.execute<StoredResource & { heldKeys: { scheme: string; value: string; holder: string }[] }>(sql`
		WITH incoming AS (
			SELECT ${content}::text AS content
		), written_resource AS (
			${
				!existing
					? sql`INSERT INTO resources (id, added_by_user_id, stored_object_id, ${columns})
					      VALUES (${resourceId}::uuid, ${addedBySql(requestId)}, ${storedObjectId}::uuid, ${values})`
					: sql`UPDATE resources SET (${columns}) = (${values})
					      WHERE id = ${resourceId}::uuid`
			}
			RETURNING id, kind, url, original_lang, file_type, resource_platform, subject_resource_id, revision
		), written_content AS (
			INSERT INTO resource_content (resource_id, tree, characters, next_block_id, bibliography)
			SELECT written_resource.id, ${tree}::jsonb, char_length(incoming.content), ${body.next}::integer,
			       ${bibliography === null ? null : JSON.stringify(bibliography)}::jsonb
			FROM written_resource CROSS JOIN incoming
			ON CONFLICT (resource_id) DO UPDATE SET
				(tree, characters, next_block_id, bibliography) = (EXCLUDED.tree, EXCLUDED.characters, EXCLUDED.next_block_id, EXCLUDED.bibliography)
		), written_keys AS (
			INSERT INTO resource_keys AS stored (resource_id, scheme, value, preferred)
			SELECT written_resource.id, k.scheme, k.value, k.preferred
			FROM written_resource
			CROSS JOIN jsonb_to_recordset(${JSON.stringify(keys)}::jsonb) AS k(scheme text, value text, preferred boolean)
			ON CONFLICT (scheme, value) DO UPDATE SET preferred = EXCLUDED.preferred WHERE stored.resource_id = EXCLUDED.resource_id
		), incoming_creators AS (
			SELECT * FROM jsonb_to_recordset(${JSON.stringify(accountCreators)}::jsonb) AS creator(
				position smallint, name text, names jsonb, scheme text, value text, profile jsonb
			)
		), creator_accounts AS MATERIALIZED (
			SELECT DISTINCT ON (scheme, value) scheme, value, name, names, profile, gen_random_uuid() AS fresh
			FROM incoming_creators
			ORDER BY scheme, value, position
		), created_entities AS (
			INSERT INTO entities (id, name, type)
			SELECT account.fresh, account.name, 'person'
			FROM creator_accounts account
			WHERE NOT EXISTS (SELECT 1 FROM entity_identities known WHERE known.source = account.scheme AND known.external_id = account.value)
			RETURNING id
		), named_entities AS (
			INSERT INTO entity_aliases (normalized, entity_id, written)
			SELECT DISTINCT ON (written.key, created.id) written.key, created.id, written.name
			FROM creator_accounts account JOIN created_entities created ON created.id = account.fresh
			CROSS JOIN jsonb_to_recordset(account.names) AS written(key text, name text)
			ORDER BY written.key, created.id
			ON CONFLICT DO NOTHING
		), stored_identities AS (
			INSERT INTO entity_identities AS stored (source, external_id, entity_id, profile)
			SELECT account.scheme, account.value, COALESCE(known.entity_id, created.id), account.profile
			FROM creator_accounts account
			LEFT JOIN entity_identities known ON known.source = account.scheme AND known.external_id = account.value
			LEFT JOIN created_entities created ON created.id = account.fresh
			ON CONFLICT (source, external_id) DO UPDATE SET profile = stored.profile || EXCLUDED.profile, updated_at = NOW()
			RETURNING source AS scheme, external_id AS value, entity_id
		), written_authors AS (
			INSERT INTO resource_entities AS link (resource_id, entity_id, subject, mentioned, authored, author_position)
			SELECT DISTINCT ON (stored.entity_id) written_resource.id, stored.entity_id, false, false, true, c.position
			FROM written_resource
			CROSS JOIN incoming_creators c
			JOIN stored_identities stored ON stored.scheme = c.scheme AND stored.value = c.value
			ORDER BY stored.entity_id, c.position
			ON CONFLICT (resource_id, entity_id) DO UPDATE SET
				authored = true,
				author_position = EXCLUDED.author_position
		), written_links AS (
			INSERT INTO resource_links (source_resource_id, kind, ordinal, normalized_url, target_resource_id)
			SELECT written_resource.id, resolved.kind, resolved.ordinal, resolved.normalized_url,
			       CASE WHEN resolved.cnt = 1 AND resolved.target_id <> written_resource.id THEN resolved.target_id END
			FROM written_resource
			CROSS JOIN (
				SELECT l.value->>'kind' AS kind, (l.value->>'ordinal')::integer AS ordinal, l.value->>'normalizedUrl' AS normalized_url,
				       count(DISTINCT candidate.id) AS cnt, (array_agg(DISTINCT candidate.id))[1] AS target_id
				FROM jsonb_array_elements(${JSON.stringify(outboundLinks)}::jsonb) AS l(value)
				LEFT JOIN LATERAL (${MATCHING_KEY_IDS_SQL(sql`l.value`)}) candidate ON true
				GROUP BY l.value->>'kind', (l.value->>'ordinal')::integer, l.value->>'normalizedUrl'
			) resolved
		), backfilled_links AS (
			UPDATE resource_links SET target_resource_id = ${resourceId}::uuid
			WHERE ${backfillUrls.length > 0}::boolean
			  AND normalized_url = ANY(${sql.param(backfillUrls)}::text[])
			  AND target_resource_id IS NULL AND source_resource_id <> ${resourceId}::uuid
		)
		SELECT r.id::text, r.kind, r.url, r.original_lang AS "originalLang", r.file_type AS "fileType",
		       r.resource_platform AS "resourcePlatform", r.subject_resource_id::text AS "subjectResourceId",
		       true AS "hasOriginal", char_length(${content}::text)::integer AS "originalChars",
		       r.revision,
		       COALESCE((
		         SELECT jsonb_agg(jsonb_build_object('scheme', stored.scheme, 'value', stored.value, 'holder', stored.resource_id::text))
		         FROM resource_keys stored
		         JOIN jsonb_to_recordset(${JSON.stringify(resource.resourceIdentifiers)}::jsonb) AS idf(scheme text, value text) USING (scheme, value)
		         WHERE stored.resource_id <> r.id
		       ), '[]'::jsonb) AS "heldKeys"
		FROM written_resource r
	`);
	const written = rows[0];
	if (!written) throw new Error(`Resource ${resourceId} was not written`);
	for (const { scheme, value, holder } of written.heldKeys)
		console.warn({ tag: 'PERSIST', event: 'resource_duplicate', resource_id: resourceId, holder, scheme, value });
	return written;
}

/**
 * Writes an acquired Resource in one transaction, in three parts: `claimRow` decides which row it is and whether its
 * original is replaced, `writeOriginal` writes or keeps that original, and `fulfillRequests` settles every request waiting
 * on the one `requestId` leads. The acquisition run `runId` holds the derivations the original needs. `blobExists` confirms, under the blob lock, that the PDF a Resource reads as was not purged
 * since it was stored.
 */
export async function persistResolvedResource(
	db: NodePgDatabase,
	resource: HostedResource,
	target: ResourcePersistenceTarget,
	requestId: string,
	runId: string,
	blobExists: (contentHash: string) => Promise<boolean>,
) {
	const content = stringifyMarkdown(resource.tree);
	const result = await db.transaction(async (tx) => {
		// A retried step whose commit already landed answers what that commit did, instead of writing again.
		const replayed = await committedPersistence(tx, target, requestId, runId);
		if (replayed) return replayed;
		const claim = await claimRow(tx, resource, content.length, target, blobExists);
		const written = await writeOriginal(tx, resource, content, target, claim, requestId);
		if (!written && resource.extraKeys.length)
			await tx.execute(sql`
				INSERT INTO resource_keys AS stored (resource_id, scheme, value)
				SELECT ${claim.resourceId}::uuid, key.scheme, key.value
				FROM jsonb_to_recordset(${JSON.stringify(resource.extraKeys)}::jsonb) AS key(scheme text, value text)
				-- A redirect's origin key belongs to the target Resource, no longer as its own preferred id.
				ON CONFLICT (scheme, value) DO UPDATE SET preferred = false WHERE stored.resource_id = EXCLUDED.resource_id
			`);
		const fulfilled = await fulfillRequests(tx, requestId, claim.resourceId, resource.qualityScore);
		// An upload read as a paper is that paper: a file Resource an earlier, unidentified attempt wrote for it goes, and
		// its search document with it.
		if (target.kind === 'draft' && target.uploadId) {
			const { rows } = await tx.execute<{ id: string }>(
				sql`DELETE FROM resources WHERE id = ${target.uploadId}::uuid AND stored_object_id = ${target.uploadId}::uuid RETURNING id::text`,
			);
			fulfilled.carriers.push(...rows.map(({ id }) => id));
		}
		const stored = written ?? claim.root!;
		// Whether content translates automatically depends on who asked, which fulfilling the requests just recorded.
		const synced = written
			? await syncDerivations(
					tx,
					claim.resourceId,
					AUTOMATIC_TRANSLATION_LANGS.filter((lang) => isTranslatable(stored, lang)),
					CONTENT_TRANSLATION_LANGS.filter((lang) => isTranslatable(stored, lang)),
					claim.root !== null,
				)
			: { deriveEntities: false, pendingTranslations: [] as ContentTranslationLang[] };
		return {
			...committed(stored, claim.outcome),
			...synced,
			...fulfilled,
		};
	});
	// Detecting a host's default OG image updates unrelated rows of the same host, so it runs after the write commits.
	if (result.outcome === 'written') {
		await trackSiteDefaultPreview(db, result.id, resource).catch((error: unknown) => {
			console.warn({ tag: 'PERSIST', msg: 'Site default preview check failed', resource_id: result.id, error: String(error) });
		});
	}
	return result;
}

/**
 * What run `runId`'s persistence committed, read back for a step retried after its commit landed; null when it has not
 * committed. The run's lead request is settled only by that commit, and every row the commit wrote carries its
 * transaction's time, which is how the Resource it wrote and the requests it settled are told from older ones.
 */
async function committedPersistence(tx: NodePgDatabase, target: ResourcePersistenceTarget, requestId: string, runId: string) {
	const { rows } = await tx.execute<{ resourceId: string; written: boolean }>(sql`
		SELECT lead.resource_id::text AS "resourceId", resource.updated_at = lead.updated_at AS written
		FROM resource_requests lead JOIN resources resource ON resource.id = lead.resource_id
		WHERE lead.id = ${requestId}::uuid AND lead.status <> 'pending' AND lead.workflow_id = ${runId}
	`);
	const lead = rows[0];
	if (!lead) return null;
	const stored = await lockResource(tx, lead.resourceId);
	const outcome: PersistOutcome = lead.written ? 'written' : 'kept';
	const settled = await tx.execute<{ id: string; requester: string; status: string; parentResourceId: string | null }>(sql`
		SELECT settled.id::text, settled.requester, settled.status, settled.parent_resource_id::text AS "parentResourceId"
		FROM resource_requests lead
		JOIN resource_requests settled ON settled.target_key = lead.target_key AND settled.updated_at = lead.updated_at
		WHERE lead.id = ${requestId}::uuid AND settled.status = 'fulfilled'
	`);
	const open =
		outcome === 'written'
			? await pendingDerivations(tx, stored.id, stored.revision)
			: { deriveEntities: false, pendingTranslations: [] as ContentTranslationLang[] };
	console.info({ tag: 'PERSIST', msg: 'Replayed a committed write', resource_id: stored.id, run_id: runId, outcome });
	return {
		...committed(stored, outcome),
		...open,
		carriers: [
			...settled.rows.flatMap(({ requester, parentResourceId }) => (requester === 'subject' && parentResourceId ? [parentResourceId] : [])),
			// The file Resource an identified upload replaced is gone; its search document goes with this sync.
			...(target.kind === 'draft' && target.uploadId ? [target.uploadId] : []),
		],
		imports: settled.rows.flatMap(({ id, requester }) => (requester === 'user' ? [id] : [])),
	};
}

type RowClaim = Readonly<{
	resourceId: string;
	root: LockedRoot | null;
	outcome: PersistOutcome;
	subjectCandidates: Awaited<ReturnType<typeof findResourceCandidates>>[number];
}>;

/** Locks every identity the Resource, its subject, and its account creators are known by, then decides which row it is and whether its original is replaced. */
async function claimRow(
	tx: NodePgDatabase,
	resource: HostedResource,
	contentLength: number,
	target: ResourcePersistenceTarget,
	blobExists: (contentHash: string) => Promise<boolean>,
): Promise<RowClaim> {
	const identities = [
		{ normalizedUrl: resource.normalizedUrl, identifiers: resource.resourceIdentifiers },
		...(resource.subject ? [resource.subject] : []),
	];
	await lockKeys(tx, '', [
		...identities.flatMap(({ normalizedUrl, identifiers }) => [
			...(normalizedUrl ? [`commonplot:resource:url:${normalizedUrl}`] : []),
			...identifiers.map(({ scheme, value }) => `commonplot:resource:id:${scheme}:${value}`),
		]),
		...resource.creators.flatMap(({ account }) => (account ? [`${ACCOUNT_LOCK}${account.platform}:${account.id}`] : [])),
	]);
	if (resource.pdfHash) {
		// Web purges a blob only while holding this lock and finding no Resource that reads it.
		await tx.execute(sql`SELECT pg_advisory_xact_lock(${BLOB_LOCK_NAMESPACE}, hashtext(${blobKey(resource.pdfHash)}))`);
		if (!(await blobExists(resource.pdfHash))) throw new NonRetryableError('Stored PDF was purged before its Resource committed');
	}
	const uploadId = target.kind === 'upload' ? target.objectId : target.kind === 'draft' ? target.uploadId : undefined;
	if (uploadId) {
		// Core's one locked read of Web's stored_objects: an account purge, the only way an upload ends, marks its object
		// `deleting` in the same transaction as it drops the file's Resource, so a ready, locked row still has its owner.
		const owned = await tx.execute(sql`SELECT id FROM stored_objects WHERE id = ${uploadId}::uuid AND status = 'ready' FOR UPDATE`);
		if (!owned.rows.length) throw new NonRetryableError('Uploaded PDF ownership was deleted');
	}
	const candidates = await findResourceCandidates(tx, target.kind === 'draft' ? identities : identities.slice(1));
	const rootCandidates = target.kind === 'draft' ? candidates.shift()! : [];
	const subjectCandidates = candidates[0] ?? [];
	// Each candidate is already committed; another attempt finds the same ones.
	if (target.kind === 'draft' && rootCandidates.length > 1) throw new NonRetryableError('Resolved identity is ambiguous');
	// An unidentified upload's file Resource has its object's id, written by its first attempt.
	const existingId = target.kind === 'existing' ? target.resourceId : target.kind === 'upload' ? target.objectId : rootCandidates[0]?.id;
	const root = existingId ? await lockResourceIfAny(tx, existingId, true) : null;
	if (target.kind === 'existing' && !root) throw new Error(`Resource ${target.resourceId} was not found`);
	// Only a draft reaches here without a row: it takes the id its run chose before hosting its images.
	const resourceId = root?.id ?? existingId ?? (target.kind === 'draft' ? target.id : crypto.randomUUID());
	// An uploaded copy of a paper also replaces a stored original it far outgrows, such as an abstract.
	const outcome: PersistOutcome =
		target.kind === 'upload' ||
		!root?.hasOriginal ||
		(target.kind === 'existing' && (target.force || contentLength >= root.originalChars * MIN_REACQUIRED_CONTENT_RATIO)) ||
		(target.kind === 'draft' && target.uploadId !== undefined && contentLength * MIN_REACQUIRED_CONTENT_RATIO > root.originalChars)
			? 'written'
			: 'kept';
	return { resourceId, root, outcome, subjectCandidates };
}

/**
 * Writes the original where the claim replaces it; a kept paper still gains the new version's identifiers and PDF.
 */
async function writeOriginal(
	tx: NodePgDatabase,
	resource: HostedResource,
	content: string,
	target: ResourcePersistenceTarget,
	claim: RowClaim,
	requestId: string,
): Promise<StoredResource | null> {
	const { resourceId, root, outcome, subjectCandidates } = claim;
	if (outcome === 'written') {
		const subject = soleOwner(subjectCandidates);
		const subjectResourceId = subject && subject.id !== resourceId && (await lockResource(tx, subject.id)).hasOriginal ? subject.id : null;
		return writeCanonicalResource(
			tx,
			resourceId,
			resource,
			content,
			root,
			target.kind === 'existing' && !!target.rederive,
			subjectResourceId,
			requestId,
			target.kind === 'upload' ? target.objectId : null,
			target.kind !== 'upload',
		);
	}
	if (target.kind === 'existing')
		console.warn({ tag: 'PERSIST', msg: 'Reacquired original is much shorter; kept the stored one', resource_id: resourceId });
	if (root?.kind === 'paper' && resource.kind === 'paper') {
		// Another version's identifiers join the paper that is already stored, so both find it next time.
		if (resource.resourceIdentifiers.length)
			await tx.execute(sql`
				INSERT INTO resource_keys (resource_id, scheme, value, preferred)
				SELECT ${resourceId}::uuid, incoming.scheme, incoming.value, incoming.preferred AND NOT EXISTS (
					SELECT 1 FROM resource_keys stored WHERE stored.resource_id = ${resourceId}::uuid AND stored.scheme = incoming.scheme AND stored.preferred
				)
				FROM jsonb_to_recordset(${JSON.stringify(resource.resourceIdentifiers)}::jsonb) AS incoming(scheme text, value text, preferred boolean)
				ON CONFLICT (scheme, value) DO NOTHING
			`);
		// A kept full text without a PDF of its own, such as arXiv HTML, still gains a copy of about its length for the PDF view.
		if (resource.pdfHash && content.length >= root.originalChars * MIN_REACQUIRED_CONTENT_RATIO)
			await tx.execute(sql`UPDATE resources SET pdf_hash = ${resource.pdfHash} WHERE id = ${resourceId}::uuid AND pdf_hash IS NULL`);
	}
	return null;
}

function committed(stored: StoredResource, outcome: PersistOutcome) {
	return { ...stored, outcome };
}

/**
 * What a reacquisition starts from: an uploaded image's or PDF's stored bytes, read again, or else the external URL and
 * identifiers. An image's caption is written in the language of whoever added it.
 */
export async function loadReacquisitionSource(db: NodePgDatabase, resourceId: string): Promise<AcquisitionInput> {
	const { rows } = await db.execute<{
		url: string | null;
		pdfHash: string | null;
		identifiers: unknown;
		kind: ResourceKind;
		fileType: string | null;
		storedObjectId: string | null;
		storedHash: string | null;
		storedFileName: string | null;
		addedLang: string | null;
	}>(sql`
		SELECT resource.url, resource.pdf_hash AS "pdfHash", resource.kind, resource.file_type AS "fileType",
			resource.stored_object_id::text AS "storedObjectId",
			stored.content_hash AS "storedHash",
			stored.file_name AS "storedFileName",
			(SELECT adder.locale FROM "user" adder WHERE adder.id = resource.added_by_user_id) AS "addedLang",
			COALESCE((
				SELECT jsonb_agg(jsonb_build_object('scheme', scheme, 'value', value, 'preferred', preferred)
					ORDER BY scheme, preferred DESC, value)
				-- A Hacker News thread that discussed it is not how it is fetched.
				FROM resource_keys WHERE resource_id = resource.id AND scheme <> 'url' AND (scheme <> 'hackernews' OR resource.resource_platform = 'hackernews')
			), '[]'::jsonb) AS identifiers
		FROM resources resource
		LEFT JOIN stored_objects stored ON stored.id = resource.stored_object_id AND stored.status = 'ready'
		WHERE resource.id = ${resourceId}::uuid
	`);
	const stored = rows[0];
	if (!stored) throw new NonRetryableError(`Failed to fetch resource ${resourceId}: not found`);
	if (stored.kind === 'image' && stored.storedHash && stored.fileType)
		return { kind: 'storedImage', image: { contentHash: stored.storedHash, mediaType: stored.fileType, lang: stored.addedLang } };
	if (stored.storedObjectId && stored.storedHash && stored.fileType === PDF_MIME && !stored.url) {
		return {
			kind: 'storedPdf',
			objectId: stored.storedObjectId,
			pdf: { contentHash: stored.storedHash, fileName: stored.storedFileName },
		};
	}
	const url = ResourceUrlSchema.safeParse(stored.url).data;
	if (!url) throw new NonRetryableError(`Resource ${resourceId} has no valid external HTTP URL and cannot be reacquired`);
	const { pdfHash } = stored;
	return {
		kind: 'url',
		url,
		identifiers: ResourceIdentifiersSchema.parse(stored.identifiers),
		...(pdfHash ? { storedPdfHash: pdfHash } : {}),
	};
}

/** The stored PDF of a paper or a document, its own or the upload it is; null for one only linked. */
export async function loadPaperPdfHash(db: NodePgDatabase, resourceId: string) {
	const { rows } = await db.execute<{ pdfHash: string | null }>(sql`
		SELECT
			COALESCE(resource.pdf_hash, (
				SELECT stored.content_hash FROM stored_objects stored
				WHERE stored.id = resource.stored_object_id AND stored.status = 'ready' AND stored.media_type = ${PDF_MIME}
			)) AS "pdfHash"
		FROM resources resource WHERE resource.id = ${resourceId}::uuid AND resource.kind IN ('paper', 'document')
	`);
	return rows[0]?.pdfHash ?? null;
}

export async function writePaperPage(
	db: NodePgDatabase,
	resourceId: string,
	image: Readonly<{ url: string; width: number | null; height: number | null }>,
) {
	await db.execute(sql`
		UPDATE resources SET og_image_url = ${image.url}, og_image_width = ${image.width}, og_image_height = ${image.height},
			updated_at = NOW()
		WHERE id = ${resourceId}::uuid AND og_image_url IS DISTINCT FROM ${image.url}
	`);
}

const NO_PREVIEW = { url: null, width: null, height: null } as const;
/** Pages of one host sharing a preview before it counts as the site's card; fewer is a reused photo. */
const SITE_DEFAULT_PREVIEW_PAGES = 5;
const HOST_SQL = (url: SQL) => sql`lower(substring(${url} from '://([^/]+)'))`;
/** A hosted image's address ends with the hash of the source it was copied from, whoever it is kept for. */
const IMAGE_HASH_SUFFIX = /([a-f0-9]{64})\/public$/;
const IMAGE_HASH_SQL = (url: SQL) => sql`substring(${url} from '([a-f0-9]{64})/public$')`;

/**
 * What a run needs before it hosts a Resource's images: the id they are kept under, and whether its preview is its
 * site's default card, which is not hosted at all. The id is the row's when the Resource is known, by its target or by
 * the identity it resolved to, and otherwise a new one, which persistence gives the row it inserts.
 */
export async function claimImageOwner(
	db: NodePgDatabase,
	target: Readonly<{ existingId?: string }>,
	resource: Pick<NormalizedResource, 'kind' | 'url' | 'normalizedUrl' | 'resourceIdentifiers' | 'previewImageUrl'>,
) {
	const preview = resource.previewImageUrl && normalizedResourceImageUrl(resource.previewImageUrl);
	const previewHash = preview && resource.url && RESOURCE_KINDS[resource.kind].sitePreview ? hash('sha256', preview, 'hex') : null;
	if (target.existingId && !previewHash) return { resourceId: target.existingId, fresh: false, siteDefaultPreview: false };
	const identity = target.existingId
		? { normalizedUrl: null, identifiers: [] }
		: { normalizedUrl: resource.normalizedUrl, identifiers: resource.resourceIdentifiers };
	const { rows } = await db.execute<{ owners: { id: string }[]; siteDefaultPreview: boolean }>(sql`
		SELECT
			COALESCE((
				SELECT jsonb_agg(jsonb_build_object('id', candidate.id))
				FROM (${MATCHING_KEY_IDS_SQL(sql`${JSON.stringify(identity)}::jsonb`)}) candidate
			), '[]'::jsonb) AS owners,
			EXISTS (
				SELECT 1 FROM site_default_images
				WHERE ${previewHash !== null}::boolean
				  AND host = ${HOST_SQL(sql`${resource.url}::text`)}
				  AND image_hash = ${previewHash}
			) AS "siteDefaultPreview"
	`);
	const stored = target.existingId ?? soleOwner(rows[0]?.owners ?? [])?.id;
	// `fresh`: no row has this id yet, so images kept under it belong to nothing unless this run writes it.
	return { resourceId: stored ?? crypto.randomUUID(), fresh: !stored, siteDefaultPreview: !!rows[0]?.siteDefaultPreview };
}

/** Drops icons and tiny avatars from site previews before persisting; zero DB round trips. */
function previewForWrite(resource: HostedResource) {
	const { previewImageUrl: url, previewImageWidth: width, previewImageHeight: height } = resource;
	if (url && RESOURCE_KINDS[resource.kind].sitePreview && width !== null && height !== null && (width < 300 || height < 150))
		return NO_PREVIEW;
	return { url, width, height };
}

/**
 * Records a preview image shared by `SITE_DEFAULT_PREVIEW_PAGES` pages of one host as its site's default card and
 * clears it from those pages. Run outside the main write transaction so unrelated rows are never locked under it.
 */
async function trackSiteDefaultPreview(db: NodePgDatabase, resourceId: string, resource: HostedResource) {
	const { url } = previewForWrite(resource);
	const imageHash = url && IMAGE_HASH_SUFFIX.exec(url)?.[1];
	if (!url || !imageHash || !resource.url || !RESOURCE_KINDS[resource.kind].sitePreview) return;
	const host = HOST_SQL(sql`${resource.url}::text`);
	const holders = sql`
		SELECT id FROM resources
		WHERE ${IMAGE_HASH_SQL(sql`og_image_url`)} = ${imageHash}
		  AND ${kindWhere(sql`kind`, 'sitePreview')} AND ${HOST_SQL(sql`url`)} = ${host}
	`;
	await db.execute(sql`
		WITH known AS (
			SELECT 1 FROM site_default_images WHERE host = ${host} AND image_hash = ${imageHash}
		), recorded AS (
			INSERT INTO site_default_images (host, image_hash)
			SELECT ${host}, ${imageHash}
			WHERE NOT EXISTS (SELECT 1 FROM known)
			  AND (SELECT count(*) FROM (${holders}) holder) >= ${SITE_DEFAULT_PREVIEW_PAGES}
			ON CONFLICT DO NOTHING
			RETURNING host
		)
		UPDATE resources SET og_image_url = NULL, og_image_width = NULL, og_image_height = NULL
		WHERE (id IN (${holders}) AND EXISTS (SELECT 1 FROM recorded))
		   OR (id = ${resourceId}::uuid AND EXISTS (SELECT 1 FROM known))
	`);
}

/**
 * Deletes the Resource, whose rows in every table that names it go with it, and says what it leaves outside the
 * database: the carriers that discussed it, whose vectors name it.
 */
export async function deleteResource(db: NodePgDatabase, resourceId: string): Promise<{ deleted: boolean; carriers: string[] }> {
	const { rows } = await db.execute<{ deleted: boolean; carriers: string[] }>(sql`
		WITH carriers AS (
			SELECT id::text FROM resources WHERE subject_resource_id = ${resourceId}::uuid
		), deleted AS (
			DELETE FROM resources WHERE id = ${resourceId}::uuid RETURNING id
		)
		SELECT EXISTS (SELECT 1 FROM deleted) AS deleted,
		       COALESCE((SELECT array_agg(id) FROM carriers), ARRAY[]::text[]) AS carriers
	`);
	return rows[0] ?? { deleted: false, carriers: [] };
}
