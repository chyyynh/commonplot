import type { WorkflowDynamicDelayContext } from 'cloudflare:workers';
import { z } from 'zod';
import type { ContentTranslationLang } from '../contracts/languages';

/**
 * Text models are OpenRouter slugs, run with the product's OpenRouter key stored on the `product-ai` gateway (BYOK),
 * so requests carry none. Workers AI and the gateway's Unified Billing cap requests per minute account-wide, which a
 * translation backlog exhausted for every caller; Workers AI keeps the embedding and entity models, on the ingest gateway.
 */
export const TEXT_GATEWAY = 'product-ai';
const INGEST_GATEWAY = 'core-ingest';

export const CORE_TEXT_MODEL = 'deepseek/deepseek-v4.1-flash-1017';

// DeepSeek defaults to high effort, and even `low` can think through a whole batch's output budget and leave no
// answer. Translation and summaries need no reasoning, so it is off.
export const CORE_TEXT_REASONING = 'none';

/** Shared writing conventions per content language, used by both full-text translation and image captions. */
export const WRITING_LANGUAGES = {
	'zh-Hant': {
		name: 'Taiwan Traditional Chinese',
		style: [
			"Write the Traditional Chinese used in Taiwan, with Taiwan's vocabulary: 新創公司, 機車, 載貨自行車, 城市移動, never 初創, 摩托車, 出行 or 貨物自行車. An original in Simplified Chinese becomes natural Taiwan Traditional Chinese",
			'Chinese prose uses full-width punctuation (，。；：！？、「」『』), not English half-width marks; symbols inside URLs, emails, code, version numbers, decimals and whole English phrases stay as written',
			'Leave no space before or after full-width punctuation',
			"Parentheses are half-width ( ), as Taiwan technical writing sets them, whatever they hold: one space outside each where a character or word sits next to it, none inside, and none against punctuation or a line's edge. 「ReSum (Wu et al., 2025) 是一種範式」, 「代理上下文最佳化 (ACON) 會壓縮」, 「這套工具 (去年推出) 現在已經免費。」; never 「ReSum（Wu et al., 2025）是」 or 「工具(去年推出)現在」",
			'Years, dates, times, amounts, percentages and measurements are Arabic numerals, as Taiwan news writes them: 2030 年, 11 月 9 日, 9,300 億韓元, 90%, 100 千瓦; never 二○三○年 or 二〇三〇年. Chinese numerals stay only in words built on them, such as 第三代, 一些 or 九成',
		],
	},
	en: {
		name: 'English',
		style: ['Use standard English punctuation and spacing.'],
	},
	ja: {
		name: 'Japanese',
		style: [
			'Write natural Japanese in the register of the original (である調 for articles, です・ます調 where the original addresses the reader), with full-width punctuation (、。「」『』（）) and no spaces between Japanese words; keep normal spaces inside Latin phrases. Never write Chinese.',
		],
	},
} as const satisfies Record<ContentTranslationLang, { name: string; style: readonly string[] }>;

export type GatewayMetadata = NonNullable<GatewayOptions['metadata']>;
type AiEnv = Pick<CoreEnv, 'AI' | 'AI_GATEWAY_ENVIRONMENT'>;

/** The longest one model call may take; a hung call otherwise holds its step until the step's own timeout. */
const AI_REQUEST_TIMEOUT_MS = 180_000;

/** Options for one model call, made right before it: the timeout starts here. */
export function coreGatewayOptions(env: Pick<CoreEnv, 'AI_GATEWAY_ENVIRONMENT'>, metadata: GatewayMetadata, id = INGEST_GATEWAY) {
	return {
		gateway: {
			id,
			collectLog: true,
			requestTimeoutMs: AI_REQUEST_TIMEOUT_MS,
			retries: { maxAttempts: 1 },
			metadata: { ...metadata, environment: env.AI_GATEWAY_ENVIRONMENT },
		} satisfies GatewayOptions,
		extraHeaders: { 'cf-aig-collect-log-payload': 'false' },
		signal: AbortSignal.timeout(AI_REQUEST_TIMEOUT_MS),
	};
}

