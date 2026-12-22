/**
 * Sinote 统一 Markdown 渲染管线。
 *
 * 预览面板与实时模式的块级 Widget 共用本模块：同一 markdown-it 实例、
 * 同一插件集合、同一 DOMPurify 策略与同一渲染上下文。
 * 支持：CommonMark/GFM 主体、任务列表、脚注、高亮、上下标、标题属性、
 * 自定义容器、KaTeX 公式、Mermaid 代码块与 Wiki 链接。
 */
import DOMPurify from "dompurify";
import hljs from "highlight.js/lib/common";
import MarkdownIt from "markdown-it";
import container from "markdown-it-container";
import footnote from "markdown-it-footnote";
import mark from "markdown-it-mark";
import sub from "markdown-it-sub";
import sup from "markdown-it-sup";
import texmath from "markdown-it-texmath";
import type { OutlineItem } from "../../types";
import { parseFrontmatter } from "../frontmatter";
import {
  imageErrorText,
  resolveImageSource,
  type ImageContext,
} from "../images";
import type { MarkdownRenderContext } from "./context";

/** 转义文本用于安全插入 HTML。 */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function escapeAttr(value: string): string {
  return escapeHtml(value)
    .replace(/'/g, "&#39;")
    .replace(/\r/g, "&#13;")
    .replace(/\n/g, "&#10;")
    .replace(/\t/g, "&#9;");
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

export interface RenderEnv {
  [key: string]: unknown;
  renderId?: string;
  docId?: string;
  lineOffset?: number;
  workspace?: string | null;
  documentPath?: string | null;
}

/**
 * GFM 任务列表插件：识别列表项首个段落开头的 `[ ]` / `[x]` / `[X]`，
 * 移除标记文本并插入复选框。复选框带 `data-line`（原始文档 1 起始行号），
 * 供预览区或块级 Widget 点击回写对应源码行。
 */
function taskListPlugin(mdInstance: InstanceType<typeof MarkdownIt>) {
  mdInstance.core.ruler.after("inline", "task_lists", (state) => {
    const tokens = state.tokens;
    const env = (state.env ?? {}) as RenderEnv;
    const lineOffset = Number(env.lineOffset) || 0;
    for (let i = 0; i < tokens.length; i += 1) {
      const inline = tokens[i];
      if (inline.type !== "inline" || !inline.children) continue;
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

// ---------- 标题属性 ----------

const HEADING_ATTR_RE = /\s*\{([^{}\n]*)\}\s*$/;
const HEADING_ATTR_TOKEN_RE =
  /^(?:#([A-Za-z0-9_-]+)|\.([A-Za-z0-9_-]+)|data-([a-z0-9-]+)=(?:"([^"]*)"|'([^']*)'))$/;

interface HeadingAttrs {
  id?: string;
  classes: string[];
  dataAttrs: Array<[string, string]>;
}

function parseHeadingAttrsText(text: string): HeadingAttrs | null {
  const parts = text.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return null;
  const result: HeadingAttrs = { classes: [], dataAttrs: [] };
  for (const part of parts) {
    const match = HEADING_ATTR_TOKEN_RE.exec(part);
    if (!match) return null;
    if (match[1]) result.id = match[1];
    else if (match[2]) result.classes.push(match[2]);
    else if (match[3]) {
      const value = match[4] ?? match[5] ?? "";
      result.dataAttrs.push([`data-${match[3]}`, value]);
    }
  }
  return result;
}

type MdToken = {
  type: string;
  tag: string;
  nesting: number;
  content: string;
  info: string;
  meta?: unknown;
  children?: MdToken[] | null;
  map?: [number, number] | null;
  attrSet(name: string, value: string): void;
  attrJoin(name: string, value: string): void;
  attrGet(name: string): string | number | null;
};

function stripHeadingAttrSuffix(inline: MdToken, suffix: string) {
  if (inline.content.endsWith(suffix)) {
    inline.content = inline.content.slice(0, -suffix.length).trimEnd();
  }
  const children = inline.children ?? [];
  for (let i = children.length - 1; i >= 0; i -= 1) {
    const child = children[i];
    if (child.type === "text" && child.content.includes(suffix)) {
      const index = child.content.lastIndexOf(suffix);
      child.content = (child.content.slice(0, index) + child.content.slice(index + suffix.length)).trimEnd();
      break;
    }
  }
}

function headingAttributesPlugin(mdInstance: InstanceType<typeof MarkdownIt>) {
  mdInstance.core.ruler.after("inline", "heading_attributes", (state) => {
    const tokens = state.tokens;
    const env = (state.env ?? {}) as RenderEnv;
    const renderId = String(env.renderId ?? "preview").replace(/[^A-Za-z0-9_-]/g, "");
    const seenIds = new Set<string>();
    let headingIndex = 0;

    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (token.type !== "heading_open") continue;
      const inline = tokens[i + 1];
      let attrs: HeadingAttrs = { classes: [], dataAttrs: [] };
      if (inline && inline.type === "inline") {
        const match = HEADING_ATTR_RE.exec(inline.content);
        if (match) {
          const parsed = parseHeadingAttrsText(match[1]);
          if (parsed) {
            attrs = parsed;
            stripHeadingAttrSuffix(inline, match[0]);
          }
        }
      }
      let id = attrs.id ?? `${renderId || "preview"}-heading-${headingIndex}`;
      const baseId = id;
      let suffix = 2;
      while (seenIds.has(id)) {
        id = `${baseId}-${suffix}`;
        suffix += 1;
      }
      seenIds.add(id);
      token.attrSet("id", id);
      if (attrs.classes.length > 0) {
        token.attrJoin("class", attrs.classes.join(" "));
      }
      for (const [key, value] of attrs.dataAttrs) {
        token.attrSet(key, value);
      }
      headingIndex += 1;
    }
  });
}

// ---------- 自定义容器 ----------

const CONTAINER_TYPES = ["note", "tip", "info", "warning", "danger", "details", "quote", "example"] as const;
const CONTAINER_TYPE_SET = new Set<string>(CONTAINER_TYPES);

function containerPlugin(mdInstance: InstanceType<typeof MarkdownIt>) {
  container(mdInstance, "sinote", {
    marker: ":",
    validate(params: string) {
      const type = params.trim().split(/\s+/, 1)[0] ?? "";
      return CONTAINER_TYPE_SET.has(type);
    },
    render(tokens, idx) {
      const token = tokens[idx];
      if (token.nesting === 1) {
        const parts = token.info.trim().split(/\s+/);
        const type = parts.shift() ?? "note";
        const title = parts.join(" ");
        if (type === "details") {
          return (
            `<details class="md-container md-container-details" open>` +
            `<summary class="md-container-title">${escapeHtml(title || "详情")}</summary>` +
            `<div class="md-container-body">`
          );
        }
        return (
          `<div class="md-container md-container-${type}">` +
          (title ? `<div class="md-container-title">${escapeHtml(title)}</div>` : "") +
          `<div class="md-container-body">`
        );
      }
      const openType = token.type.replace(/_close$/, "_open");
      const openToken = tokens
        .slice(0, idx)
        .reverse()
        .find((item) => item.type === openType && item.nesting === 1);
      if (openToken && (openToken.info.trim().split(/\s+/, 1)[0] ?? "") === "details") {
        return `</div></details>`;
      }
      return `</div></div>`;
    },
  });
}

// ---------- Wiki 链接 ----------

export interface WikiTarget {
  page: string;
  heading?: string;
  label: string;
}

export function parseWikiInner(raw: string): WikiTarget | null {
  const inner = raw.trim();
  if (!inner || inner.includes("\n") || inner.includes("[") || inner.includes("]")) return null;
  const pipeIndex = inner.indexOf("|");
  const pagePart = (pipeIndex >= 0 ? inner.slice(0, pipeIndex) : inner).trim();
  const alias = (pipeIndex >= 0 ? inner.slice(pipeIndex + 1) : "").trim();
  if (!pagePart) return null;
  const hashIndex = pagePart.indexOf("#");
  const page = (hashIndex >= 0 ? pagePart.slice(0, hashIndex) : pagePart).trim();
  const heading = hashIndex >= 0 ? pagePart.slice(hashIndex + 1).trim() : "";
  if (!page) return null;
  return {
    page,
    heading: heading || undefined,
    label: alias || (heading ? `${page}#${heading}` : page),
  };
}

export function renderWikiAnchorHtml(target: WikiTarget): string {
  const headingAttr = target.heading ? ` data-wiki-heading="${escapeAttr(target.heading)}"` : "";
  return (
    `<a class="wiki-link" href="#" data-wiki-target="${escapeAttr(target.page)}"${headingAttr}>` +
    `${escapeHtml(target.label)}</a>`
  );
}

function wikiLinkPlugin(mdInstance: InstanceType<typeof MarkdownIt>) {
  const rule = (
    state: {
      src: string;
      pos: number;
      posMax: number;
      push: (type: string, tag: string, nesting: 0 | 1 | -1) => MdToken;
    },
    silent: boolean,
  ) => {
    const start = state.pos;
    if (state.src.charCodeAt(start) !== 0x5b || state.src.charCodeAt(start + 1) !== 0x5b) {
      return false;
    }
    const close = state.src.indexOf("]]", start + 2);
    if (close < 0 || close + 2 > state.posMax) return false;
    const target = parseWikiInner(state.src.slice(start + 2, close));
    if (!target) return false;
    if (!silent) {
      const token = state.push("wiki_link", "a", 0);
      token.meta = target;
      token.content = target.label;
    }
    state.pos = close + 2;
    return true;
  };
  mdInstance.inline.ruler.before("link", "wiki_link", rule);
  mdInstance.renderer.rules.wiki_link = ((tokens: Array<{ meta?: unknown }>, idx: number) => {
    const target = tokens[idx].meta as unknown as WikiTarget;
    return renderWikiAnchorHtml(target);
  }) as never;
}

// ---------- 数学公式占位符 ----------

export function renderMathPlaceholder(tex: string, displayMode: boolean): string {
  const className = displayMode ? "md-math-block" : "md-math-inline";
  return (
    `<span class="${className}" data-tex="${escapeAttr(tex)}"` +
    `${displayMode ? ' data-display="true"' : ""}></span>`
  );
}

function mathPlugin(mdInstance: InstanceType<typeof MarkdownIt>) {
  const engine = {
    renderToString: () => "",
  };
  texmath(mdInstance as unknown as never, {
    engine,
    delimiters: ["dollars", "brackets"],
    katexOptions: {
      throwOnError: false,
      strict: "ignore",
      trust: false,
    },
  });
  const mathRenderer = (displayMode: boolean) =>
    (tokens: Array<{ content: string }>, idx: number) =>
      renderMathPlaceholder(tokens[idx].content, displayMode);
  mdInstance.renderer.rules.math_inline = mathRenderer(false) as never;
  mdInstance.renderer.rules.math_inline_double = mathRenderer(true) as never;
  mdInstance.renderer.rules.math_block = mathRenderer(true) as never;
  mdInstance.renderer.rules.math_block_eqno = mathRenderer(true) as never;
}

// ---------- 主实例与渲染规则 ----------

const md = new MarkdownIt({
  html: true,
  linkify: true,
  breaks: false,
  typographer: false,
  highlight: highlightCode,
});

md.use(taskListPlugin);
md.use(headingAttributesPlugin);
md.use(footnote);
md.use(mark);
md.use(sub);
md.use(sup);
containerPlugin(md);
wikiLinkPlugin(md);
mathPlugin(md);

// Mermaid 围栏代码块：输出占位块，由 DOM 增强层异步渲染 SVG。
const defaultFenceRule = md.renderer.rules.fence;
md.renderer.rules.fence = (tokens, idx, options, env, self) => {
  const token = tokens[idx];
  const info = token.info.trim().split(/\s+/, 1)[0]?.toLowerCase() ?? "";
  if (info === "mermaid") {
    return (
      `<div class="mermaid-block" data-mermaid-source="${escapeAttr(token.content)}">` +
      `<pre class="mermaid-source">${escapeHtml(token.content)}</pre></div>\n`
    );
  }
  if (defaultFenceRule) {
    return defaultFenceRule(tokens, idx, options, env, self);
  }
  return self.renderToken(tokens, idx, options);
};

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

/**
 * 使用统一的 HTML 清洗策略：移除脚本、事件属性与危险协议，
 * 保留 id、class、内联样式、公式/图表占位节点与交互所需的 data-* 属性。
 */
export function sanitizeHtml(html: string): string {
  return DOMPurify.sanitize(html, {
    ADD_ATTR: [
      "id",
      "class",
      "style",
      "data-line",
      "checked",
      "disabled",
      "data-tex",
      "data-display",
      "data-mermaid-source",
      "data-wiki-target",
      "data-wiki-heading",
      "data-footnote-label",
    ],
    ALLOWED_URI_REGEXP:
      /^(?:(?:f|ht)tps?|mailto|tel|callto|sms|cid|xmpp|matrix|asset):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$)/i,
  });
}

/** 去除标题文本中的行内 Markdown / HTML 标记，用于大纲显示。 */
function stripInlineMarkdown(raw: string): string {
  return raw
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_m, page: string, alias?: string) => alias || page)
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/[*_~=]/g, "")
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

function makeRenderEnv(
  frontmatterLineOffset: number,
  imageContext: MarkdownRenderContext | undefined,
  defaultRenderId: string,
): RenderEnv {
  const renderId = imageContext?.renderId ?? defaultRenderId;
  return {
    renderId,
    docId: renderId,
    lineOffset: frontmatterLineOffset,
    workspace: imageContext?.workspace ?? null,
    documentPath: imageContext?.documentPath ?? null,
  };
}

/**
 * 将 Markdown 源码渲染为安全 HTML 字符串。
 * YAML Frontmatter 作为只读元数据卡片展示，正文由统一 markdown-it 管线渲染。
 */
export function renderMarkdown(
  source: string,
  imageContext?: MarkdownRenderContext,
): string {
  const frontmatter = parseFrontmatter(source);
  const body = frontmatter.hasFrontmatter ? frontmatter.body : source;
  const raw = md.render(
    body,
    makeRenderEnv(
      frontmatter.hasFrontmatter ? frontmatter.lineOffset : 0,
      imageContext,
      "preview",
    ) as never,
  );
  const html = frontmatter.hasFrontmatter
    ? `${renderFrontmatterCard(frontmatter.yaml, frontmatter.fields)}${raw}`
    : raw;
  return sanitizeHtml(html);
}

/**
 * 渲染单个 Markdown 块（表格、容器、公式块、Mermaid、HTML 块等），
 * 与预览共用同一个 markdown-it 实例、插件集合与清洗策略。
 */
export function renderMarkdownBlock(
  source: string,
  imageContext?: MarkdownRenderContext,
): string {
  const raw = md.render(source, makeRenderEnv(0, imageContext, "live-block") as never);
  return sanitizeHtml(raw);
}

/** 渲染实时模式中的脚注定义块，与预览脚注条目使用一致的排版样式。 */
export function renderFootnoteDefinitionBlock(
  source: string,
  imageContext?: MarkdownRenderContext,
): string {
  const lines = source.split("\n");
  const match = /^\s*\[\^([^\]\s]+)\]:\s?(.*)$/.exec(lines[0] ?? "");
  if (!match) return "";
  const label = match[1];
  const body = [match[2] ?? "", ...lines.slice(1)].join("\n").trim();
  const bodyHtml = body
    ? sanitizeHtml(
        md.render(body, makeRenderEnv(0, imageContext, "live-footnote") as never),
      )
    : "";
  return (
    `<div class="footnote-definition" data-footnote-label="${escapeAttr(label)}">` +
    `<div class="footnote-definition-label">[${escapeHtml(label)}]</div>` +
    `<div class="footnote-definition-body">${bodyHtml}</div>` +
    `</div>`
  );
}

/** 实时模式行内数学公式占位 HTML（与预览共用占位标记）。 */
export function renderInlineMathHtml(tex: string, displayMode: boolean): string {
  return renderMathPlaceholder(tex, displayMode);
}

/** 实时模式行内脚注引用 HTML，点击由共享事件委托跳转到定义行。 */
export function renderFootnoteRefHtml(label: string): string {
  return (
    `<sup class="footnote-ref cm-live-footnote-ref">` +
    `<a href="#" data-footnote-label="${escapeAttr(label)}">[${escapeHtml(label)}]</a>` +
    `</sup>`
  );
}

/**
 * 从 Markdown 源码中提取标题大纲。
 * 复用同一 markdown-it 实例的标题属性解析结果，保证大纲 id 与预览标题一致。
 */
export function extractOutline(source: string): OutlineItem[] {
  const frontmatter = parseFrontmatter(source);
  const body = frontmatter.hasFrontmatter ? frontmatter.body : source;
  const lineOffset = frontmatter.hasFrontmatter ? frontmatter.lineOffset : 0;
  const env: RenderEnv = { renderId: "preview" };
  const tokens = md.parse(body, env as never);
  const outline: OutlineItem[] = [];
  let index = 0;

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.type !== "heading_open") continue;
    const inlineToken = tokens[i + 1];
    const raw = inlineToken && inlineToken.type === "inline" ? inlineToken.content : "";
    const id = String(token.attrGet("id") ?? `preview-heading-${index}`);
    outline.push({
      id,
      level: Number(token.tag.slice(1)) || 1,
      text: stripInlineMarkdown(raw) || "未命名标题",
      line: (token.map ? token.map[0] : 0) + lineOffset,
    });
    index += 1;
  }

  return outline;
}
