import { z } from 'zod';
import { ResourceUrlSchema } from './resource-url';

const ResourceDraftTargetSchema = z.strictObject({
	kind: z.literal('draft'),
	url: ResourceUrlSchema.max(2_048),
	// Not strict: requests queued before hints dropped `originalLang` or `summary` may still carry them.
	sourceHints: z.object({ publishedDate: z.iso.datetime().optional() }).optional(),
});

const ReacquireTargetSchema = z.strictObject({
	kind: z.literal('reacquire'),
	/** Replace the stored original even when the new one is less complete or much shorter. */
	force: z.boolean().optional(),
	/** Derive the cards and translations again even when the text is unchanged, e.g. after their prompts changed. */
	rederive: z.boolean().optional(),
	/** The language an uploaded image's caption is written in. */
	lang: z.string().max(35).optional(),
	resourceId: z.uuid(),
});

/** What a request asks Core to acquire; who asked lives on the request row. */
const RequestTargetSchema = z.discriminatedUnion('kind', [ReacquireTargetSchema, ResourceDraftTargetSchema]);

export type RequestTarget = z.infer<typeof RequestTargetSchema>;

/** Who asked for a Resource: a monitor, a user's import or upload, or a resync. */
const REQUESTERS = ['monitor', 'user', 'resync'] as const;

const lead = { requestId: z.uuid(), requester: z.enum(REQUESTERS) };

/** A workflow acquires for the request it leads, and settles every request waiting on the same key. */
export const ResourceProcessingTargetSchema = z.discriminatedUnion('kind', [
	ReacquireTargetSchema.extend(lead),
	ResourceDraftTargetSchema.extend(lead),
]);

export type ResourceProcessingTarget = z.infer<typeof ResourceProcessingTargetSchema>;

export const ResourceImportDispatchSchema = z.strictObject({
	/** The import's request UUID, which Web also uses to track its progress. */
	requestId: z.uuid(),
	/** Ignored: Web 1.8.38, live while this deploys, still sends who asked. Goes in the next release. */
	userId: z.string().optional(),
	/** A link to fetch, or an upload's Resource, which Web made with the upload, to read from its file. */
	payload: z.discriminatedUnion('kind', [
		ResourceDraftTargetSchema.pick({ kind: true, url: true }),
		ReacquireTargetSchema.pick({ kind: true, resourceId: true }),
	]),
});

export const SourceResourceDraftSchema = ResourceDraftTargetSchema.pick({ url: true, sourceHints: true });
export type SourceResourceDraft = z.infer<typeof SourceResourceDraftSchema>;
