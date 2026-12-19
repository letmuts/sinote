/**
 * Markdown 编辑器组件，基于 CodeMirror 6。
 *
 * 支持两种显示形态：
 * - 源码编辑：显示完整 Markdown 源码并高亮语法与代码块
 * - 实时模式（livePreview）：单栏直接在 Markdown 上编辑，当前行显示源码，
 *   其他行隐藏语法标记并按渲染后的排版显示（类似 Obsidian 实时预览）
 *
 * 组件对外暴露 `jumpToLine` 和 `focus` 方法，供大纲点击与搜索跳转调用；
 * 内容和光标位置变化通过回调同步给父组件。
 */
import { forwardRef, useEffect, useImperativeHandle, useRef } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Compartment, EditorState, StateField, type Range } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  drawSelection,
  dropCursor,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { languages } from "@codemirror/language-data";
import { markdown } from "@codemirror/lang-markdown";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags } from "@lezer/highlight";
import { parseFrontmatter, type FrontmatterInfo } from "../lib/frontmatter";
import { findHtmlBlocks, sanitizeHtml, type HtmlBlockRange } from "../lib/markdown";

/** 编辑器实例暴露给父组件的命令式方法。 */
export interface EditorHandle {
  /** 跳转到指定行（1 起始）并将该行滚动到视图中间。 */
  jumpToLine: (line: number) => void;
  focus: () => void;
}

interface EditorProps {
  /** 受控的 Markdown 文本。 */
  value: string;
  /** 是否启用单栏实时渲染模式。 */
  livePreview?: boolean;
  /** 编辑器首次挂载时定位到的行号（1 起始），用于模式切换后恢复浏览位置。 */
  initialLine?: number;
  onChange: (value: string) => void;
  /** 光标所在行变化回调（1 起始行号），用于联动大纲高亮与阅读进度。 */
  onCursorLine?: (line: number) => void;
}

/** 计算文本中指定行号（1 起始）的行首字符偏移量，超出范围时取首/末行。 */
function lineStartOffset(text: string, lineNumber: number): number {
  const lines = text.split("\n");
  const clamped = Math.max(1, Math.min(Math.floor(lineNumber) || 1, lines.length));
  let offset = 0;
  for (let i = 0; i < clamped - 1; i += 1) {
    offset += lines[i].length + 1;
  }
  return offset;
}

// 编辑器外观主题：颜色全部引用 CSS 变量，以自动适配浅色/深色主题。
const editorTheme = EditorView.theme({
  "&": {
    height: "100%",
    backgroundColor: "var(--editor-bg)",
    color: "var(--text-primary)",
    fontSize: "var(--editor-font-size)",
  },
  ".cm-scroller": {
    fontFamily: "var(--font-mono)",
    lineHeight: "1.75",
    overflow: "auto",
  },
  ".cm-content": {
    padding: "26px 32px 90px",
    caretColor: "var(--accent)",
  },
  ".cm-gutters": {
    backgroundColor: "var(--editor-bg)",
    color: "var(--text-faint)",
    border: "none",
    paddingLeft: "10px",
  },
  ".cm-lineNumbers .cm-gutterElement": {
    padding: "0 8px 0 4px",
    minWidth: "28px",
  },
  ".cm-activeLine": {
    backgroundColor: "var(--active-line)",
  },
  ".cm-activeLineGutter": {
    backgroundColor: "var(--active-line)",
    color: "var(--text-muted)",
  },
  ".cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection": {
    backgroundColor: "var(--selection)",
  },
  ".cm-cursor, .cm-dropCursor": {
    borderLeftColor: "var(--accent)",
    borderLeftWidth: "2px",
  },
  ".cm-focused": {
    outline: "none",
  },
});

