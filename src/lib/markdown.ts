/**
 * Markdown 解析与渲染工具。
 *
 * 预览渲染与大纲提取共用同一个 markdown-it 实例，
 * 并用统一的标题序号生成 DOM id，确保大纲能够准确跳转到预览标题。
 * 预览支持内嵌 HTML（经 DOMPurify 清洗）与代码块语法高亮（highlight.js）。
 */
import DOMPurify from "dompurify";
import hljs from "highlight.js/lib/common";
import MarkdownIt from "markdown-it";
import type { OutlineItem } from "../types";
import { parseFrontmatter } from "./frontmatter";

/** 转义文本用于安全插入 HTML。 */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** 使用 highlight.js 高亮围栏代码块；返回空字符串时由 markdown-it 自行转义输出。 */
function highlightCode(code: string, lang: string): string {
  const language = lang.trim().split(/\s+/)[0]?.toLowerCase();
  if (!language || !hljs.getLanguage(language)) return "";
  try {
    const highlighted = hljs.highlight(code, {
      language,
      ignoreIllegals: true,
    }).value;
    const safeLang = language.replace(/[^a-z0-9_-]/g, "");
    return `<pre class="hljs"><code class="language-${safeLang}">${highlighted}</code></pre>`;
  } catch {
    return "";
  }
}

// 开启 html 以支持 Markdown 中内嵌 HTML；输出前会经过 DOMPurify 清洗。
const md = new MarkdownIt({
  html: true,
  linkify: true,
  breaks: false,
  typographer: false,
  highlight: highlightCode,
});

/** 根据标题出现顺序生成预览区标题的唯一 id。 */
function headingId(index: number): string {
  return `preview-heading-${index}`;
}

// 渲染标题时注入自增 id，顺序与 extractOutline 中的编号保持一致。
md.renderer.rules.heading_open = (tokens, idx, options, env, self) => {
  const targetEnv = env as { headingIndex?: number };
  const index = targetEnv.headingIndex ?? 0;
  targetEnv.headingIndex = index + 1;
  tokens[idx].attrSet("id", headingId(index));
  return self.renderToken(tokens, idx, options);
};

/** 工作区中一段块级原始 HTML 在源码里的行范围（均为 0 起始，end 为开区间）。 */
export interface HtmlBlockRange {
  startLine: number;
  endLine: number;
  content: string;
}

/**
 * 提取文档中所有块级 HTML（`html_block` token）的位置与内容，
 * 供实时模式在不编辑该块时将其渲染为 HTML Widget。
 */
export function findHtmlBlocks(source: string): HtmlBlockRange[] {
  const frontmatter = parseFrontmatter(source);
  const body = frontmatter.hasFrontmatter ? frontmatter.body : source;
  const lineOffset = frontmatter.hasFrontmatter ? frontmatter.lineOffset : 0;
  const tokens = md.parse(body, {});
  const blocks: HtmlBlockRange[] = [];
  for (const token of tokens) {
    if (token.type !== "html_block" || !token.map) continue;
    blocks.push({
      // 行号换算回原始文档（包含 Frontmatter 行）。
      startLine: token.map[0] + lineOffset,
      endLine: token.map[1] + lineOffset,
      content: token.content,
    });
  }
  return blocks;
}

/**
 * 使用与预览一致的策略清洗 HTML：
 * 移除脚本、事件属性与危险协议，保留 id、class 与内联样式。
 */
export function sanitizeHtml(html: string): string {
  return DOMPurify.sanitize(html, {
    ADD_ATTR: ["id", "class", "style"],
  });
}

/** 去除标题文本中的行内 Markdown / HTML 标记，用于大纲显示。 */
function stripInlineMarkdown(raw: string): string {
  return raw
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/[*_~]/g, "")
    .trim();
}

/** 渲染只读的 Frontmatter 元数据卡片（折叠展示 YAML 原文）。 */
function renderFrontmatterCard(yaml: string, fields: string[]): string {
  const summary =
    fields.length > 0 ? `文档元数据 · ${fields.join("、")}` : "文档元数据";
  const content = yaml.trimEnd();
  return (
    `<details class="frontmatter-card">` +
    `<summary>${escapeHtml(summary)}</summary>` +
    `<pre class="frontmatter-yaml"><code>${escapeHtml(content)}</code></pre>` +
    `</details>\n`
  );
}

/**
 * 将 Markdown 源码渲染为安全 HTML 字符串。
 * YAML Frontmatter 会作为只读元数据卡片单独展示，仅正文交给 markdown-it 渲染；
 * 内嵌 HTML 会保留，但脚本、事件属性、危险协议等会被 DOMPurify 清除。
 */
export function renderMarkdown(source: string): string {
  const frontmatter = parseFrontmatter(source);
  const body = frontmatter.hasFrontmatter ? frontmatter.body : source;
  // 每次渲染都重置标题计数，保证 id 从 0 开始递增。
  const raw = md.render(body, { headingIndex: 0 });
  const html = frontmatter.hasFrontmatter
    ? `${renderFrontmatterCard(frontmatter.yaml, frontmatter.fields)}${raw}`
    : raw;
  // 保留标题 id、高亮 class 与用户自定义内联样式，其余危险属性由 DOMPurify 过滤。
  return sanitizeHtml(html);
}

/**
 * 从 Markdown 源码中提取标题大纲。
 * 只解析 Frontmatter 之后的正文，并把行号偏移回原始文档行号。
 */
export function extractOutline(source: string): OutlineItem[] {
  const frontmatter = parseFrontmatter(source);
  const body = frontmatter.hasFrontmatter ? frontmatter.body : source;
  const lineOffset = frontmatter.hasFrontmatter ? frontmatter.lineOffset : 0;
  const tokens = md.parse(body, {});
  const outline: OutlineItem[] = [];
  let index = 0;

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.type !== "heading_open") continue;
    const inlineToken = tokens[i + 1];
    const raw = inlineToken && inlineToken.type === "inline" ? inlineToken.content : "";
    outline.push({
      id: headingId(index),
      level: Number(token.tag.slice(1)) || 1,
      text: stripInlineMarkdown(raw) || "未命名标题",
      line: (token.map ? token.map[0] : 0) + lineOffset,
    });
    index += 1;
  }

  return outline;
}