type ChatRequest = {
	system: string;
	prompt: string;
	/** A picture the prompt is about, as a `data:` URL. */
	image?: string;
	temperature: number;
	maxTokens?: number;
	reasoning?: typeof CORE_TEXT_REASONING;
};

const ChatCompletionSchema = z.object({
	choices: z
		.array(
			z.object({
				message: z.object({ content: z.string().nullish() }),
				finish_reason: z.string().nullish(),
			}),
		)
		.min(1),
	usage: z.object({ prompt_tokens: z.number(), completion_tokens: z.number() }).partial().nullish(),
});

/** The reply was capped or did not parse as the requested object. */
export class AiOutputError extends Error {
	override readonly name = 'AiOutputError';
	readonly finishReason: string;
	readonly text: string;
	constructor(message: string, finishReason: string, text: string, options?: ErrorOptions) {
		super(message, options);
		this.finishReason = finishReason;
		this.text = text;
	}
}

/** A zod-validated object from `model` on OpenRouter; a capped or malformed reply throws `AiOutputError`. */
export async function generateObject<Schema extends z.ZodType>(
	env: AiEnv,
	model: string,
	metadata: GatewayMetadata,
	{ output, ...request }: ChatRequest & { output: { name: string; description?: string; schema: Schema } },
) {
	const { $schema: _, ...schema } = z.toJSONSchema(output.schema, { target: 'draft-07' });
	const response = await env.AI.gateway(TEXT_GATEWAY).run(
		{
			provider: 'openrouter',
			endpoint: 'chat/completions',
			headers: { 'Content-Type': 'application/json' },
			query: {
				model,
				messages: [
					{ role: 'system', content: request.system },
					{
						role: 'user',
						content: request.image
							? [
									{ type: 'text', text: request.prompt },
									{ type: 'image_url', image_url: { url: request.image } },
								]
							: request.prompt,
					},
				],
				temperature: request.temperature,
				...(request.maxTokens ? { max_tokens: request.maxTokens } : {}),
				...(request.reasoning === 'none' ? { reasoning: { enabled: false } } : {}),
				response_format: {
					type: 'json_schema',
					json_schema: { name: output.name, description: output.description, schema, strict: true },
				},
				// The provider that writes fastest rather than the cheapest: a run waits on its slowest call.
				provider: { require_parameters: true, sort: 'throughput' },
			},
		},
		coreGatewayOptions(env, metadata, TEXT_GATEWAY),
	);
	if (!response.ok) throw new Error(`OpenRouter ${model} failed with ${response.status}: ${(await response.text()).slice(0, 300)}`);
	const { choices, usage } = ChatCompletionSchema.parse(await response.json());
	const [{ message, finish_reason }] = choices as [(typeof choices)[number]];
	const text = message.content ?? '';
	const finishReason = finish_reason ?? 'stop';
	const outputTokens = usage?.completion_tokens;
	if (finishReason === 'length') throw new AiOutputError(`${output.name} hit its output token cap`, finishReason, text);
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch (error) {
		throw new AiOutputError(`${output.name} is not JSON`, finishReason, text, { cause: error });
	}
	const parsed = output.schema.safeParse(value);
	if (!parsed.success) {
		throw new AiOutputError(`${output.name} does not match its schema`, finishReason, text, { cause: parsed.error });
	}
	return { text, finishReason, outputTokens, output: parsed.data as z.output<Schema> };
}

export function aiRetryDelay({ ctx }: WorkflowDynamicDelayContext): number {
	// Delay already scales with attempt; use constant Workflow backoff to avoid multiplying it again.
	return ctx.attempt * 15_000;
}

/** Step retries for model calls. */
export const AI_STEP = { retries: { limit: 5, delay: aiRetryDelay, backoff: 'constant' }, timeout: '600 seconds' } as const;
