import { hash } from 'node:crypto';
import { NonRetryableError } from 'cloudflare:workflows';
import { type SQL, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Root } from 'mdast';
import type { AcquisitionInput } from '../contracts/acquired-resource';
import { numberBlocks } from '../contracts/block-ids';
import {
	bodyImagePresentations,
	type HostedPreview,
	normalizedResourceImageUrl,
	PAPER_PAGE_SIZE,
	presentBodyImages,
} from '../contracts/image-mapping';
import { SUMMARY_LANGS } from '../contracts/languages';
import { stringifyMarkdown } from '../contracts/markdown';
import type { NormalizedResource } from '../contracts/normalize-resource';
import { entityKey, ResourceIdentifiersSchema } from '../contracts/resource';
import { creatorName, type EntityKeyProfile, type ResourceKind, type ResourcePlatform, RESOURCE_KINDS } from '../contracts/resource-kinds';
import { linkedResourceUrls, resourceLinks } from '../contracts/resource-links';
import { type ResolvedResourceUrl, ResourceUrlSchema } from '../contracts/resource-url';
import { BLOB_LOCK_NAMESPACE, blobKey, PDF_MIME } from '../contracts/storage-keys';
import { lockKeys } from './db';
import { type Derivation, heldDerivations, requireDerivations } from './derivations';
import { kindWhere, READABLE_ORIGINAL_SQL } from './kind-sql';
import { fulfillRequests } from './requests';
import { requiredTranslations } from './translations';

/** What persistence writes: the normalized Resource, its hosted images, and its quality score (null when not judged). */
type HostedResource = NormalizedResource & HostedPreview & Readonly<{ qualityScore: number | null }>;

/**
 * A draft writes an original only where none is readable yet. An existing Resource is
 * reacquired under a fencing token from `claimAcquisitionFence`: only a token newer than the
 * last committed one may replace its original, so an older attempt that finishes later loses.
 */
export type ResourcePersistenceTarget =
	/** `id` is the one a new row takes, which its images are already kept under; `uploadId` is the stored object of an upload that identified this draft. */
	| Readonly<{ kind: 'draft'; id: string; uploadId?: string }>
	| Readonly<{ kind: 'existing'; resourceId: string; fence: number; force?: boolean; rederive?: boolean }>
	/** An unidentified upload's file Resource, which Core writes with its stored object's id. */
	| Readonly<{ kind: 'upload'; objectId: string }>;

/** A reacquired original this much shorter than the stored one is kept out unless forced (error or challenge pages). */
const MIN_REACQUIRED_CONTENT_RATIO = 0.5;

/** A Resource row as its transaction sees it, locked; also what persistence hands its follow-ups. */
type StoredResource = Readonly<{
	id: string;
	hasOriginal: boolean;
	originalChars: number;
	committedSeq: number;
	subjectResourceId: string | null;
	textHash: string | null;
	kind: ResourceKind;
	fileType: string | null;
	resourcePlatform: ResourcePlatform | null;
	originalLang: string;
	url: string | null;
}>;

/** A write replaced the original, a degraded reacquisition kept the stored one, or a newer attempt had already committed. */
type PersistOutcome = 'written' | 'kept' | 'superseded';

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
		LEFT JOIN LATERAL (
			SELECT resource_id AS id FROM resource_keys WHERE scheme = 'url' AND value = input.value->>'normalizedUrl'
			UNION SELECT stored.resource_id AS id
			FROM jsonb_to_recordset(input.value->'identifiers') AS incoming(scheme text, value text)
			JOIN resource_keys stored USING (scheme, value)
		) candidate ON true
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
	const resource = await lockResourceIfAny(db, resourceId);
	if (!resource) throw new Error(`Resource ${resourceId} was not found`);
	return resource;
}

async function lockResourceIfAny(db: NodePgDatabase, resourceId: string): Promise<StoredResource | null> {
	const result = await db.execute<StoredResource>(sql`
		SELECT resource.id::text, resource.kind, resource.url,
		       resource.original_lang AS "originalLang", resource.file_type AS "fileType", resource.resource_platform AS "resourcePlatform",
		       resource.subject_resource_id::text AS "subjectResourceId",
		       ${READABLE_ORIGINAL_SQL} AS "hasOriginal",
		       COALESCE((SELECT body.characters FROM resource_content body WHERE body.resource_id = resource.id), 0)
		         AS "originalChars",
		       resource.committed_seq AS "committedSeq",
		       resource.text_hash AS "textHash"
		FROM resources resource
		WHERE resource.id = ${resourceId}::uuid
		FOR UPDATE OF resource
	`);
	return result.rows[0] ?? null;
}

/**
 * Replaces a Resource's byline. Each platform account it names is upserted by the id the platform never reassigns, so
 * its handle, name and avatar follow this latest acquisition.
 */
/**
 * Writes a Resource's byline. An account seen for the first time becomes an entity of its own, keyed
 * `<platform>:<id>`, named by its name and handle, and taken for a person until the account matching merges it into
 * the entity it is; a known one keeps its entity and takes the newest profile.
 */
