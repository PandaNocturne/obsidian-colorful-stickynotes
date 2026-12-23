/** 便笺 Markdown：拆分/写回正文，保留前置 YAML（颜色、归档、工作区等）。 */

const FRONTMATTER_RE = /^\uFEFF?---[\t ]*\r?\n[\s\S]*?\r?\n---(?:[\t ]*)(?:\r?\n|$)/;

export interface StickyMarkdownParts {
	/** 含起始 BOM、YAML 及结尾换行的完整前缀；无 YAML 时为空串。 */
	frontmatter: string;
	/** 编辑器可修改的正文。 */
	body: string;
}

/** 与插件现有 frontmatter 识别规则保持一致。 */
export function splitStickyMarkdown(source: string): StickyMarkdownParts {
	const match = source.match(FRONTMATTER_RE);
	if (!match) return { frontmatter: '', body: source };
	return {
		frontmatter: match[0],
		body: source.slice(match[0].length)
	};
}

/** 用最新磁盘内容的前缀拼接新正文，避免覆盖编辑期间被标签栏等改写的 YAML。 */
export function replaceStickyMarkdownBody(source: string, body: string): string {
	const { frontmatter } = splitStickyMarkdown(source);
	/* 仅含 YAML 且结尾无换行的文件：补分隔换行，避免正文粘在 --- 后破坏 frontmatter */
	const separator =
		frontmatter.length > 0 && body.length > 0 && !/[\r\n]$/.test(frontmatter) ? '\n' : '';
	return `${frontmatter}${separator}${body}`;
}
