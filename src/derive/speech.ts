// Speech, knowing nothing of what it reads: a passage's words into a stored MP3 clip in the one voice
// (`contracts/speech.ts`). Web decides what a Resource's passages are, who may have one made and what it costs them.
import { SPEECH_MODEL, SPEECH_VOICE } from '../contracts/speech';
import { speechKey } from '../contracts/storage-keys';
import { coreGatewayOptions, TEXT_GATEWAY } from '../lib/ai-model';

type SpeechEnv = Pick<CoreEnv, 'AI' | 'AI_GATEWAY_ENVIRONMENT' | 'R2'>;

/** A clip as it is stored. `made` is false for one that was there already. */
export type SpokenClip = { audio: Uint8Array<ArrayBuffer>; made: boolean };

/** Speech is clear at this size, half the voice's default. */
const CLIP_FORMAT = { codec: 'mp3', sample_rate: 24_000, bit_rate: 64_000 };

async function synthesize(env: SpeechEnv, text: string, language: string): Promise<Uint8Array<ArrayBuffer>> {
	const response = await env.AI.gateway(TEXT_GATEWAY).run(
		{
			provider: 'openrouter',
			endpoint: 'audio/speech',
			headers: { 'Content-Type': 'application/json' },
			query: {
				model: SPEECH_MODEL,
				input: text,
				voice: SPEECH_VOICE,
				response_format: 'mp3',
				provider: { options: { xai: { language, output_format: CLIP_FORMAT } } },
			},
		},
		coreGatewayOptions(env, { feature: 'speech' }, TEXT_GATEWAY),
	);
	if (!response.ok) throw new Error(`OpenRouter ${SPEECH_MODEL} failed with ${response.status}: ${(await response.text()).slice(0, 300)}`);
	// A clip is stored for good under its words' name, so only what is audio is kept.
	const type = response.headers.get('content-type');
	if (!type?.startsWith('audio/mpeg')) throw new Error(`OpenRouter ${SPEECH_MODEL} answered ${type}, not a clip`);
	const audio = new Uint8Array(await response.arrayBuffer());
	if (!audio.byteLength) throw new Error(`OpenRouter ${SPEECH_MODEL} answered an empty clip`);
	return audio;
}

/**
 * The clip `name` of `text` read as `language`, made and stored unless it is there already. A clip is never made
 * twice on purpose; two readers asking at once both make it, and the second write is the same words in the same voice.
 */
export async function speak(env: SpeechEnv, name: string, text: string, language: string): Promise<SpokenClip> {
	const key = speechKey(name);
	const stored = await env.R2.get(key);
	if (stored) return { audio: new Uint8Array(await stored.arrayBuffer()), made: false };
	const audio = await synthesize(env, text, language);
	await env.R2.put(key, audio, { httpMetadata: { contentType: 'audio/mpeg' } });
	console.info({ tag: 'CORE', msg: 'Clip spoken', clip: name, language, characters: text.length, bytes: audio.byteLength });
	return { audio, made: true };
}