async function writeResourceCreators(db: NodePgDatabase, resourceId: string, creators: NormalizedResource['creators'], existing: boolean) {
	if (existing) await db.execute(sql`DELETE FROM resource_creators WHERE resource_id = ${resourceId}::uuid`);
	if (!creators.length) return;
	const rows = creators.map((creator, position) => {
		const { handle, avatarUrl, profileUrl, verified } = creator;
		const profile: EntityKeyProfile = { handle, avatarUrl, profileUrl, verified };
		return {
			position,
			role: creator.role,
			name: creatorName(creator),
			names: [creatorName(creator), handle ?? '']
				.map((name) => ({ key: entityKey(name), name: name.toLowerCase() }))
				.filter(({ key }) => key),
			scheme: creator.account?.platform ?? null,
			value: creator.account?.id ?? null,
			profile,
		};
	});
	await db.execute(sql`
		WITH incoming AS (
			SELECT * FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS creator(
				position integer, role text, name text, names jsonb, scheme text, value text, profile jsonb
			)
		), account AS (
			SELECT DISTINCT ON (scheme, value) scheme, value, name, names, profile
			FROM incoming WHERE scheme IS NOT NULL
			ORDER BY scheme, value, position
		), created AS (
			INSERT INTO entities (key, name, type)
			SELECT account.scheme || ':' || account.value, account.name, 'person'
			FROM account
			WHERE NOT EXISTS (SELECT 1 FROM entity_keys known WHERE known.scheme = account.scheme AND known.value = account.value)
			ON CONFLICT (key) DO UPDATE SET key = EXCLUDED.key
			RETURNING id, key
		), named AS (
			INSERT INTO entity_names (key, entity_id, name)
			SELECT DISTINCT ON (written.key, created.id) written.key, created.id, written.name
			FROM account JOIN created ON created.key = account.scheme || ':' || account.value
			CROSS JOIN jsonb_to_recordset(account.names) AS written(key text, name text)
			ORDER BY written.key, created.id
			ON CONFLICT DO NOTHING
		), stored AS (
			INSERT INTO entity_keys AS stored (scheme, value, entity_id, profile)
			SELECT account.scheme, account.value, COALESCE(known.entity_id, created.id), account.profile
			FROM account
			LEFT JOIN entity_keys known ON known.scheme = account.scheme AND known.value = account.value
			LEFT JOIN created ON created.key = account.scheme || ':' || account.value
			ON CONFLICT (scheme, value) DO UPDATE SET profile = stored.profile || EXCLUDED.profile, updated_at = NOW()
			RETURNING scheme, value
		)
		INSERT INTO resource_creators (resource_id, position, role, name, account_scheme, account_value)
		SELECT ${resourceId}::uuid, incoming.position, incoming.role, incoming.name, stored.scheme, stored.value
		FROM incoming LEFT JOIN stored ON stored.scheme = incoming.scheme AND stored.value = incoming.value
	`);
}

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
	existing: boolean,
	subjectResourceId: string | null,
	fence: number | null,
	requestId: string,
	storedObjectId: string | null,
) {
	const columns = sql`
		kind, resource_platform, source_name, title, description, url, file_type, pdf_hash, original_lang, published_date,
		og_image_url, og_image_width, og_image_height, kind_metadata, subject_resource_id, text_hash, quality_score,
		scraped_date, updated_at
	`;
	const preview = await articlePreview(db, resourceId, resource);
	// A paper's or a document's image is its first page, hosted apart from acquisition, so acquiring it again keeps that.
	const keepsImage = resource.kind === 'paper' || resource.kind === 'document';
	const values = sql`
		${resource.kind}, ${resource.resourcePlatform}, ${resource.source}, ${resource.title}, ${resource.summary}, ${resource.url},
		${resource.fileType}, ${existing ? sql`COALESCE(${resource.pdfHash ?? null}, pdf_hash)` : (resource.pdfHash ?? null)}, ${resource.originalLang}, ${resource.publishedDate}::timestamptz,
		${
			existing
				? sql`CASE WHEN ${keepsImage}::boolean THEN og_image_url ELSE ${preview.url} END,
				      CASE WHEN ${keepsImage}::boolean THEN og_image_width ELSE ${preview.width}::integer END,
				      CASE WHEN ${keepsImage}::boolean THEN og_image_height ELSE ${preview.height}::integer END`
				: sql`${preview.url}, ${preview.width}, ${preview.height}`
		},
		${resource.kindMetadata === null ? null : JSON.stringify(resource.kindMetadata)}::jsonb, ${subjectResourceId}::uuid,
		(SELECT MD5(jsonb_build_array(lang, title, content)::text) FROM incoming),
		${existing ? sql`COALESCE(${resource.qualityScore}::real, quality_score)` : sql`${resource.qualityScore}::real`}, NOW(), NOW()
	`;
	const content = stringifyMarkdown(resource.tree);
	// A block the stored body already holds keeps its ID; the row is locked, so no other write numbers it meanwhile.
	const { rows: bodies } = existing
		? await db.execute<{ tree: Root; next: number }>(
				sql`SELECT tree, next_block_id AS next FROM resource_content WHERE resource_id = ${resourceId}::uuid`,
			)
		: { rows: [] };
	const body = numberBlocks(resource.tree, bodies[0] ?? null);
	const tree = content ? JSON.stringify(body.tree) : null;
	// The cleanup excludes the incoming language: no CTE deletes a row another CTE writes.
	const written = await db.execute(sql`
		WITH incoming AS (
			SELECT ${resource.originalLang}::text AS lang, ${resource.title}::text AS title, ${content}::text AS content
		), written_resource AS (
			${
				!existing
					? sql`INSERT INTO resources (id, added_by_user_id, stored_object_id, ${columns})
					      VALUES (${resourceId}::uuid, ${addedBySql(requestId)}, ${storedObjectId}::uuid, ${values})`
					: sql`UPDATE resources SET (${columns}) = (${values}), committed_seq = COALESCE(${fence}::integer, committed_seq)
					      WHERE id = ${resourceId}::uuid`
			}
			RETURNING id
		), cleared_references AS (
			DELETE FROM resource_references WHERE resource_id = ${resourceId}::uuid AND ${existing}
		), cleared_links AS (
			DELETE FROM resource_links WHERE source_resource_id = ${resourceId}::uuid AND ${existing}
		), written_content AS (
			INSERT INTO resource_content (resource_id, tree, characters, next_block_id)
			SELECT written_resource.id, ${tree}::jsonb, char_length(incoming.content), ${body.next}::integer
			FROM written_resource CROSS JOIN incoming WHERE incoming.content <> ''
			ON CONFLICT (resource_id) DO UPDATE SET (tree, characters, next_block_id) = (EXCLUDED.tree, EXCLUDED.characters, EXCLUDED.next_block_id)
		), cleared_content AS (
			DELETE FROM resource_content WHERE resource_id = ${resourceId}::uuid AND ${existing} AND (SELECT content FROM incoming) = ''
		)
		SELECT 1 FROM written_resource
	`);
	if (!written.rows.length) throw new Error(`Resource ${resourceId} was not written`);
	if (existing) await carryImagesToTranslations(db, resourceId, resource.tree);
	await writeResourceKeys(db, resourceId, resource.normalizedUrl, resource.resourceIdentifiers, existing);
	await writeResourceCreators(db, resourceId, resource.creators, existing);
	if (resource.references?.length) {
		// These references describe exactly the original written in this transaction.
		await db.execute(sql`
			INSERT INTO resource_references
				(resource_id, ordinal, label, text, doi, arxiv_id, title, year, authors, venue)
			SELECT ${resourceId}::uuid, incoming.ordinal::integer, incoming.value->>'label', incoming.value->>'text',
			       incoming.value->>'doi', incoming.value->>'arxivId', incoming.value->>'title', (incoming.value->>'year')::integer,
			       incoming.value->>'authors', incoming.value->>'venue'
			FROM jsonb_array_elements(${JSON.stringify(resource.references)}::jsonb)
			WITH ORDINALITY AS incoming(value, ordinal)
		`);
	}
	const links = resourceLinks(resource.tree, [resource.normalizedUrl, resource.subject?.normalizedUrl ?? null]);
	if (links.length) {
		const candidates = await findResourceCandidates(db, links);
		const rows = links.map(({ url, normalizedUrl }, index) => {
			const owner = soleOwner(candidates[index]!);
			return { url, normalizedUrl, target: owner && owner.id !== resourceId ? owner.id : null };
		});
		await db.execute(sql`
			INSERT INTO resource_links (source_resource_id, ordinal, url, normalized_url, target_resource_id)
			SELECT ${resourceId}::uuid, incoming.ordinal::integer, incoming.value->>'url', incoming.value->>'normalizedUrl', (incoming.value->>'target')::uuid
			FROM jsonb_array_elements(${JSON.stringify(rows)}::jsonb) WITH ORDINALITY AS incoming(value, ordinal)
		`);
	}
	if (resource.youtube) {
		const transcript = resource.youtube;
		// SQL NULL records captions YouTube withheld.
		const lines = transcript.lines && JSON.stringify(transcript.lines);
		const lostTranscript = await db.execute(sql`
			SELECT 1 FROM resource_content
			WHERE resource_id = ${resourceId}::uuid AND transcript <> '[]'::jsonb AND COALESCE(${lines}::jsonb, '[]'::jsonb) = '[]'::jsonb
		`);
		if (lostTranscript.rows.length) throw new NonRetryableError('YouTube reacquisition returned no captions for an existing transcript');
		await db.execute(sql`
			UPDATE resource_content SET transcript = ${lines}::jsonb, chapters = ${JSON.stringify(transcript.chapters)}::jsonb
			WHERE resource_id = ${resourceId}::uuid
		`);
	}
	return originalDerivations(resource.kind);
}

