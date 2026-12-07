import { z } from 'zod';
import type { ReadDocument } from '../contracts/acquired-resource';
import { errorMessage, fetchJson } from '../services/response';

/** Every Discourse site names itself in its pages, whatever its domain. */
const GENERATOR = /<meta\s+name="generator"\s+content="Discourse\b/i;
/** A topic's address, under the site's root or a folder: `/t/<slug>/<id>`, with or without the slug or a post's number. */
const TOPIC_PATH = /^(.*)\/t\/(?:[^/]+\/)?(\d+)(?:\/\d+)?\/?$/;
/** The math plugin serves a formula as its TeX, which MathJax draws in the browser. */
const UNDRAWN_MATH = /<(span|div) class="math">([^<]*)<\/\1>/g;
const MAX_TOPIC_BYTES = 8 * 1024 * 1024;

const TopicSchema = z.object({
	created_at: z.string(),
	post_stream: z.object({
		posts: z.array(z.object({ post_number: z.number(), cooked: z.string(), username: z.string(), name: z.string().nullish() })),
	}),
});

/**
 * A Discourse topic as its first post. The page a crawler is served lists the replies beside it, which read as
 * part of the article, and names the author by account only; the site's JSON of the topic keeps each post apart.
 * Returns that post's HTML (with formulas as MathML carrying their TeX) and metadata; null for any other page or
 * when the topic JSON cannot be read.
 */
export async function readDiscourseTopic(
	html: string,
	url: string,
): Promise<{ cooked: string; read: Pick<ReadDocument, 'creators' | 'publishedDate'> } | null> {
	const { origin, pathname } = new URL(url);
	const [, folder, id] = TOPIC_PATH.exec(pathname) ?? [];
	if (!id || !GENERATOR.test(html)) return null;
	try {
		const topic = await fetchJson(`${origin}${folder}/t/${id}.json`, TopicSchema, {
			label: 'Discourse topic',
			timeoutMs: 10_000,
			maxBytes: MAX_TOPIC_BYTES,
		});
		const post = topic.post_stream.posts.find(({ post_number }) => post_number === 1);
		if (!post?.cooked.trim()) return null;
		const cooked = post.cooked.replace(
			UNDRAWN_MATH,
			(_, tag: string, tex: string) =>
				`<math data-latex="${tex.trim().replace(/"/g, '&quot;')}" display="${tag === 'div' ? 'block' : 'inline'}">${tex}</math>`,
		);
		return {
			cooked,
			read: {
				creators: [{ role: 'author', literal: post.name?.trim() || post.username }],
				publishedDate: topic.created_at,
			},
		};
	} catch (error) {
		console.warn({ tag: 'DISCOURSE', event: 'topic_unread', url, error: errorMessage(error) });
		return null;
	}
}
