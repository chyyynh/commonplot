// Jev, the classifier Core asks its closed questions: what a document is, which work, which entity a name means.
import { z } from 'zod';
import { coreGatewayOptions, type GatewayMetadata } from './ai-model';

const JEV_MODEL = 'typesafe/jev';

const LinkAnswerSchema = z.union([
	z.object({ choice: z.string(), probabilities: z.record(z.string(), z.number()) }),
	z.object({ noul: z.number() }),
]);
const JevResultSchema = z.object({
	result: z.object({
		answers: z.record(z.string(), LinkAnswerSchema),
		usage: z.object({ input_tokens: z.number() }),
		/** The version that answered: thresholds are tuned against one. */
		model: z.string().optional(),
	}),
});
export type JevQuestion =
	| { type: 'choice'; instructions: string; criteria: Record<string, string> }
	| { type: 'noul'; instructions: string };

/** One Jev call through the ingest gateway: each question's answer, and the input tokens it read. */
export async function askJev(env: CoreEnv, metadata: GatewayMetadata, state: string, questions: Record<string, JevQuestion>) {
	const { gateway, signal } = coreGatewayOptions(env, metadata);
	const { result } = JevResultSchema.parse(
		await env.AI.run(JEV_MODEL as keyof AiModels, { state, questions } as never, { gateway, signal }),
	);
	return result;
}

/** A choice question's likeliest answer and its probability; undefined when Jev gave none. */
export function mostLikely(probabilities: Record<string, number>): [answer: string, confidence: number] | undefined {
	return Object.entries(probabilities).sort((a, b) => b[1] - a[1])[0];
}
