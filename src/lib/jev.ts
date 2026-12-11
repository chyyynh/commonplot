// Jev, the classifier Core asks its closed questions: what a document is, which work, which entity a name means.
import { z } from 'zod';
import { coreGatewayOptions, type GatewayMetadata } from './ai-model';

const JEV_MODEL = 'typesafe/jev';
/** Jev reads this much of a text; its answers were measured on it. */
export const JEV_TEXT_CHARS = 3_000;
/** Maximum questions one `typesafe/jev` request accepts. */
export const JEV_MAX_QUESTIONS = 64;
export const JUDGE_STEP = { retries: { limit: 2, delay: '5 seconds', backoff: 'exponential' }, timeout: '60 seconds' } as const;

const ChoiceAnswerSchema = z.object({ choice: z.string(), probabilities: z.record(z.string(), z.number()) });
const NoulAnswerSchema = z.object({ noul: z.number() });
const LinkAnswerSchema = z.union([ChoiceAnswerSchema, NoulAnswerSchema]);
const JevResultSchema = z.object({
	result: z.object({
		answers: z.record(z.string(), LinkAnswerSchema),
		usage: z.object({ input_tokens: z.number() }),
		/** The version that answered: thresholds are tuned against one. */
		model: z.string().optional(),
	}),
});

export type JevChoiceQuestion = { type: 'choice'; instructions: string; criteria: Record<string, string> };
export type JevNoulQuestion = { type: 'noul'; instructions: string; criteria?: { true: string; false: string } };
export type JevQuestion = JevChoiceQuestion | JevNoulQuestion;
type JevAnswer<Q> = Q extends JevChoiceQuestion
	? z.infer<typeof ChoiceAnswerSchema>
	: Q extends JevNoulQuestion
		? z.infer<typeof NoulAnswerSchema>
		: z.infer<typeof LinkAnswerSchema>;

/** One Jev call through the ingest gateway: each question's typed answer, and the input tokens it read. */
export async function askJev<Q extends Record<string, JevQuestion | undefined>>(
	env: CoreEnv,
	metadata: GatewayMetadata,
	state: string,
	questions: Q,
): Promise<{ answers: { [K in keyof Q]?: JevAnswer<NonNullable<Q[K]>> }; usage: { input_tokens: number }; model?: string }> {
	const count = Object.values(questions).filter((question) => question !== undefined).length;
	if (count > JEV_MAX_QUESTIONS) throw new Error(`Jev accepts at most ${JEV_MAX_QUESTIONS} questions per call (got ${count})`);
	const { gateway, signal } = coreGatewayOptions(env, metadata);
	const { result } = JevResultSchema.parse(
		await env.AI.run(JEV_MODEL as keyof AiModels, { state, questions } as never, { gateway, signal }),
	);
	return result as { answers: { [K in keyof Q]?: JevAnswer<NonNullable<Q[K]>> }; usage: { input_tokens: number }; model?: string };
}

/** A choice question's likeliest answer and its probability; undefined when Jev gave none. */
export function mostLikely(probabilities: Record<string, number>): [answer: string, confidence: number] | undefined {
	return Object.entries(probabilities).sort((a, b) => b[1] - a[1])[0];
}