// Markdown 与代码块语法高亮样式。
const markdownHighlightStyle = HighlightStyle.define([
  { tag: tags.heading, color: "var(--syntax-heading)", fontWeight: "700" },
  { tag: tags.strong, color: "var(--syntax-strong)", fontWeight: "700" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.link, color: "var(--accent)", textDecoration: "underline" },
  { tag: tags.url, color: "var(--text-muted)" },
  { tag: tags.monospace, color: "var(--syntax-code)" },
  { tag: tags.quote, color: "var(--text-muted)", fontStyle: "italic" },
  { tag: tags.list, color: "var(--syntax-mark)" },
  { tag: tags.meta, color: "var(--syntax-mark)" },
  { tag: tags.contentSeparator, color: "var(--text-faint)" },
  // 代码块内嵌语言高亮使用的常见 token
  { tag: [tags.keyword, tags.operator, tags.bool, tags.null], color: "var(--syntax-keyword)" },
  { tag: [tags.string], color: "var(--syntax-string)" },
  { tag: [tags.comment], color: "var(--syntax-comment)", fontStyle: "italic" },
  { tag: [tags.number], color: "var(--syntax-number)" },
  { tag: [tags.typeName, tags.className], color: "var(--syntax-type)" },
  { tag: [tags.propertyName, tags.variableName], color: "var(--syntax-property)" },
]);

// ---------- 实时模式（单栏直编）装饰 ----------

/** 单条 CodeMirror 装饰范围，用于统一收集后排序。 */
type DecoRange = Range<Decoration>;

/** 代码围栏行的占位小组件（非当前行时显示语言标签）。 */
class CodeFenceWidget extends WidgetType {
  constructor(private readonly label: string) {
    super();
  }

  eq(other: WidgetType): boolean {
    return other instanceof CodeFenceWidget && other.label === this.label;
  }

  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "cm-live-fence-label";
    span.textContent = this.label;
    return span;
  }
}

/** 图片语法的占位小组件（非当前行时显示图片说明）。 */
class ImageWidget extends WidgetType {
  constructor(private readonly alt: string) {
    super();
  }

  eq(other: WidgetType): boolean {
    return other instanceof ImageWidget && other.alt === this.alt;
  }

  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "cm-live-image-widget";
    span.textContent = this.alt ? `🖼 ${this.alt}` : "🖼 图片";
    return span;
  }
}

/** 分隔线占位小组件。 */
class HrWidget extends WidgetType {
  eq(other: WidgetType): boolean {
    return other instanceof HrWidget;
  }

  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "cm-live-hr-widget";
    return span;
  }
}

/** 不安全的 HTML 片段被过滤后显示的占位提示。 */
class FilteredHtmlWidget extends WidgetType {
  eq(other: WidgetType): boolean {
    return other instanceof FilteredHtmlWidget;
  }

  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "cm-live-html-filtered";
    span.textContent = "已过滤 HTML";
    return span;
  }
}

/** 行内 `<br>` 标签在编辑器中的可视化占位。 */
class BrWidget extends WidgetType {
  eq(other: WidgetType): boolean {
    return other instanceof BrWidget;
  }

  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "cm-live-html-br";
    span.textContent = "↵";
    span.title = "换行";
    return span;
  }
}

/** 绑定 HTML Widget 内链接点击：统一拦截并交给系统浏览器打开。 */
function bindHtmlLinkClicks(root: HTMLElement) {
  root.addEventListener("click", (event) => {
    const target = event.target as HTMLElement | null;
    const anchor = target?.closest?.("a");
    if (!anchor) return;
    const href = anchor.getAttribute("href");
    if (!href) return;
    event.preventDefault();
    event.stopPropagation();
    if (href.startsWith("#")) return;
    void openUrl(href).catch(() => undefined);
  });
}

/** 行内 HTML 片段 Widget：显示经 DOMPurify 清洗后的渲染结果。 */
class HtmlInlineWidget extends WidgetType {
  constructor(private readonly html: string) {
    super();
  }

  eq(other: WidgetType): boolean {
    return other instanceof HtmlInlineWidget && other.html === this.html;
  }

  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "cm-live-html-inline";
    span.innerHTML = this.html;
    bindHtmlLinkClicks(span);
    return span;
  }
}

