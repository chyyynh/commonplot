import { z } from 'zod';
import type { ReadDocument } from '../contracts/acquired-resource';
import { errorMessage, fetchOk, readBoundedResponseText } from '../services/response';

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
 * Returns the page with that post as its whole body, each formula as the MathML that carries its TeX, and what
 * the JSON says of the post; null for any other page, or a topic whose JSON cannot be read, which is then read
 * as the page it is.
 */
export async function readDiscourseTopic(
	html: string,
	url: string,
): Promise<{ html: string; read: Pick<ReadDocument, 'creators' | 'publishedDate'> } | null> {
	const { origin, pathname } = new URL(url);
	const [, folder, id] = TOPIC_PATH.exec(pathname) ?? [];
	const bodyStart = html.search(/<body\b/i);
	const bodyEnd = html.lastIndexOf('</body>');
	if (!id || bodyStart < 0 || bodyEnd < bodyStart || !GENERATOR.test(html)) return null;
	try {
		const response = await fetchOk(`${origin}${folder}/t/${id}.json`, { label: 'Discourse topic', timeoutMs: 10_000 });
		const topic = TopicSchema.parse(JSON.parse(await readBoundedResponseText(response, MAX_TOPIC_BYTES, 'Discourse topic')));
		const post = topic.post_stream.posts.find(({ post_number }) => post_number === 1);
		if (!post?.cooked.trim()) return null;
		const cooked = post.cooked.replace(
			UNDRAWN_MATH,
			(_, tag: string, tex: string) =>
				`<math data-latex="${tex.trim().replace(/"/g, '&quot;')}" display="${tag === 'div' ? 'block' : 'inline'}">${tex}</math>`,
		);
		return {
			html: `${html.slice(0, bodyStart)}<body><article>${cooked}</article></body>${html.slice(bodyEnd + '</body>'.length)}`,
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