/** What an original needs derived besides translations: every titled Resource is summarized in each reader language, whatever its source said about itself. */
function originalDerivations(kind: ResourceKind): Derivation[] {
	return [
		...(RESOURCE_KINDS[kind].titled ? SUMMARY_LANGS.map((lang) => ({ kind: 'summary' as const, lang })) : []),
		{ kind: 'entities' as const, lang: '' as const },
	];
}

/** A stored article's title and body, with the text they are, for cleaning it where it is. */
export async function loadStoredBody(db: NodePgDatabase, resourceId: string) {
	const { rows } = await db.execute<{ kind: ResourceKind; title: string | null; textHash: string; tree: Root }>(sql`
		SELECT resource.kind, resource.title, resource.text_hash AS "textHash", body.tree
		FROM resources resource JOIN resource_content body ON body.resource_id = resource.id
		WHERE resource.id = ${resourceId}::uuid AND resource.text_hash IS NOT NULL AND body.tree IS NOT NULL
	`);
	return rows[0] ?? null;
}

/**
 * Replaces a stored original's body with `tree`, which is that body without its blocks at `removed`, while it is
 * still the text `textHash` names. The links that left with those blocks go. What was derived from the old text
 * stays and now names the new one: a card and entities read the article, which is all still there, and a
 * translation, which matches its original block for block, loses the same blocks. False when the original changed
 * meanwhile.
 */