/**
 * 块级 HTML Widget：显示经 DOMPurify 清洗后的整块 HTML。
 * 点击非交互区域（非 summary / 链接 / 表单控件）时跳转到源码起始行进行编辑。
 */
class HtmlBlockWidget extends WidgetType {
  constructor(
    private readonly html: string,
    private readonly startLine: number,
  ) {
    super();
  }

  eq(other: WidgetType): boolean {
    return (
      other instanceof HtmlBlockWidget &&
      other.html === this.html &&
      other.startLine === this.startLine
    );
  }

  get estimatedHeight(): number {
    return Math.max(32, this.html.split("\n").length * 26 + 20);
  }

  toDOM(view: EditorView): HTMLElement {
    const wrapper = document.createElement("div");
    wrapper.className = "markdown-body cm-live-html-block";
    wrapper.innerHTML = this.html;
    wrapper.title = "点击编辑 HTML 源码";
    bindHtmlLinkClicks(wrapper);
    wrapper.addEventListener("mousedown", (event) => {
      const target = event.target as HTMLElement | null;
      // 允许 details 折叠、链接、按钮与表单控件保持正常交互。
      if (target?.closest("summary, button, input, select, textarea, label, a")) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      this.revealSource(view);
    });
    return wrapper;
  }

  private revealSource(view: EditorView) {
    const line = Math.max(1, Math.min(this.startLine, view.state.doc.lines));
    const pos = view.state.doc.line(line).from;
    view.dispatch({
      selection: { anchor: pos },
      effects: EditorView.scrollIntoView(pos, { y: "center" }),
    });
    view.focus();
  }
}

/**
 * 实时模式下的 Frontmatter 提示 Widget。
 * 实时模式不展示或编辑 YAML 内容，只用一行提示标识该文档包含元数据，
 * 并注明可在编辑或分栏模式下查看与编辑。
 */
class FrontmatterWidget extends WidgetType {
  constructor(
    private readonly fields: string[],
    private readonly lineCount: number,
  ) {
    super();
  }

  eq(other: WidgetType): boolean {
    return (
      other instanceof FrontmatterWidget &&
      other.lineCount === this.lineCount &&
      other.fields.join("\u0000") === this.fields.join("\u0000")
    );
  }

  get estimatedHeight(): number {
    return 44;
  }

  toDOM(): HTMLElement {
    const wrapper = document.createElement("div");
    wrapper.className = "cm-live-frontmatter-indicator";
    wrapper.title = "该文档包含 YAML Frontmatter 元数据，可在编辑或分栏模式下查看与编辑";

    const badge = document.createElement("span");
    badge.className = "cm-live-frontmatter-badge";
    badge.textContent = "YAML 元数据";

    const text = document.createElement("span");
    text.className = "cm-live-frontmatter-text";
    text.textContent =
      this.fields.length > 0
        ? `文档包含元数据：${this.fields.join("、")}`
        : "文档包含元数据";

    const hint = document.createElement("span");
    hint.className = "cm-live-frontmatter-hint";
    hint.textContent = "切换到编辑或分栏模式可编辑";

    wrapper.append(badge, text, hint);
    return wrapper;
  }
}

/**
 * 为一行中的行内 Markdown（行内代码、加粗、斜体、删除线、链接、图片）
 * 生成装饰：隐藏语法标记并给内容应用对应样式，使其看起来像渲染后的文本。
 */
