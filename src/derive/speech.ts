// Speech, knowing nothing of what it reads: a passage's words into a stored MP3 clip in the one voice
// (`contracts/speech.ts`). Web decides what a Resource's passages are, who may have one made and what it costs them.
import { createEncoder } from 'wasm-media-encoders';
// A relative .wasm path is what the bundler loads as a compiled module.
import mp3Wasm from '../../node_modules/wasm-media-encoders/wasm/mp3.wasm';
import { SPEECH_MODEL, SPEECH_VOICE } from '../contracts/speech';
import { speechKey } from '../contracts/storage-keys';
import { coreGatewayOptions, TEXT_GATEWAY } from '../lib/ai-model';

type SpeechEnv = Pick<CoreEnv, 'AI' | 'AI_GATEWAY_ENVIRONMENT' | 'R2'>;

/** A clip as it is stored, and how long it takes to hear. `made` is false for one that was there already. */
export type SpokenClip = { audio: Uint8Array<ArrayBuffer>; seconds: number; made: boolean };

/** Mono, signed 16-bit little-endian samples. */
type Pcm = { samples: Int16Array; sampleRate: number };

/** The model's own rate, which a clip without a header is in. */
const PCM_SAMPLE_RATE = 24_000;
/** Speech is clear at this rate, an eighth of its PCM. */
const MP3_KBPS = 48;
/** Ten seconds at a time keeps the float copy small. */
const ENCODE_CHUNK_SAMPLES = PCM_SAMPLE_RATE * 10;

function pcmOf(bytes: Uint8Array<ArrayBuffer>, sampleRate: number): Pcm {
	return { samples: new Int16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 2)), sampleRate };
}

/** The samples of what the model answered: a `data:` URL of a WAV file, or of bare samples at the model's rate. */
function decodeSpeech(audio: unknown): Pcm {
	const comma = typeof audio === 'string' ? audio.indexOf(',') : -1;
	const mime = typeof audio === 'string' ? /^data:(audio\/[\w.-]+).*;base64$/iu.exec(audio.slice(0, Math.max(comma, 0)))?.[1] : undefined;
	if (typeof audio !== 'string' || !mime) throw new Error(`${SPEECH_MODEL} answered without audio`);
	const bytes = Uint8Array.from(atob(audio.slice(comma + 1)), (character) => character.charCodeAt(0));
	if (mime.toLowerCase() !== 'audio/wav') return pcmOf(bytes, PCM_SAMPLE_RATE);
	const view = new DataView(bytes.buffer);
	// RIFF chunks after the 12-byte header: `fmt ` says how the samples are written, `data` holds them.
	let format: { sampleRate: number } | undefined;
	for (let at = 12; at + 8 <= bytes.byteLength;) {
		const id = String.fromCharCode(...bytes.subarray(at, at + 4));
		const size = view.getUint32(at + 4, true);
		if (id === 'fmt ') {
			if (view.getUint16(at + 8, true) !== 1 || view.getUint16(at + 10, true) !== 1 || view.getUint16(at + 22, true) !== 16)
				throw new Error(`${SPEECH_MODEL} answered audio that is not mono 16-bit PCM`);
			format = { sampleRate: view.getUint32(at + 12, true) };
		} else if (id === 'data' && format) {
			// A streamed file's size can say more than it holds.
			return pcmOf(bytes.slice(at + 8, Math.min(at + 8 + size, bytes.byteLength)), format.sampleRate);
		}
		at += 8 + size + (size % 2);
	}
	throw new Error(`${SPEECH_MODEL} answered a WAV file without samples`);
}

async function mp3Of({ samples, sampleRate }: Pcm): Promise<Uint8Array<ArrayBuffer>> {
	const encoder = await createEncoder('audio/mpeg', mp3Wasm);
	encoder.configure({ channels: 1, sampleRate, bitrate: MP3_KBPS });
	const frames: Uint8Array<ArrayBuffer>[] = [];
	for (let start = 0; start < samples.length; start += ENCODE_CHUNK_SAMPLES) {
		const chunk = Float32Array.from(samples.subarray(start, start + ENCODE_CHUNK_SAMPLES), (sample) => sample / 32_768);
		// The encoder reuses its output buffer, so each result is copied.
		frames.push(new Uint8Array(encoder.encode([chunk])));
	}
	frames.push(new Uint8Array(encoder.finalize()));
	return new Uint8Array(await new Blob(frames).arrayBuffer());
}

/** The model is refused now and then when several clips are asked for at once; a second ask is answered. */
const ATTEMPTS = 2;

async function synthesize(env: SpeechEnv, text: string): Promise<Pcm> {
	for (let attempt = 1; ; attempt++) {
		try {
			// A partner model of the catalog, which the binding's types do not list. It answers whole: it cannot stream.
			const answer = (await env.AI.run(
				SPEECH_MODEL as keyof AiModels,
				{ text, voice: SPEECH_VOICE } as never,
				coreGatewayOptions(env, { feature: 'speech' }, TEXT_GATEWAY),
			)) as { audio?: unknown; result?: { audio?: unknown } };
			const pcm = decodeSpeech(answer.result?.audio ?? answer.audio);
			if (!pcm.samples.length) throw new Error(`${SPEECH_MODEL} answered an empty clip`);
			return pcm;
		} catch (error) {
			if (attempt === ATTEMPTS) throw error;
			await scheduler.wait(800);
		}
	}
}

/**
 * The clip `name` of `text`, made and stored unless it is there already. A clip is never made twice on purpose; two
 * readers asking at once both make it, and the second write is the same words in the same voice.
 */
export async function speak(env: SpeechEnv, name: string, text: string): Promise<SpokenClip> {
	const key = speechKey(name);
	const stored = await env.R2.get(key);
	if (stored)
		return { audio: new Uint8Array(await stored.arrayBuffer()), seconds: Number(stored.customMetadata?.seconds) || 0, made: false };
	const pcm = await synthesize(env, text);
	const seconds = Math.round((pcm.samples.length / pcm.sampleRate) * 100) / 100;
	const audio = await mp3Of(pcm);
	await env.R2.put(key, audio, { httpMetadata: { contentType: 'audio/mpeg' }, customMetadata: { seconds: String(seconds) } });
	console.info({ tag: 'CORE', msg: 'Clip spoken', clip: name, characters: text.length, seconds, bytes: audio.byteLength });
	return { audio, seconds, made: true };
}
