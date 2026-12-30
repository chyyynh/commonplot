import eld from 'eld/extrasmall';
import type { Root } from 'mdast';
import { visit } from 'unist-util-visit';

/**
 * The language an original is written in: `und` for one Core does not name, `zxx` for no words at all. A short or mixed
 * text the detector is not sure of is English. It says only "Chinese", so common words tell its two scripts apart.
 */
export function originalLanguage(title: string | null, tree: Root): string {
	const words = [title ?? ''];
	visit(tree, 'text', ({ value }) => {
		words.push(value);
	});
	const text = words
		.join('\n')
		.slice(0, 3_000)
		.replace(/https?:\/\/\S+|[@#]\w+/g, ' ');
	if (!/\p{L}/u.test(text)) return 'zxx';
	const detected = eld.detect(text);
	if (detected.language === 'zh') {
		const traditional = text.match(/[這個們來為時說對會國開發數點]/g)?.length ?? 0;
		const simplified = text.match(/[这个们来为时说对会国开发数点]/g)?.length ?? 0;
		return traditional > simplified ? 'zh-Hant' : 'zh-Hans';
	}
	if (['en', 'ja', 'ko'].includes(detected.language)) return detected.language;
	return detected.isReliable() ? 'und' : 'en';
}
