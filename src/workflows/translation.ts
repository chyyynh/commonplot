// A Resource's content translation into one language: admission (automatic ones at write time, reader requests, the
// derivation sweep) and the durable Workflow that loads, translates and stores it. Titles are not translated here: each
// summary language's card carries its own. The translating itself is services/translation, which knows nothing of
// Resources.
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { z } from 'zod';
import { CONTENT_TRANSLATION_LANGS, type ContentTranslationLang } from '../contracts/languages';
import { coreExports, createInstances } from '../exports.ts';
import { errorMessage } from '../services/response';
import { failureReason, translateMarkdown } from '../services/translation';
import { STORAGE_STEP, stepJson } from '../services/workflow-step';
import { withCoreDb } from '../store/db';
import {
	claimTranslation,
	failDerivation,
	loadResourceTranslationInput,
	loadTranslationCandidate,
	persistMachineTranslation,
	settleOpenTranslation,
	TextHashSchema,
} from '../store/derivations';

const ResourceTranslationPayloadSchema = z.object({
	resourceId: z.uuid(),
	textHash: TextHashSchema,
	lang: z.enum(CONTENT_TRANSLATION_LANGS),
});
type ResourceTranslationPayload = z.infer<typeof ResourceTranslationPayloadSchema>;

// Admission: a translation's row is the job, and whoever claims it starts its next attempt. Write time, a reader and
// the sweep all claim the same row, so a translation runs once however many ask.

/** Attempt `attempt` of the `lang` translation of the text `textHash` names; its number makes its name new. */
export function translationInstance(resourceId: string, textHash: string, lang: ContentTranslationLang, attempt: number) {
	return {
		id: `rt-${lang}-${resourceId}-${textHash.slice(0, 16)}-${attempt}`,
		params: { resourceId, textHash, lang } satisfies ResourceTranslationPayload,
	};
}

/** Claims and starts the translation; true when this call started it, false when it is done or already on its way. */
export async function admitTranslation(db: NodePgDatabase, resourceId: string, textHash: string, lang: ContentTranslationLang) {
	const attempt = await claimTranslation(db, resourceId, textHash, lang);
	if (attempt === null) return false;
	// Failing here leaves the row claimed; the sweep starts the next attempt once its lease runs out.
	await createInstances(coreExports.ResourceTranslationV2Workflow, [translationInstance(resourceId, textHash, lang, attempt)]);
	return true;
}

/** A reader's request for a stored Resource's content in `lang`; the app Worker bills it when `admitted`. */
export async function requestContentTranslation(env: CoreEnv, resourceId: string, lang: ContentTranslationLang) {
	return withCoreDb(env, async (db) => {
		const candidate = await loadTranslationCandidate(db, resourceId, lang);
		if (!candidate?.hasContent) return { status: 'unavailable' as const };
		if (candidate.hasTranslatedContent) return { status: 'complete' as const };
		return { status: 'running' as const, admitted: await admitTranslation(db, resourceId, candidate.textHash, lang) };
	});
}

// The Workflow

export class ResourceTranslationV2Workflow extends WorkflowEntrypoint<CoreEnv, ResourceTranslationPayload> {
	async run(
		event: WorkflowEvent<ResourceTranslationPayload>,
		step: WorkflowStep,
	): Promise<{ status: 'complete' | 'skipped' | 'superseded'; resourceId: string }> {
		const payload = ResourceTranslationPayloadSchema.safeParse(event.payload);
		const resourceId = String(event.payload.resourceId);
		// Every run that publishes nothing ends here.
		const end = (status: 'skipped' | 'superseded', reason: string) => {
			console.info({ tag: 'RESOURCE_TRANSLATION', event: 'translation_outcome', outcome: status, reason, resource_id: resourceId });
			return { status, resourceId };
		};
		if (!payload.success) return end('skipped', 'stale-payload');
		const { textHash, lang } = payload.data;
		let corpus: boolean;
		try {
			const input = await stepJson(step, `load-resource-translation-input-${lang}-v6`, STORAGE_STEP, () =>
				withCoreDb(this.env, (db) => loadResourceTranslationInput(db, resourceId, lang)),
			);
			if (!input) return end('skipped', 'missing');
			if (input.textHash !== textHash) return end('superseded', 'superseded');
			const resource = input.resource;
			if (!resource.content.trim() || resource.hasTranslatedContent)
				return await this.settle(step, resourceId, textHash, lang, end('skipped', 'unneeded'));

			const content = await translateMarkdown(resource, lang, this.env, step);
			if (!content) return await this.settle(step, resourceId, textHash, lang, end('skipped', 'empty'));
			const persisted = await step.do(`persist-${lang.toLowerCase()}-translation-v3`, STORAGE_STEP, async () =>
				withCoreDb(this.env, (db) => persistMachineTranslation(db, resourceId, textHash, lang, content)),
			);
			if (!persisted) return end('superseded', 'persist-superseded');
			console.info({
				tag: 'RESOURCE_TRANSLATION',
				event: 'translation_outcome',
				outcome: 'persisted',
				resource_id: resourceId,
				lang,
				translated_characters: content.content.length,
			});
			await this.settle(step, resourceId, textHash, lang, null);
			corpus = resource.scope === 'corpus';
		} catch (error) {
			console.error({
				tag: 'RESOURCE_TRANSLATION',
				event: 'translation_outcome',
				outcome: 'failed',
				reason: failureReason(error),
				error: errorMessage(error),
				resource_id: resourceId,
				lang,
			});
			await step.do(`fail-open-translation-${lang.toLowerCase()}-v2`, STORAGE_STEP, () =>
				withCoreDb(this.env, (db) => failDerivation(db, resourceId, { kind: 'translation', lang }, textHash, failureReason(error))),
			);
			throw error;
		}
		// The translation is published, so a lost index handoff is logged rather than failing the run readers follow.
		if (corpus)
			await step
				.do('enqueue-translated-ai-search-sync-v1', STORAGE_STEP, async () => {
					await this.env.RESOURCE_SEARCH_SYNC_QUEUE.send({ resourceId });
				})
				.catch((error: unknown) => {
					console.error({ tag: 'RESOURCE_TRANSLATION', event: 'followup_dispatch_failed', error, resource_id: resourceId });
				});
		return { status: 'complete', resourceId };
	}

	/** Whatever this run left of its translation has nothing more coming from it. */
	private async settle<T>(step: WorkflowStep, resourceId: string, textHash: string, lang: ContentTranslationLang, result: T): Promise<T> {
		await step.do(`settle-open-translation-${lang.toLowerCase()}-v2`, STORAGE_STEP, () =>
			withCoreDb(this.env, (db) => settleOpenTranslation(db, resourceId, textHash, lang)),
		);
		return result;
	}
}