function addInlineDecorations(text: string, lineFrom: number, out: DecoRange[]) {
  const occupied: Array<[number, number]> = [];
  const overlaps = (start: number, end: number) =>
    occupied.some(([a, b]) => start < b && end > a);
  const occupy = (start: number, end: number) => occupied.push([start, end]);

  // 行内代码：`code`
  for (const match of text.matchAll(/`([^`\n]+)`/g)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    if (overlaps(start, end)) continue;
    occupy(start, end);
    out.push(Decoration.replace({}).range(lineFrom + start, lineFrom + start + 1));
    out.push(
      Decoration.mark({ class: "cm-live-inline-code" }).range(
        lineFrom + start + 1,
        lineFrom + end - 1,
      ),
    );
    out.push(Decoration.replace({}).range(lineFrom + end - 1, lineFrom + end));
  }

  // HTML 注释：非当前行直接隐藏（预览中同样不显示）。
  for (const match of text.matchAll(/<!--[\s\S]*?-->/g)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    if (overlaps(start, end)) continue;
    occupy(start, end);
    out.push(Decoration.replace({}).range(lineFrom + start, lineFrom + end));
  }

  // 成对行内 HTML 标签：<mark>text</mark>、<span style="...">text</span> 等。
  for (const match of text.matchAll(
    /<([a-zA-Z][a-zA-Z0-9-]*)(?:\s[^<>]*?)?>[\s\S]*?<\/\1>/g,
  )) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    if (overlaps(start, end)) continue;
    occupy(start, end);
    const safe = sanitizeHtml(match[0]);
    const widget = safe.trim()
      ? new HtmlInlineWidget(safe)
      : new FilteredHtmlWidget();
    out.push(Decoration.replace({ widget }).range(lineFrom + start, lineFrom + end));
  }

  // 独立行内 HTML 标签：<br>、<img>、<input> 等。
  for (const match of text.matchAll(/<[a-zA-Z][a-zA-Z0-9-]*(?:\s[^<>]*?)?\/?>/g)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    if (overlaps(start, end)) continue;
    occupy(start, end);
    if (/^<br\s*\/?>$/i.test(match[0])) {
      out.push(
        Decoration.replace({ widget: new BrWidget() }).range(
          lineFrom + start,
          lineFrom + end,
        ),
      );
      continue;
    }
    const safe = sanitizeHtml(match[0]);
    const widget = safe.trim()
      ? new HtmlInlineWidget(safe)
      : new FilteredHtmlWidget();
    out.push(Decoration.replace({ widget }).range(lineFrom + start, lineFrom + end));
  }

  // 加粗：**text** 或 __text__
  for (const match of text.matchAll(/(\*\*|__)([^*_\n]+?)\1/g)) {
    const start = match.index ?? 0;
    const marker = match[1];
    const end = start + match[0].length;
    if (overlaps(start, end)) continue;
    occupy(start, end);
    const contentStart = start + marker.length;
    const contentEnd = end - marker.length;
    out.push(Decoration.replace({}).range(lineFrom + start, lineFrom + contentStart));
    out.push(
      Decoration.mark({ class: "cm-live-bold" }).range(
        lineFrom + contentStart,
        lineFrom + contentEnd,
      ),
    );
    out.push(Decoration.replace({}).range(lineFrom + contentEnd, lineFrom + end));
  }

  // 斜体：*text* 或 _text_（避免匹配单词内部的 _）
  for (const match of text.matchAll(/(?<![\w*_])(\*|_)([^*_\n]+?)\1(?![\w*_])/g)) {
    const start = match.index ?? 0;
    const marker = match[1];
    const end = start + match[0].length;
    if (overlaps(start, end)) continue;
    occupy(start, end);
    const contentStart = start + marker.length;
    const contentEnd = end - marker.length;
    out.push(Decoration.replace({}).range(lineFrom + start, lineFrom + contentStart));
    out.push(
      Decoration.mark({ class: "cm-live-italic" }).range(
        lineFrom + contentStart,
        lineFrom + contentEnd,
      ),
    );
    out.push(Decoration.replace({}).range(lineFrom + contentEnd, lineFrom + end));
  }

  // 删除线：~~text~~
  for (const match of text.matchAll(/~~([^~\n]+?)~~/g)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    if (overlaps(start, end)) continue;
    occupy(start, end);
    out.push(Decoration.replace({}).range(lineFrom + start, lineFrom + start + 2));
    out.push(
      Decoration.mark({ class: "cm-live-strike" }).range(
        lineFrom + start + 2,
        lineFrom + end - 2,
      ),
    );
    out.push(Decoration.replace({}).range(lineFrom + end - 2, lineFrom + end));
  }

  // 链接 [text](url) 与图片 ![alt](url)
  for (const match of text.matchAll(/(!?)\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    if (overlaps(start, end)) continue;
    occupy(start, end);
    if (match[1] === "!") {
      out.push(
        Decoration.replace({ widget: new ImageWidget(match[2]) }).range(
          lineFrom + start,
          lineFrom + end,
        ),
      );
      continue;
    }
    const labelStart = start + 1;
    const labelEnd = labelStart + match[2].length;
    out.push(Decoration.replace({}).range(lineFrom + start, lineFrom + labelStart));
    if (match[2].length > 0) {
      out.push(
        Decoration.mark({ class: "cm-live-link" }).range(
          lineFrom + labelStart,
          lineFrom + labelEnd,
        ),
      );
    }
    out.push(Decoration.replace({}).range(lineFrom + labelEnd, lineFrom + end));
  }
}

// 按文档对象缓存块级 HTML 范围：光标移动时文档对象不变，可避免重复解析。
const htmlBlockCache = new WeakMap<object, HtmlBlockRange[]>();
// 按文档对象缓存 Frontmatter 解析结果。
const frontmatterCache = new WeakMap<object, FrontmatterInfo>();

/** 获取指定文档对象的 Frontmatter 解析结果（带缓存）。 */
function getFrontmatter(doc: EditorState["doc"]): FrontmatterInfo {
  let info = frontmatterCache.get(doc);
  if (!info) {
    info = parseFrontmatter(doc.toString());
    frontmatterCache.set(doc, info);
  }
  return info;
}

/**
 * 遍历文档行，为实时模式生成整套装饰。
 * 光标/选区所在行/HTML 块保留原始 Markdown 便于编辑，其余内容则隐藏语法标记并应用排版样式；
 * 块级 HTML 在不编辑时渲染为清洗后的 HTML Widget，行内 HTML 替换为行内 Widget。
 */
function buildLiveDecorations(view: EditorView): DecorationSet {
  const doc = view.state.doc;
  const ranges: DecoRange[] = [];
  const activeLines = new Set<number>();

  // 记录当前光标或选区覆盖的行（选区过大时最多处理 100 行，避免性能问题）。
  for (const selection of view.state.selection.ranges) {
    const startLine = doc.lineAt(selection.from).number;
    const endLine = doc.lineAt(selection.to).number;
    const limit = Math.min(endLine, startLine + 100);
    for (let n = startLine; n <= limit; n += 1) activeLines.add(n);
  }

  const visibleRanges = view.visibleRanges;
  const isLineVisible = (from: number, to: number) =>
    visibleRanges.some((range) => from <= range.to && to >= range.from);

  // 块级 HTML 行由 StateField 负责替换为块级 Widget（插件不能提供块级装饰），
  // 这里只标记这些行，跳过普通 Markdown 行内装饰，避免与块级替换重叠。
  let blocks = htmlBlockCache.get(doc);
  if (!blocks) {
    blocks = findHtmlBlocks(doc.toString());
    htmlBlockCache.set(doc, blocks);
  }
  const htmlBlockLines = new Set<number>();
  for (const block of blocks) {
    const start = Math.min(block.startLine + 1, doc.lines);
    const end = Math.max(start, Math.min(block.endLine, doc.lines));
    for (let n = start; n <= end; n += 1) htmlBlockLines.add(n);
  }

  // 实时模式下 Frontmatter 由 StateField 替换为元数据提示 Widget，
  // 这里同样跳过这些行，避免把 `---` 当作水平分隔线处理。
  const frontmatter = getFrontmatter(doc);
  if (frontmatter.hasFrontmatter) {
    const last = Math.min(frontmatter.endLine, doc.lines);
    for (let n = 1; n <= last; n += 1) htmlBlockLines.add(n);
  }

  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  for (let n = 1; n <= doc.lines; n += 1) {
    const line = doc.line(n);
    const text = line.text;
    // 块级 HTML 行已由 Widget 替换或需要完整显示源码，跳过普通 Markdown 装饰。
    if (htmlBlockLines.has(n)) continue;
    const visibleLine = isLineVisible(line.from, line.to);
    const active = activeLines.has(n);

    // 处理围栏代码块起止标记，并记录代码块内部行。
    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(text);
    if (!inFence && fenceMatch) {
      inFence = true;
      fenceChar = fenceMatch[1][0];
      fenceLen = fenceMatch[1].length;
      if (visibleLine) {
        ranges.push(Decoration.line({ class: "cm-live-code-fence" }).range(line.from));
        if (!active && line.length > 0) {
          const info = fenceMatch[2].trim();
          ranges.push(
            Decoration.replace({
              widget: new CodeFenceWidget(info ? `代码 · ${info}` : "代码"),
            }).range(line.from, line.to),
          );
        }
      }
      continue;
    }

    if (inFence) {
      const trimmed = text.trim();
      const isClose =
        trimmed.length >= fenceLen &&
        trimmed[0] === fenceChar &&
        trimmed.split("").every((ch) => ch === fenceChar);
      if (isClose) {
        inFence = false;
        if (visibleLine) {
          ranges.push(Decoration.line({ class: "cm-live-code-fence" }).range(line.from));
          if (!active && line.length > 0) {
            ranges.push(
              Decoration.replace({ widget: new CodeFenceWidget("代码结束") }).range(
                line.from,
                line.to,
              ),
            );
          }
        }
        continue;
      }
      if (visibleLine) {
        ranges.push(Decoration.line({ class: "cm-live-code-line" }).range(line.from));
      }
      continue;
    }

    if (!visibleLine) continue;

    // 标题：应用字号/粗细样式，非当前行隐藏 `#` 前缀。
    const headingMatch = /^\s{0,3}(#{1,6})(?:[ \t]+|$)/.exec(text);
    if (headingMatch) {
      const level = headingMatch[1].length;
      ranges.push(Decoration.line({ class: `cm-live-h${level}` }).range(line.from));
      if (!active) {
        ranges.push(
          Decoration.replace({}).range(line.from, line.from + headingMatch[0].length),
        );
      }
    } else {
      // 引用块：添加左边框样式，非当前行隐藏 `>` 前缀。
      const quoteMatch = /^\s{0,3}(?:>[ \t]?)+/.exec(text);
      if (quoteMatch) {
        ranges.push(Decoration.line({ class: "cm-live-quote" }).range(line.from));
        if (!active) {
          ranges.push(
            Decoration.replace({}).range(line.from, line.from + quoteMatch[0].length),
          );
        }
      }
    }

    // 水平分隔线：非当前行替换为一条视觉分隔线。
    if (/^\s{0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(text)) {
      ranges.push(Decoration.line({ class: "cm-live-hr" }).range(line.from));
      if (!active && line.length > 0) {
        ranges.push(
          Decoration.replace({ widget: new HrWidget() }).range(line.from, line.to),
        );
      }
      continue;
    }

    // 非当前行处理行内 Markdown 语法，当前行保持原始源码可见。
    if (!active) {
      addInlineDecorations(text, line.from, ranges);
    }
  }

  // 排序后生成装饰集合，避免范围重叠导致的顺序问题。
  return Decoration.set(ranges, true);
}

/**
 * 构建块级 HTML 替换装饰。
 * CodeMirror 要求块级装饰（block: true）必须由 StateField 提供，
 * 不能放在 ViewPlugin 中。光标/选区位于某个 HTML 块内时，该块保留原始源码。
 */
function buildHtmlBlockDecorations(state: EditorState): DecorationSet {
  const doc = state.doc;
  const ranges: DecoRange[] = [];

  // 实时模式下将 YAML Frontmatter 整体替换为“包含元数据”的提示条，
  // 不在实时模式中显示或编辑元数据内容。
  const frontmatter = getFrontmatter(doc);
  if (frontmatter.hasFrontmatter) {
    const last = Math.min(frontmatter.endLine, doc.lines);
    if (last >= 1) {
      const widget = new FrontmatterWidget(frontmatter.fields, last);
      ranges.push(
        Decoration.replace({ widget, block: true }).range(
          doc.line(1).from,
          doc.line(last).to,
        ),
      );
    }
  }

  let blocks = htmlBlockCache.get(doc);
  if (!blocks) {
    blocks = findHtmlBlocks(doc.toString());
    htmlBlockCache.set(doc, blocks);
  }

  for (const block of blocks) {
    const start = Math.min(block.startLine + 1, doc.lines);
    const end = Math.max(start, Math.min(block.endLine, doc.lines));
    const startLine = doc.line(start);
    const endLine = doc.line(end);
    const blockFrom = startLine.from;
    const blockTo = endLine.to;
    // 判断当前选区是否与这个 HTML 块相交。
    const active = state.selection.ranges.some(
      (range) => range.from <= blockTo && range.to >= blockFrom,
    );
    if (active) continue;

    const safe = sanitizeHtml(block.content.trim());
    const html = safe.trim()
      ? safe
      : '<div class="cm-live-html-filtered">已过滤不安全的 HTML 内容</div>';
    const widget = new HtmlBlockWidget(html, start);
    ranges.push(Decoration.replace({ widget, block: true }).range(blockFrom, blockTo));
  }

  return Decoration.set(ranges, true);
}

/** 块级 HTML 装饰状态字段：文档或选区变化时重新计算。 */
const liveHtmlBlockField = StateField.define<DecorationSet>({
  create(state) {
    return buildHtmlBlockDecorations(state);
  },
  update(decorations, tr) {
    if (tr.docChanged || tr.selection) {
      return buildHtmlBlockDecorations(tr.state);
    }
    return decorations;
  },
  provide: (field) => EditorView.decorations.from(field),
});

/** 实时模式插件：文档、选区或视口变化时重建装饰。 */
const livePreviewPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;

    constructor(view: EditorView) {
      this.decorations = buildLiveDecorations(view);
    }

    update(update: ViewUpdate) {
      if (update.docChanged || update.selectionSet || update.viewportChanged) {
        this.decorations = buildLiveDecorations(update.view);
      }
    }
  },
  {
    decorations: (plugin) => plugin.decorations,
  },
);

