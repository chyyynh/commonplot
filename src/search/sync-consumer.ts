import { z } from 'zod';
import { errorMessage } from '../lib/response';
import { withCoreDb } from '../store/db';
import { syncSearchDocuments } from './search-index';

const ResourceSearchSyncMessageSchema = z.object({ resourceId: z.uuid().toLowerCase() });

/**
 * Writes or deletes each queued Resource's vectors. This is all that writes the index, one batch at a time
 * (`maxConcurrency`), and whatever changes a Resource queues it after its commit: the last sync reads its last state.
 */
export async function consumeSearchSyncBatch(env: CoreEnv, batch: MessageBatch<unknown>): Promise<void> {
	const ids = new Set<string>();
	for (const message of batch.messages) {
		const input = ResourceSearchSyncMessageSchema.safeParse(message.body);
		if (input.success) ids.add(input.data.resourceId);
		else {
			console.warn({ tag: 'CORPUS_VECTORS', msg: 'Invalid resource sync message', message_id: message.id });
			message.ack();
		}
	}
	if (!ids.size) return;
	try {
		await withCoreDb(env, (db) => syncSearchDocuments(env, db, [...ids]));
	} catch (error) {
		// One embedding call covers the batch, so a failure retries every Resource in it.
		console.error({
			tag: 'CORPUS_VECTORS',
			msg: 'Resource sync failed',
			resource_ids: [...ids],
			attempt: Math.max(...batch.messages.map((message) => message.attempts)),
			error: errorMessage(error),
		});
		batch.retryAll();
	}
}