export async function replaceStoredBody(
	db: NodePgDatabase,
	resourceId: string,
	textHash: string,
	tree: Root,
	removed: readonly number[],
): Promise<boolean> {
	const content = stringifyMarkdown(tree);
	const remaining = resourceLinks(tree, []).map(({ normalizedUrl }) => normalizedUrl);
	const blocksBefore = tree.children.length + removed.length;
	return db.transaction(async (tx) => {
		const stored = await lockResource(tx, resourceId);
		if (stored.textHash !== textHash) return false;
		await tx.execute(sql`
			UPDATE resource_content SET (tree, characters) = (${JSON.stringify(tree)}::jsonb, char_length(${content}::text))
			WHERE resource_id = ${resourceId}::uuid
		`);
		await tx.execute(sql`
			UPDATE resources SET text_hash = MD5(jsonb_build_array(original_lang, title, ${content}::text)::text), updated_at = NOW()
			WHERE id = ${resourceId}::uuid
		`);
		await tx.execute(sql`
			DELETE FROM resource_links
			WHERE source_resource_id = ${resourceId}::uuid AND normalized_url <> ALL(${sql.param(remaining)}::text[])
		`);
		await tx.execute(sql`
			UPDATE resource_derivations derivation SET
				input_hash = resource.text_hash,
				tree = CASE
					WHEN derivation.kind = 'translation' AND jsonb_array_length(derivation.tree->'children') = ${blocksBefore}::integer
					THEN jsonb_set(derivation.tree, '{children}', COALESCE((
						SELECT jsonb_agg(kept.block ORDER BY kept.position)
						FROM jsonb_array_elements(derivation.tree->'children') WITH ORDINALITY AS kept(block, position)
						WHERE kept.position - 1 <> ALL(${sql.param([...removed])}::integer[])
					), '[]'::jsonb))
					ELSE derivation.tree
				END,
				updated_at = NOW()
			FROM resources resource
			WHERE resource.id = ${resourceId}::uuid AND derivation.resource_id = resource.id AND derivation.input_hash = ${textHash}
		`);
		return true;
	});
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
	return db.transaction(async (tx) => {
		// A retried step whose commit already landed answers what that commit did, instead of writing again.
		const replayed = await committedPersistence(tx, target, requestId, runId);
		if (replayed) return replayed;
		const claim = await claimRow(tx, resource, target, blobExists);
		// A newer attempt that already committed did what these requests asked.
		if (claim.settled) return { ...claim.settled, derivations: [], ...(await fulfillRequests(tx, requestId, claim.resourceId)) };
		const required = await writeOriginal(tx, resource, target, claim, requestId);
		if (resource.hackerNewsId)
			await tx.execute(sql`
				INSERT INTO resource_keys AS stored (resource_id, scheme, value) VALUES (${claim.resourceId}::uuid, 'hackernews', ${resource.hackerNewsId})
				-- A thread Resource reacquired as its linked page no longer has the thread as its own id.
				ON CONFLICT (scheme, value) DO UPDATE SET preferred = false WHERE stored.resource_id = EXCLUDED.resource_id
			`);
		// Follow-ups read the committed row, which can differ from this draft; links stored before it existed now point to it.
		if (target.kind !== 'upload')
			await tx.execute(sql`
				UPDATE resource_links SET target_resource_id = ${claim.resourceId}::uuid
				WHERE normalized_url = ANY(${sql.param(linkedResourceUrls(resource.normalizedUrl, resource.resourceIdentifiers))}::text[])
				  AND target_resource_id IS NULL AND source_resource_id <> ${claim.resourceId}::uuid
			`);
		const fulfilled = await fulfillRequests(tx, requestId, claim.resourceId);
		// An upload read as a paper is that paper: a file Resource an earlier, unidentified attempt wrote for it goes, and
		// its search document with it.
		if (target.kind === 'draft' && target.uploadId) {
			const { rows } = await tx.execute<{ id: string }>(
				sql`DELETE FROM resources WHERE id = ${target.uploadId}::uuid AND stored_object_id = ${target.uploadId}::uuid RETURNING id::text`,
			);
			fulfilled.carriers.push(...rows.map(({ id }) => id));
		}
		// Whether content translates automatically depends on who asked, which fulfilling the requests just recorded.
		if (required)
			await requireDerivations(
				tx,
				claim.resourceId,
				runId,
				[...required, ...(await requiredTranslations(tx, claim.resourceId))],
				target.kind === 'existing' && !!target.rederive,
			);
		return {
			...committed(await lockResource(tx, claim.resourceId), claim.outcome),
			derivations: await heldDerivations(tx, claim.resourceId, runId),
			...fulfilled,
		};
	});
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
	const outcome: PersistOutcome =
		target.kind === 'existing' && stored.committedSeq > target.fence ? 'superseded' : lead.written ? 'written' : 'kept';
	const settled = await tx.execute<{ id: string; requester: string; status: string; parentResourceId: string | null }>(sql`
		SELECT settled.id::text, settled.requester, settled.status, settled.parent_resource_id::text AS "parentResourceId"
		FROM resource_requests lead
		JOIN resource_requests settled ON settled.target_key = lead.target_key AND settled.updated_at = lead.updated_at
		WHERE lead.id = ${requestId}::uuid AND settled.status = 'fulfilled'
	`);
	console.info({ tag: 'PERSIST', msg: 'Replayed a committed write', resource_id: stored.id, run_id: runId, outcome });
	return {
		...committed(stored, outcome),
		derivations: await heldDerivations(tx, stored.id, runId),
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
	root: StoredResource | null;
	outcome: PersistOutcome;
	subjectCandidates: Awaited<ReturnType<typeof findResourceCandidates>>[number];
	/** Set when a newer attempt already committed, so nothing is written. */
	settled?: ReturnType<typeof committed>;
}>;

/** Locks every identity the Resource and its subject are known by, then decides which row it is and whether its original is replaced. */
async function claimRow(
	tx: NodePgDatabase,
	resource: HostedResource,
	target: ResourcePersistenceTarget,
	blobExists: (contentHash: string) => Promise<boolean>,
): Promise<RowClaim> {
	const identities = [
		{ normalizedUrl: resource.normalizedUrl, identifiers: resource.resourceIdentifiers },
		...(resource.subject ? [resource.subject] : []),
	];
	await lockKeys(
		tx,
		'commonplot:resource:',
		identities.flatMap(({ normalizedUrl, identifiers }) => [
			...(normalizedUrl ? [`url:${normalizedUrl}`] : []),
			...identifiers.map(({ scheme, value }) => `id:${scheme}:${value}`),
		]),
	);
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
	const root = existingId ? await lockResourceIfAny(tx, existingId) : null;
	if (target.kind === 'existing' && !root) throw new Error(`Resource ${target.resourceId} was not found`);
	// Only a draft reaches here without a row: it takes the id its run chose before hosting its images.
	const resourceId = root?.id ?? existingId ?? (target.kind === 'draft' ? target.id : crypto.randomUUID());
	const fence = target.kind === 'existing' ? target.fence : null;
	if (root && fence !== null && root.committedSeq > fence) {
		console.info({
			tag: 'PERSIST',
			msg: 'Superseded by a newer acquisition',
			resource_id: resourceId,
			fence,
			committed: root.committedSeq,
		});
		return { resourceId, root, outcome: 'superseded', subjectCandidates, settled: committed(root, 'superseded') };
	}
	// An uploaded copy of a paper also replaces a stored original it far outgrows, such as an abstract.
	const outcome: PersistOutcome =
		target.kind === 'upload' ||
		!root?.hasOriginal ||
		(target.kind === 'existing' &&
			(target.force || stringifyMarkdown(resource.tree).length >= root.originalChars * MIN_REACQUIRED_CONTENT_RATIO)) ||
		(target.kind === 'draft' &&
			target.uploadId !== undefined &&
			stringifyMarkdown(resource.tree).length * MIN_REACQUIRED_CONTENT_RATIO > root.originalChars)
			? 'written'
			: 'kept';
	return { resourceId, root, outcome, subjectCandidates };
}

/**
 * Writes the original where the claim replaces it, returning the derivations other than translations that it needs; a
 * kept paper still gains the new version's identifiers and PDF, and needs none.
 */
async function writeOriginal(
	tx: NodePgDatabase,
	resource: HostedResource,
	target: ResourcePersistenceTarget,
	claim: RowClaim,
	requestId: string,
): Promise<Derivation[] | null> {
	const { resourceId, root, outcome, subjectCandidates } = claim;
	if (outcome === 'written') {
		const subject = soleOwner(subjectCandidates);
		const subjectResourceId = subject && subject.id !== resourceId && (await lockResource(tx, subject.id)).hasOriginal ? subject.id : null;
		return writeCanonicalResource(
			tx,
			resourceId,
			resource,
			root !== null,
			subjectResourceId,
			target.kind === 'existing' ? target.fence : null,
			requestId,
			target.kind === 'upload' ? target.objectId : null,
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
		if (resource.pdfHash && stringifyMarkdown(resource.tree).length >= root.originalChars * MIN_REACQUIRED_CONTENT_RATIO)
			await tx.execute(sql`UPDATE resources SET pdf_hash = ${resource.pdfHash} WHERE id = ${resourceId}::uuid AND pdf_hash IS NULL`);
	}
	return null;
}

function committed(stored: StoredResource, outcome: PersistOutcome) {
	if (!stored.textHash) throw new Error(`Resource ${stored.id} has no recorded original revision`);
	return { ...stored, textHash: stored.textHash, outcome };
}

/** Issue the next fencing token for reacquiring an existing Resource; call it inside the attempt's first durable step. */
export async function claimAcquisitionFence(db: NodePgDatabase, resourceId: string): Promise<number> {
	const { rows } = await db.execute<{ fence: number }>(sql`
		UPDATE resources SET acquisition_seq = acquisition_seq + 1 WHERE id = ${resourceId}::uuid RETURNING acquisition_seq AS fence
	`);
	if (!rows[0]) throw new NonRetryableError(`Resource ${resourceId} was not found`);
	return rows[0].fence;
}

/**
 * What a reacquisition starts from: an uploaded image's stored bytes, read again, or else the external URL and
 * identifiers. An image's caption is written in the language of whoever added it.
 */
export async function loadReacquisitionSource(db: NodePgDatabase, resourceId: string): Promise<AcquisitionInput> {
	const { rows } = await db.execute<{
		url: string | null;
		pdfHash: string | null;
		identifiers: unknown;
		kind: ResourceKind;
		fileType: string | null;
		imageHash: string | null;
		addedLang: string | null;
	}>(sql`
		SELECT resource.url, resource.pdf_hash AS "pdfHash", resource.kind, resource.file_type AS "fileType",
			(SELECT stored.content_hash FROM stored_objects stored WHERE stored.id = resource.stored_object_id AND stored.status = 'ready')
				AS "imageHash",
			-- An upload from before Resources recorded their adder is still its file's owner's.
			COALESCE(
				(SELECT adder.locale FROM "user" adder WHERE adder.id = resource.added_by_user_id),
				(SELECT owner.locale FROM stored_objects stored JOIN "user" owner ON owner.id = stored.user_id
				 WHERE stored.id = resource.stored_object_id)
			) AS "addedLang",
			COALESCE((
				SELECT jsonb_agg(jsonb_build_object('scheme', scheme, 'value', value, 'preferred', preferred)
					ORDER BY scheme, preferred DESC, value)
				-- A Hacker News thread that discussed it is not how it is fetched.
				FROM resource_keys WHERE resource_id = resource.id AND scheme <> 'url' AND (scheme <> 'hackernews' OR resource.resource_platform = 'hackernews')
			), '[]'::jsonb) AS identifiers
		FROM resources resource WHERE resource.id = ${resourceId}::uuid
	`);
	const stored = rows[0];
	if (!stored) throw new NonRetryableError(`Failed to fetch resource ${resourceId}: not found`);
	if (stored.kind === 'image' && stored.imageHash && stored.fileType)
		return { kind: 'storedImage', image: { contentHash: stored.imageHash, mediaType: stored.fileType, lang: stored.addedLang } };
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

/**
 * Where the PDF of a paper or a document is: stored by its bytes (its own, or the upload it is), or only linked,
 * a document at its own address. `hasPage` says its image is already a first page.
 */
export async function loadPaperPageSource(db: NodePgDatabase, resourceId: string) {
	const { rows } = await db.execute<{ pdfHash: string | null; pdfUrl: string | null; hasPage: boolean }>(sql`
		SELECT
			COALESCE(resource.pdf_hash, (
				SELECT stored.content_hash FROM stored_objects stored
				WHERE stored.id = resource.stored_object_id AND stored.status = 'ready' AND stored.media_type = ${PDF_MIME}
			)) AS "pdfHash",
			COALESCE(resource.kind_metadata->>'pdfUrl', CASE WHEN resource.kind = 'document' AND resource.file_type = ${PDF_MIME} THEN resource.url END) AS "pdfUrl",
			COALESCE(resource.og_image_url IS NOT NULL AND resource.og_image_width = ${PAPER_PAGE_SIZE.width}
				AND resource.og_image_height = ${PAPER_PAGE_SIZE.height}, false) AS "hasPage"
		FROM resources resource WHERE resource.id = ${resourceId}::uuid AND resource.kind IN ('paper', 'document')
	`);
	return rows[0] ?? null;
}

export async function writePaperPage(
	db: NodePgDatabase,
	resourceId: string,
	image: Readonly<{ deliveryUrl: string; width: number; height: number }>,
) {
	await db.execute(sql`
		UPDATE resources SET og_image_url = ${image.deliveryUrl}, og_image_width = ${image.width}, og_image_height = ${image.height},
			updated_at = NOW()
		WHERE id = ${resourceId}::uuid
	`);
}

const NO_PREVIEW = { url: null, width: null, height: null } as const;
/** Pages of one host sharing a preview before it counts as the site's card; fewer is a reused photo. */
const SITE_DEFAULT_PREVIEW_PAGES = 5;
const HOST_SQL = (url: SQL) => sql`lower(substring(${url} from '://([^/]+)'))`;
/** A hosted image's address ends with the hash of the source it was copied from, whoever it is kept for. */
const IMAGE_HASH_SUFFIX = /([a-f0-9]{64})\/public$/;
/** A hosted image's id as its address holds it, before the variant. */
const HOSTED_IMAGE_ID_SQL = sql`'/([A-Za-z0-9._-]+)/public'`;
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
	const [candidates = []] = target.existingId
		? []
		: await findResourceCandidates(db, [{ normalizedUrl: resource.normalizedUrl, identifiers: resource.resourceIdentifiers }]);
	const known =
		preview && resource.url && RESOURCE_KINDS[resource.kind].sitePreview
			? await db.execute(sql`
					SELECT 1 FROM site_default_images
					WHERE host = ${HOST_SQL(sql`${resource.url}::text`)} AND image_hash = ${hash('sha256', preview, 'hex')}
				`)
			: null;
	const stored = target.existingId ?? soleOwner(candidates)?.id;
	// `fresh`: no row has this id yet, so images kept under it belong to nothing unless this run writes it.
	return { resourceId: stored ?? crypto.randomUUID(), fresh: !stored, siteDefaultPreview: !!known?.rows.length };
}

/**
 * An article's preview is its own picture, not the site's. Icons and avatars are dropped, and
 * so is a share image enough other pages of the same host carry: that is the site's default
 * card. Each page keeps its own copy, so the copies are matched by the source they share. It is
 * recorded in `site_default_images` and cleared from the pages that had it.
 */
async function articlePreview(db: NodePgDatabase, resourceId: string, resource: HostedResource) {
	const { previewImageUrl: url, previewImageWidth: width, previewImageHeight: height } = resource;
	const preview = { url, width, height };
	const imageHash = url && IMAGE_HASH_SUFFIX.exec(url)?.[1];
	if (!url || !imageHash || !resource.url || !RESOURCE_KINDS[resource.kind].sitePreview) return preview;
	if (width !== null && height !== null && (width < 300 || height < 150)) return NO_PREVIEW;
	const host = HOST_SQL(sql`${resource.url}::text`);
	const known = await db.execute(sql`SELECT 1 FROM site_default_images WHERE host = ${host} AND image_hash = ${imageHash}`);
	if (known.rows.length) return NO_PREVIEW;
	const holders = sql`
		SELECT id FROM resources
		WHERE ${IMAGE_HASH_SQL(sql`og_image_url`)} = ${imageHash} AND id <> ${resourceId}::uuid
		  AND ${kindWhere(sql`kind`, 'sitePreview')} AND ${HOST_SQL(sql`url`)} = ${host}
	`;
	const recorded = await db.execute(sql`
		WITH recorded AS (
			INSERT INTO site_default_images (host, image_hash)
			SELECT ${host}, ${imageHash} WHERE (SELECT count(*) FROM (${holders}) holder) >= ${SITE_DEFAULT_PREVIEW_PAGES - 1}
			ON CONFLICT DO NOTHING
			RETURNING host
		), cleared AS (
			UPDATE resources SET og_image_url = NULL, og_image_width = NULL, og_image_height = NULL
			WHERE id IN (${holders}) AND EXISTS (SELECT 1 FROM recorded)
		)
		SELECT 1 FROM recorded
	`);
	return recorded.rows.length ? NO_PREVIEW : preview;
}

/**
 * The hosted images a Resource shows, as the ids Images knows them by: its preview, its attachments and the pictures of
 * its body and translations, and beside them each of its creators' accounts with the avatar it shows. What an owner
 * keeps beyond these, a later acquisition replaced.
 */
export async function loadShownImages(db: NodePgDatabase, resourceId: string) {
	const { rows } = await db.execute<{ shown: string[]; accounts: { scheme: string; value: string; avatar: string | null }[] }>(sql`
		WITH texts AS (
			SELECT COALESCE(resource.og_image_url, '') || ' ' || COALESCE(resource.kind_metadata::text, '') AS text
			FROM resources resource WHERE resource.id = ${resourceId}::uuid
			UNION ALL SELECT body.tree::text FROM resource_content body WHERE body.resource_id = ${resourceId}::uuid
			UNION ALL SELECT derived.tree::text FROM resource_derivations derived
			WHERE derived.resource_id = ${resourceId}::uuid AND derived.tree IS NOT NULL
		)
		SELECT
			COALESCE((SELECT array_agg(DISTINCT found[1]) FROM texts, regexp_matches(texts.text, ${HOSTED_IMAGE_ID_SQL}, 'g') found), '{}') AS shown,
			COALESCE((
				SELECT jsonb_agg(DISTINCT jsonb_build_object('scheme', account.scheme, 'value', account.value,
					'avatar', substring(account.profile->>'avatarUrl' from ${HOSTED_IMAGE_ID_SQL})))
				FROM resource_creators creator
				JOIN entity_keys account ON account.scheme = creator.account_scheme AND account.value = creator.account_value
				WHERE creator.resource_id = ${resourceId}::uuid
			), '[]'::jsonb) AS accounts
	`);
	return rows[0] ?? { shown: [], accounts: [] };
}

/**
 * A translation keeps its own copy of the original's pictures. Each takes what the original now says of where its
 * picture is hosted and how large it is, which is no part of the text: a translation stays as it was made.
 */
async function carryImagesToTranslations(db: NodePgDatabase, resourceId: string, tree: Root) {
	const pictures = bodyImagePresentations(tree);
	if (!pictures.size) return;
	const { rows } = await db.execute<{ lang: string; tree: Root }>(sql`
		SELECT lang, tree FROM resource_derivations
		WHERE resource_id = ${resourceId}::uuid AND kind = 'translation' AND tree IS NOT NULL
	`);
	for (const translation of rows) {
		if (!presentBodyImages(translation.tree, pictures)) continue;
		await db.execute(sql`
			UPDATE resource_derivations SET tree = ${JSON.stringify(translation.tree)}::jsonb
			WHERE resource_id = ${resourceId}::uuid AND kind = 'translation' AND lang = ${translation.lang}
		`);
	}
}

/**
 * Replaces a Resource's platform and paper ids and records its own URL; the Hacker News threads that discussed it stay. A URL it was known by before, its earlier URL or
 * one that redirected to it, stays as an alias. A key another Resource holds is left to it.
 */
async function writeResourceKeys(
	db: NodePgDatabase,
	resourceId: string,
	normalizedUrl: string | null,
	identifiers: NormalizedResource['resourceIdentifiers'],
	existing: boolean,
) {
	if (existing) {
		// Hacker News threads that discussed it stay; a thread Resource's own id is rewritten by `persistResolvedResource`.
		await db.execute(sql`DELETE FROM resource_keys WHERE resource_id = ${resourceId}::uuid AND scheme NOT IN ('url', 'hackernews')`);
		await db.execute(sql`
			UPDATE resource_keys SET preferred = false
			WHERE resource_id = ${resourceId}::uuid AND scheme = 'url' AND preferred AND value IS DISTINCT FROM ${normalizedUrl}
		`);
	}
	const keys = [...(normalizedUrl ? [{ scheme: 'url', value: normalizedUrl, preferred: true }] : []), ...identifiers];
	if (!keys.length) return;
	await db.execute(sql`
		INSERT INTO resource_keys AS stored (resource_id, scheme, value, preferred)
		SELECT ${resourceId}::uuid, scheme, value, preferred
		FROM jsonb_to_recordset(${JSON.stringify(keys)}::jsonb) AS incoming(scheme text, value text, preferred boolean)
		ON CONFLICT (scheme, value) DO UPDATE SET preferred = EXCLUDED.preferred WHERE stored.resource_id = EXCLUDED.resource_id
	`);
	if (!identifiers.length) return;
	const { rows: held } = await db.execute<{ scheme: string; value: string; holder: string }>(sql`
		SELECT stored.scheme, stored.value, stored.resource_id::text AS holder
		FROM resource_keys stored
		JOIN jsonb_to_recordset(${JSON.stringify(identifiers)}::jsonb) AS incoming(scheme text, value text) USING (scheme, value)
		WHERE stored.resource_id <> ${resourceId}::uuid
	`);
	for (const { scheme, value, holder } of held)
		console.warn({ tag: 'PERSIST', event: 'resource_duplicate', resource_id: resourceId, holder, scheme, value });
}

/**
 * Deletes the Resource, whose rows in every table that names it go with it, and says what it leaves outside the
 * database: the arXiv ids that own figures cut for it, and the carriers that discussed it, whose vectors name it.
 */
export async function deleteResource(
	db: NodePgDatabase,
	resourceId: string,
): Promise<{ deleted: boolean; arxivIds: string[]; carriers: string[] }> {
	return db.transaction(async (tx) => {
		const { rows: keys } = await tx.execute<{ value: string }>(
			sql`SELECT value FROM resource_keys WHERE resource_id = ${resourceId}::uuid AND scheme = 'arxiv'`,
		);
		const { rows: carriers } = await tx.execute<{ id: string }>(
			sql`SELECT id::text FROM resources WHERE subject_resource_id = ${resourceId}::uuid`,
		);
		const { rows: deleted } = await tx.execute<{ id: string }>(
			sql`DELETE FROM resources WHERE id = ${resourceId}::uuid RETURNING id::text`,
		);
		return { deleted: deleted.length > 0, arxivIds: keys.map((key) => key.value), carriers: carriers.map((carrier) => carrier.id) };
	});
}