/**
 * 编辑 / 分栏模式下为 Frontmatter 各行添加标记样式，
 * 避免 CodeMirror Markdown 语法高亮把 YAML 行误显示为 Setext 标题或水平线。
 */
function buildSourceFrontmatterDecorations(state: EditorState): DecorationSet {
  const doc = state.doc;
  const frontmatter = getFrontmatter(doc);
  if (!frontmatter.hasFrontmatter) return Decoration.none;
  const ranges: DecoRange[] = [];
  const last = Math.min(frontmatter.endLine, doc.lines);
  for (let n = 1; n <= last; n += 1) {
    const line = doc.line(n);
    const className =
      n === 1 || n === last ? "cm-frontmatter-delimiter" : "cm-frontmatter-line";
    ranges.push(Decoration.line({ class: className }).range(line.from));
  }
  return Decoration.set(ranges, true);
}

/** 源代码模式（编辑 / 分栏左侧）的 Frontmatter 行样式插件。 */
const sourceFrontmatterPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;

    constructor(view: EditorView) {
      this.decorations = buildSourceFrontmatterDecorations(view.state);
    }

    update(update: ViewUpdate) {
      if (update.docChanged || update.viewportChanged) {
        this.decorations = buildSourceFrontmatterDecorations(update.state);
      }
    }
  },
  {
    decorations: (plugin) => plugin.decorations,
  },
);

