// Speech, knowing nothing of what it reads: a passage's words into a stored MP3 clip in the one voice
// (`contracts/speech.ts`). Web decides what a Resource's passages are, who may have one made and what it costs them.
import { SPEECH_MODEL, SPEECH_VOICE } from '../contracts/speech';
import { speechKey } from '../contracts/storage-keys';
import { coreGatewayOptions, TEXT_GATEWAY } from '../lib/ai-model';

type SpeechEnv = Pick<CoreEnv, 'AI' | 'AI_GATEWAY_ENVIRONMENT' | 'R2'>;

/** A clip as it is stored. `made` is false for one that was there already. */
export type SpokenClip = { audio: Uint8Array<ArrayBuffer>; made: boolean };

/** Speech is clear at this size, half the model's default. */
const CLIP_FORMAT = { codec: 'mp3', sample_rate: 24_000, bit_rate: 64_000 };
/** The catalog now and then refuses or answers nothing when several clips are asked for at once; a second ask is answered. */
const ATTEMPTS = 2;

async function synthesize(env: SpeechEnv, text: string, language: string): Promise<Uint8Array<ArrayBuffer>> {
	for (let attempt = 1; ; attempt++) {
		try {
			// A partner model of the catalog, which the binding's types do not list. It answers whole, with where the
			// clip waits: it cannot stream through the binding.
			const answer = (await env.AI.run(
				SPEECH_MODEL as keyof AiModels,
				{ text, language, voice_id: SPEECH_VOICE, output_format: CLIP_FORMAT } as never,
				coreGatewayOptions(env, { feature: 'speech' }, TEXT_GATEWAY),
			)) as { audio?: unknown; result?: { audio?: unknown } };
			const url = answer.result?.audio ?? answer.audio;
			if (typeof url !== 'string' || !url.startsWith('https://')) throw new Error(`${SPEECH_MODEL} answered without audio`);
			const response = await fetch(url);
			if (!response.ok) throw new Error(`${SPEECH_MODEL} clip not fetched: ${response.status}`);
			const audio = new Uint8Array(await response.arrayBuffer());
			if (!audio.byteLength) throw new Error(`${SPEECH_MODEL} answered an empty clip`);
			return audio;
		} catch (error) {
			if (attempt === ATTEMPTS) throw error;
			await scheduler.wait(800);
		}
	}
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
