/**
 * Markdown 解析与渲染工具。
 *
 * 预览渲染与大纲提取共用同一个 markdown-it 实例，
 * 并用统一的标题序号生成 DOM id，确保大纲能够准确跳转到预览标题。
 * 预览支持内嵌 HTML（经 DOMPurify 清洗）、GFM 任务列表与代码块语法高亮（highlight.js）。
 *
 * 实时编辑器的语法结构识别由 Lezer 语法树负责（见 markdownTree.ts），
 * 本模块仅负责 HTML 渲染输出（预览面板、实时模式表格/HTML 块 Widget）。
 */
import DOMPurify from "dompurify";
import hljs from "highlight.js/lib/common";
import MarkdownIt from "markdown-it";
import type { OutlineItem } from "../types";
import { parseFrontmatter } from "./frontmatter";
import {
  imageErrorText,
  resolveImageSource,
  type ImageContext,
} from "./images";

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

interface RenderEnv {
  [key: string]: unknown;
  headingIndex?: number;
  lineOffset?: number;
  workspace?: string | null;
  documentPath?: string | null;
}

/**
 * GFM 任务列表插件：识别列表项首个段落开头的 `[ ]` / `[x]` / `[X]`，
 * 移除标记文本并插入复选框。复选框带 `data-line`（原始文档 1 起始行号），
 * 供预览区点击回写对应源码行。
 */
function taskListPlugin(mdInstance: InstanceType<typeof MarkdownIt>) {
  mdInstance.core.ruler.after("inline", "task_lists", (state) => {
    const tokens = state.tokens;
    const env = (state.env ?? {}) as RenderEnv;
    const lineOffset = Number(env.lineOffset) || 0;
    for (let i = 0; i < tokens.length; i += 1) {
      const inline = tokens[i];
      if (inline.type !== "inline" || !inline.children) continue;
      // 仅匹配列表项的首个段落：list_item_open → paragraph_open → inline。
      const paragraphOpen = tokens[i - 1];
      const listItemOpen = tokens[i - 2];
      if (
        paragraphOpen?.type !== "paragraph_open" ||
        listItemOpen?.type !== "list_item_open"
      ) {
        continue;
      }
      const match = /^\[([ xX])\][ \t]+/.exec(inline.content);
      if (!match) continue;
      const firstChild = inline.children[0];
      if (!firstChild || firstChild.type !== "text") continue;
      if (!firstChild.content.startsWith(match[0])) continue;

      const checked = match[1].toLowerCase() === "x";
      firstChild.content = firstChild.content.slice(match[0].length);
      inline.content = inline.content.slice(match[0].length);

      const line = (inline.map ? inline.map[0] : 0) + lineOffset + 1;
      const checkbox = new state.Token("html_inline", "", 0);
      checkbox.content =
        `<input type="checkbox" class="task-list-checkbox" data-line="${line}"` +
        `${checked ? " checked" : ""}>`;
      inline.children.unshift(checkbox);

      listItemOpen.attrJoin("class", "task-list-item");
      // 找到包裹该列表项的列表容器并标记，便于移除任务项默认列表圆点。
      for (let j = i - 3; j >= 0; j -= 1) {
        const candidate = tokens[j];
        if (
          (candidate.type === "bullet_list_open" ||
            candidate.type === "ordered_list_open") &&
          candidate.level === listItemOpen.level - 1
        ) {
          const existing = String(candidate.attrGet("class") ?? "");
          if (!existing.split(/\s+/).includes("contains-task-list")) {
            candidate.attrJoin("class", "contains-task-list");
          }
          break;
        }
      }
    }
  });
}

// 开启 html 以支持 Markdown 中内嵌 HTML；输出前会经过 DOMPurify 清洗。
const md = new MarkdownIt({
  html: true,
  linkify: true,
  breaks: false,
  typographer: false,
  highlight: highlightCode,
});
md.use(taskListPlugin);

// 预览图片渲染：把工作区本地路径转换为 Tauri asset 协议地址；
// 无法解析或超出 Base64 限制时输出可读的回退占位样式。
md.renderer.rules.image = (tokens, idx, options, env, self) => {
  const token = tokens[idx];
  const srcAttr = token.attrGet("src");
  const rawSrc = typeof srcAttr === "string" ? srcAttr : "";
  const renderEnv = (env ?? {}) as RenderEnv;
  const context: ImageContext = {
    workspace: renderEnv.workspace ?? null,
    documentPath: renderEnv.documentPath ?? null,
  };
  const alt = self.renderInlineAsText(token.children ?? [], options, env);
  const resolved = resolveImageSource(rawSrc, context);
  if (resolved.status === "ok") {
    token.attrSet("src", resolved.src);
    token.attrSet("alt", alt);
    return self.renderToken(tokens, idx, options);
  }
  const label = alt || "图片";
  const reason = imageErrorText(resolved.reason);
  return (
    `<span class="md-image-fallback" title="${escapeHtml(`${label}：${reason}`)}">` +
    `🖼 ${escapeHtml(label)}（${escapeHtml(reason)}）</span>`
  );
};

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

/**
 * 使用与预览一致的策略清洗 HTML：
 * 移除脚本、事件属性与危险协议，保留 id、class、内联样式与任务复选框所需属性。
 */
export function sanitizeHtml(html: string): string {
  return DOMPurify.sanitize(html, {
    ADD_ATTR: ["id", "class", "style", "data-line", "checked", "disabled"],
    // 在 DOMPurify 默认协议白名单基础上允许 Tauri asset 协议（本地图片地址）。
    ALLOWED_URI_REGEXP:
      /^(?:(?:f|ht)tps?|mailto|tel|callto|sms|cid|xmpp|matrix|asset):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$)/i,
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
export function renderMarkdown(source: string, imageContext?: ImageContext): string {
  const frontmatter = parseFrontmatter(source);
  const body = frontmatter.hasFrontmatter ? frontmatter.body : source;
  const raw = md.render(body, {
    // 每次渲染都重置标题计数，保证 id 从 0 开始递增。
    headingIndex: 0,
    // 任务列表复选框的行号需要换算回包含 Frontmatter 的原始文档行号。
    lineOffset: frontmatter.hasFrontmatter ? frontmatter.lineOffset : 0,
    workspace: imageContext?.workspace ?? null,
    documentPath: imageContext?.documentPath ?? null,
  });
  const html = frontmatter.hasFrontmatter
    ? `${renderFrontmatterCard(frontmatter.yaml, frontmatter.fields)}${raw}`
    : raw;
  // 保留标题 id、高亮 class 与用户自定义内联样式，其余危险属性由 DOMPurify 过滤。
  return sanitizeHtml(html);
}

/**
 * 渲染单个 Markdown 块（例如实时模式中的表格片段），返回清洗后的 HTML。
 * 与预览共用同一个 markdown-it 实例与任务列表/表格/删除线规则。
 */
export function renderMarkdownBlock(source: string, imageContext?: ImageContext): string {
  const raw = md.render(source, {
    headingIndex: 0,
    lineOffset: 0,
    workspace: imageContext?.workspace ?? null,
    documentPath: imageContext?.documentPath ?? null,
  });
  return sanitizeHtml(raw);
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