/** 实时模式需要同时启用的扩展：行内渲染插件 + 块级 HTML / Frontmatter 字段。 */
const livePreviewExtension = [livePreviewPlugin, liveHtmlBlockField];

/** 编辑 / 分栏模式下启用的扩展：Frontmatter 行样式。 */
const sourceFrontmatterExtension = [sourceFrontmatterPlugin];

export const Editor = forwardRef<EditorHandle, EditorProps>(function Editor(
  { value, livePreview = false, initialLine = 1, onChange, onCursorLine },
  ref,
) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  // 用于动态启用/关闭实时模式装饰。
  const liveCompartmentRef = useRef<Compartment | null>(null);
  if (!liveCompartmentRef.current) {
    liveCompartmentRef.current = new Compartment();
  }
  const liveCompartment = liveCompartmentRef.current;
  // 外部同步内容时置为 true，避免把程序化更新再次触发 onChange。
  const suppressRef = useRef(false);
  // 回调保存在 ref 中，使编辑器只需初始化一次仍能调用最新回调。
  const onChangeRef = useRef(onChange);
  const onCursorLineRef = useRef(onCursorLine);

  onChangeRef.current = onChange;
  onCursorLineRef.current = onCursorLine;

  // 首次挂载时创建 EditorView，卸载时销毁。
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    // 首次挂载时根据传入的 initialLine 将光标放到上次浏览行。
    const startPos = lineStartOffset(value, initialLine);
    const state = EditorState.create({
      doc: value,
      selection: { anchor: startPos },
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightActiveLine(),
        history(),
        drawSelection(),
        dropCursor(),
        EditorView.lineWrapping,
        // 传入语言描述列表，让围栏代码块按语言高亮。
        markdown({ codeLanguages: languages }),
        syntaxHighlighting(markdownHighlightStyle),
        editorTheme,
        liveCompartment.of(
          livePreview ? livePreviewExtension : sourceFrontmatterExtension,
        ),
        keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab]),
        // 监听文档与选区变化，分别同步内容与光标行号。
        EditorView.updateListener.of((update) => {
          if (update.docChanged && !suppressRef.current) {
            onChangeRef.current(update.state.doc.toString());
          }
          if (update.selectionSet || update.docChanged) {
            const head = update.state.selection.main.head;
            onCursorLineRef.current?.(update.state.doc.lineAt(head).number);
          }
        }),
      ],
    });

    const view = new EditorView({ state, parent: container });
    viewRef.current = view;
    // 初始位置不在首行时将其滚动到视口中间（不触发选区变化回调）。
    if (startPos > 0) {
      view.dispatch({
        effects: EditorView.scrollIntoView(startPos, { y: "center" }),
      });
    }

    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // 编辑器实例只创建一次，后续 value 变化由下方的同步 effect 处理。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 切换实时模式时重新配置装饰插件。
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: liveCompartment.reconfigure(
        livePreview ? livePreviewExtension : sourceFrontmatterExtension,
      ),
    });
  }, [liveCompartment, livePreview]);

  // 当父组件切换文件或从预览模式返回时，将新内容同步到编辑器。
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (current === value) return;
    suppressRef.current = true;
    view.dispatch({
      changes: { from: 0, to: current.length, insert: value },
      selection: { anchor: 0 },
      effects: EditorView.scrollIntoView(0, { y: "start" }),
    });
    suppressRef.current = false;
  }, [value]);

  // 暴露命令式方法给父组件（大纲跳转、搜索结果定位）。
  useImperativeHandle(
    ref,
    () => ({
      jumpToLine(line: number) {
        const view = viewRef.current;
        if (!view) return;
        const clamped = Math.max(1, Math.min(line, view.state.doc.lines));
        const lineInfo = view.state.doc.line(clamped);
        view.dispatch({
          selection: { anchor: lineInfo.from },
          effects: EditorView.scrollIntoView(lineInfo.from, { y: "center" }),
        });
        view.focus();
      },
      focus() {
        viewRef.current?.focus();
      },
    }),
    [],
  );

  return <div className="editor-container" ref={containerRef} />;
});
