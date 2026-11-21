import type { WorkflowStep } from 'cloudflare:workers';
import { NonRetryableError } from 'cloudflare:workflows';
import type { BlockContent, PhrasingContent, Root } from 'mdast';
import { z } from 'zod';
import type { AcquiredResource, StoredImage } from '../contracts/acquired-resource';
import { LANGUAGES, type SummaryLang } from '../contracts/languages';
import { blobKey } from '../contracts/storage-keys';
import { AI_STEP, CORE_TEXT_MODEL, CORE_TEXT_REASONING, generateObject } from '../services/ai-model';

/** The picture a model reads: its longest side, which keeps small print legible without sending a camera's full frame. */
const READ_IMAGE_SIDE = 1568;
/** What is kept of the text in a picture; a page-long screenshot leads with its most prominent text. */
const IMAGE_TEXT_MAX_CHARS = 6_000;

const ImageReadingSchema = z.strictObject({
	caption: z.string().describe('What the picture shows, in one to three sentences.'),
	text: z.string().describe('The legible text written in the picture, exactly as written; empty when there is none.'),
});

const SYSTEM = `You describe a picture for a reading library, so that it can be found by search and understood without being seen.

caption: one to three plain sentences on what the picture shows: its subject and what kind of picture it is (a photograph, a screenshot of what, a chart of what, a diagram, an illustration). For a chart say what it measures and its main finding; for a screenshot say what app or page it is when that is visible. State only what is visible. Never name a person from their face.

text: every legible piece of text written in the picture, transcribed exactly, in its own language and reading order, one line or block per line. Never translate, correct or summarize it. When there is more than about ${IMAGE_TEXT_MAX_CHARS} characters, keep the most prominent. An empty string when the picture has no text.`;

/** The picture's size, and the picture as a JPEG small enough to read, in a `data:` URL. */
async function readableImage(env: CoreEnv, contentHash: string) {
	const stored = await env.R2.get(blobKey(contentHash));
	if (!stored) throw new NonRetryableError('Uploaded image is no longer stored');
	const bytes = await stored.arrayBuffer();
	const stream = () => new Blob([bytes]).stream();
	const [info, resized] = await Promise.all([
		env.IMAGES.info(stream()),
		env.IMAGES.input(stream())
			.transform({ width: READ_IMAGE_SIDE, height: READ_IMAGE_SIDE, fit: 'scale-down' })
			.output({ format: 'image/jpeg', quality: 85 }),
	]);
	const jpeg = await resized.response().arrayBuffer();
	return {
		size: 'width' in info ? { width: info.width, height: info.height } : null,
		url: `data:image/jpeg;base64,${Buffer.from(jpeg).toString('base64')}`,
	};
}

/** Lines of one block, each after the first on its own line. */
function lines(block: string): PhrasingContent[] {
	return block
		.split('\n')
		.map((line) => line.trim())
		.filter(Boolean)
		.flatMap((line, index): PhrasingContent[] =>
			index ? [{ type: 'break' }, { type: 'text', value: line }] : [{ type: 'text', value: line }],
		);
}

/** An image's body: what it shows, then the text written in it as a quotation. */
export function imageBody(caption: string, text: string): Root {
	const quoted = text
		.slice(0, IMAGE_TEXT_MAX_CHARS)
		.split(/\n{2,}/)
		.map((block): BlockContent => ({ type: 'paragraph', children: lines(block) }))
		.filter((block) => 'children' in block && block.children.length);
	return {
		type: 'root',
		children: [
			// One line: what follows the first blank line is the text written in the picture.
			{ type: 'paragraph', children: [{ type: 'text', value: caption.replace(/\s+/g, ' ').trim() }] },
			...(quoted.length ? [{ type: 'blockquote' as const, children: quoted }] : []),
		],
	};
}

/**
 * An uploaded image, read once: a model says what it shows and transcribes the text in it, which is the image's body.
 * An image has no title; its caption is written in its uploader's language.
 */
export async function stageStoredImage(
	env: CoreEnv,
	step: WorkflowStep,
	image: StoredImage,
	processingId: string,
): Promise<AcquiredResource> {
	const lang = (image.lang && image.lang in LANGUAGES ? image.lang : 'en') as SummaryLang;
	const reading = await step.do('read-image-v1', AI_STEP, async () => {
		const picture = await readableImage(env, image.contentHash);
		const { output } = await generateObject(
			env,
			CORE_TEXT_MODEL,
			{ feature: 'image-reading', processing_id: processingId },
			{
				system: SYSTEM,
				prompt: `Write the caption in ${LANGUAGES[lang].name}. ${LANGUAGES[lang].style}`.trim(),
				image: picture.url,
				temperature: 0,
				maxTokens: 8_000,
				reasoning: CORE_TEXT_REASONING,
				output: { name: 'image_reading', schema: ImageReadingSchema },
			},
		);
		return { ...output, size: picture.size };
	});
	if (!reading.caption.trim()) throw new NonRetryableError('The image could not be described');
	return {
		kind: 'image',
		resourcePlatform: null,
		resourceIdentifiers: [],
		url: null,
		title: null,
		summary: null,
		tree: imageBody(reading.caption, reading.text),
		source: 'File',
		publishedDate: null,
		creators: [],
		kindMetadata: reading.size,
		fileType: image.mediaType,
		previewImageUrl: null,
		subjectUrl: null,
	};
}
