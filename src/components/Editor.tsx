/**
 * Markdown 编辑器组件，基于 CodeMirror 6。
 *
 * 支持两种显示形态：
 * - 源码编辑：显示完整 Markdown 源码并高亮语法与代码块
 * - 实时模式（livePreview）：单栏直接在 Markdown 上编辑，当前行显示源码，
 *   其他行隐藏语法标记并按渲染后的排版显示（类似 Obsidian 实时预览）
 *
 * 实时模式的语法结构识别统一来自 Lezer 语法树（含 GFM 表格/任务列表/删除线扩展），
 * 不再依赖逐行正则解析；块级 Widget 的 HTML 仍交给 markdown-it 渲染。
 *
 * 组件对外暴露 `jumpToLine`、`toggleTaskAtLine` 和 `focus` 方法，供大纲点击、
 * 搜索跳转与预览区复选框回写调用；内容和光标位置变化通过回调同步给父组件。
 */
import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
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
import type { SyntaxNode } from "@lezer/common";
import { tags } from "@lezer/highlight";
import { Strikethrough, Subscript, Superscript, Table, TaskList } from "@lezer/markdown";
import { parseFrontmatter, type FrontmatterInfo } from "../lib/frontmatter";
import {
  imageErrorText,
  resolveImageSource,
  type ImageSourceResult,
} from "../lib/images";
import {
  renderFootnoteDefinitionBlock,
  renderFootnoteRefHtml,
  renderInlineMathHtml,
  renderMarkdownBlock,
  renderWikiAnchorHtml,
  sanitizeHtml,
} from "../lib/markdown";
import {
  isSameRenderContext,
  markdownActionsFacet,
  markdownRenderContextFacet,
  type MarkdownActions,
  type MarkdownRenderContext,
} from "../lib/markdown/context";
import { cleanupMarkdownDom, enhanceMarkdownDom } from "../lib/markdown/dom";
import {
  collectCustomBlockRanges,
  scanLiveLine,
  type CustomBlockRange,
} from "../lib/markdown/live";
import { getTaskMarkerToggle } from "../lib/markdown/tasks";
import {
  collectBlockImageRanges,
  collectHtmlBlockRanges,
  collectImageDefinitions,
  collectTableRanges,
  forEachNodeInRanges,
  getImageDescriptor,
  getMarkdownTree,
  type BlockImageRange,
  type HtmlBlockRange,
  type TableRange,
} from "../lib/markdownTree";

/** 编辑器实例暴露给父组件的命令式方法。 */
export interface EditorHandle {
  /** 跳转到指定行（1 起始）并将该行滚动到视图中间。 */
  jumpToLine: (line: number) => void;
  /** 跳转到指定行并选中该行中的匹配文本（大小写不敏感），未找到返回 false。 */
  selectTextInLine: (line: number, query: string) => boolean;
  /** 切换指定行（1 起始）任务列表标记的勾选状态，成功返回 true。 */
  toggleTaskAtLine: (line: number) => boolean;
  focus: () => void;
}

interface EditorProps {
  /** 受控的 Markdown 文本。 */
  value: string;
  /** 是否启用单栏实时渲染模式。 */
  livePreview?: boolean;
  /** 当前工作区根目录（用于解析本地图片与保存粘贴图片）。 */
  workspace?: string | null;
  /** 当前笔记路径（用于解析相对图片路径与确定图片保存位置）。 */
  documentPath?: string | null;
  /** 当前主题偏好，用于 Mermaid 块跟随主题渲染。 */
  theme?: string;
  /** 编辑器首次挂载时定位到的行号（1 起始），用于模式切换后恢复浏览位置。 */
  initialLine?: number;
  /** 是否显示行号（可在设置中切换）。 */
  showLineNumbers?: boolean;
  onChange: (value: string) => void;
  /** 光标所在行变化回调（1 起始行号），用于联动大纲高亮与阅读进度。 */
  onCursorLine?: (line: number) => void;
  /** 图片相关操作失败时的提示回调。 */
  onImageError?: (message: string) => void;
  /** 点击 Wiki 链接时打开或创建对应笔记。 */
  onOpenWiki?: (page: string, heading?: string) => void;
}

/** 将 CRLF / CR 统一为 LF（与 CodeMirror 内部文档换行表示一致）。 */
function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n?/g, "\n");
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
    fontWeight: "500",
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
  { tag: tags.strikethrough, textDecoration: "line-through" },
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

/** 将图片失败原因转换为回退文案。 */
function imageFallbackLabel(alt: string, source: ImageSourceResult): string {
  const label = alt || "图片";
  const reason = source.status === "error" ? imageErrorText(source.reason) : "图片无法加载";
  return `🖼 ${label}（${reason}）`;
}

/** 为行内图片/Wrapper 绑定“点击进入源码编辑”。 */
function bindImageSourceReveal(element: HTMLElement, view: EditorView, pos: number) {
  element.addEventListener("mousedown", (event) => {
    event.preventDefault();
    event.stopPropagation();
    const target = Math.max(0, Math.min(pos, view.state.doc.length));
    view.dispatch({
      selection: { anchor: target },
      effects: EditorView.scrollIntoView(target, { y: "center" }),
    });
    view.focus();
  });
}

/** 行内图片 Widget：光标离开当前行后显示真实图片（远程 / Base64 / 工作区本地）。 */
class ImageWidget extends WidgetType {
  constructor(
    private readonly alt: string,
    private readonly source: ImageSourceResult,
    private readonly from: number,
  ) {
    super();
  }

  eq(other: WidgetType): boolean {
    if (!(other instanceof ImageWidget)) return false;
    if (other.alt !== this.alt || other.from !== this.from) return false;
    if (other.source.status !== this.source.status) return false;
    if (this.source.status === "ok" && other.source.status === "ok") {
      return other.source.src === this.source.src && other.source.local === this.source.local;
    }
    if (this.source.status === "error" && other.source.status === "error") {
      return other.source.reason === this.source.reason;
    }
    return false;
  }

  toDOM(view: EditorView): HTMLElement {
    const wrapper = document.createElement("span");
    wrapper.title = this.alt ? `图片：${this.alt}（点击编辑源码）` : "点击编辑图片源码";
    bindImageSourceReveal(wrapper, view, this.from);

    if (this.source.status === "error") {
      wrapper.className = "cm-live-image-widget cm-live-image-fallback";
      wrapper.textContent = imageFallbackLabel(this.alt, this.source);
      return wrapper;
    }

    wrapper.className = "cm-live-image-inline";
    const placeholder = document.createElement("span");
    placeholder.className = "cm-live-image-placeholder";
    placeholder.textContent = this.alt ? `图片加载中…（${this.alt}）` : "图片加载中…";

    const img = document.createElement("img");
    img.className = "cm-live-image-inline-img";
    img.alt = this.alt;
    img.style.display = "none";
    img.addEventListener("load", () => {
      placeholder.remove();
      img.style.display = "";
    });
    img.addEventListener("error", () => {
      wrapper.className = "cm-live-image-widget cm-live-image-fallback";
      wrapper.textContent = `🖼 ${this.alt || "图片"}（加载失败）`;
    });
    wrapper.append(placeholder, img);
    img.src = this.source.src;
    return wrapper;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

/** 独立成行的图片块级 Widget：加载中占位、失败回退，并支持点击进入源码编辑。 */
class ImageBlockWidget extends WidgetType {
  constructor(
    private readonly alt: string,
    private readonly source: ImageSourceResult,
    private readonly startLine: number,
  ) {
    super();
  }

  eq(other: WidgetType): boolean {
    if (!(other instanceof ImageBlockWidget)) return false;
    if (other.alt !== this.alt || other.startLine !== this.startLine) return false;
    if (other.source.status !== this.source.status) return false;
    if (this.source.status === "ok" && other.source.status === "ok") {
      return other.source.src === this.source.src && other.source.local === this.source.local;
    }
    if (this.source.status === "error" && other.source.status === "error") {
      return other.source.reason === this.source.reason;
    }
    return false;
  }

  get estimatedHeight(): number {
    return 220;
  }

  toDOM(view: EditorView): HTMLElement {
    const wrapper = document.createElement("div");
    wrapper.className = "cm-live-image-block";
    wrapper.title = "点击编辑图片源码";
    wrapper.addEventListener("mousedown", (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.revealSource(view);
    });

    if (this.source.status === "error") {
      wrapper.classList.add("cm-live-image-fallback");
      wrapper.textContent = imageFallbackLabel(this.alt, this.source);
      return wrapper;
    }

    const placeholder = document.createElement("div");
    placeholder.className = "cm-live-image-placeholder cm-live-image-block-placeholder";
    placeholder.textContent = this.alt ? `图片加载中…（${this.alt}）` : "图片加载中…";

    const img = document.createElement("img");
    img.className = "cm-live-image-block-img";
    img.alt = this.alt;
    img.style.display = "none";
    img.addEventListener("load", () => {
      placeholder.remove();
      img.style.display = "";
      view.requestMeasure();
    });
    img.addEventListener("error", () => {
      wrapper.classList.add("cm-live-image-fallback");
      wrapper.textContent = `🖼 ${this.alt || "图片"}（加载失败，点击编辑源码）`;
      view.requestMeasure();
    });
    wrapper.append(placeholder, img);
    img.src = this.source.src;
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

  ignoreEvent(): boolean {
    return true;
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

/** 行内 HTML/扩展语法 Widget：显示共享渲染管线生成的节点，并接入统一 DOM 增强。 */
class HtmlInlineWidget extends WidgetType {
  constructor(private readonly html: string) {
    super();
  }

  eq(other: WidgetType): boolean {
    return other instanceof HtmlInlineWidget && other.html === this.html;
  }

  toDOM(view: EditorView): HTMLElement {
    const span = document.createElement("span");
    span.className = "cm-live-html-inline";
    span.innerHTML = this.html;
    const context: MarkdownRenderContext = {
      ...view.state.facet(markdownRenderContextFacet),
      renderId: "live-inline",
    };
    enhanceMarkdownDom(span, context, view.state.facet(markdownActionsFacet));
    return span;
  }

  destroy(dom: HTMLElement): void {
    cleanupMarkdownDom(dom);
  }
}

/**
 * 块级 HTML/渲染结果 Widget：显示共享渲染管线与清洗策略生成的整块 HTML，
 * 并通过共享 DOM 增强层挂载公式、Mermaid 与交互事件。
 * 点击非交互区域（非 summary / 链接 / 表单控件）时跳转到源码起始行进行编辑。
 */
class HtmlBlockWidget extends WidgetType {
  constructor(
    private readonly html: string,
    private readonly startLine: number,
    private readonly blockClass = "cm-live-html-block",
    private readonly title = "点击编辑 HTML 源码",
    private readonly renderId?: string,
  ) {
    super();
  }

  eq(other: WidgetType): boolean {
    return (
      other instanceof HtmlBlockWidget &&
      other.html === this.html &&
      other.startLine === this.startLine &&
      other.blockClass === this.blockClass &&
      other.title === this.title &&
      other.renderId === this.renderId
    );
  }

  get estimatedHeight(): number {
    return Math.max(32, this.html.split("\n").length * 26 + 20);
  }

  toDOM(view: EditorView): HTMLElement {
    const wrapper = document.createElement("div");
    wrapper.className = `markdown-body ${this.blockClass}`;
    wrapper.innerHTML = this.html;
    wrapper.title = this.title;
    const baseActions = view.state.facet(markdownActionsFacet);
    const actions: MarkdownActions = {
      ...baseActions,
      toggleTask: (line: number) => {
        baseActions.toggleTask?.(line + this.startLine - 1);
      },
    };
    const context: MarkdownRenderContext = {
      ...view.state.facet(markdownRenderContextFacet),
      renderId: this.renderId ?? `live-block-${this.startLine}`,
    };
    enhanceMarkdownDom(wrapper, context, actions);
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

  destroy(dom: HTMLElement): void {
    cleanupMarkdownDom(dom);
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

/** 切换任务标记 `[ ]` ↔ `[x]`。 */
function toggleTaskMarker(view: EditorView, markerFrom: number) {
  const doc = view.state.doc;
  if (markerFrom < 0 || markerFrom + 3 > doc.length) return;
  const text = doc.sliceString(markerFrom, markerFrom + 3);
  const match = /^\[([ xX])\]$/.exec(text);
  if (!match) return;
  const checked = match[1].toLowerCase() === "x";
  view.dispatch({
    changes: {
      from: markerFrom + 1,
      to: markerFrom + 2,
      insert: checked ? " " : "x",
    },
  });
}

/** 任务列表复选框 Widget（点击直接修改对应 `[ ]` / `[x]` 源码）。 */
class CheckboxWidget extends WidgetType {
  constructor(
    private readonly checked: boolean,
    private readonly markerFrom: number,
  ) {
    super();
  }

  eq(other: WidgetType): boolean {
    return (
      other instanceof CheckboxWidget &&
      other.checked === this.checked &&
      other.markerFrom === this.markerFrom
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const input = document.createElement("input");
    input.type = "checkbox";
    input.className = "cm-live-task-checkbox";
    input.checked = this.checked;
    input.title = this.checked ? "标记为未完成" : "标记为已完成";
    input.setAttribute("aria-label", input.title);
    input.addEventListener("mousedown", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    input.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      toggleTaskMarker(view, this.markerFrom);
    });
    return input;
  }

  ignoreEvent(): boolean {
    return true;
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

/** 收集语法树节点的直接子节点。 */
function directChildren(node: SyntaxNode): SyntaxNode[] {
  const children: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) {
    children.push(child);
  }
  return children;
}

// 按文档对象缓存块级结构范围（表格、HTML 块、独立成行图片、自定义扩展块、引用定义）：
// 光标移动时文档对象不变，可复用结果。
interface BlockRanges {
  tables: TableRange[];
  htmlBlocks: HtmlBlockRange[];
  blockImages: BlockImageRange[];
  customBlocks: CustomBlockRange[];
  imageDefinitions: Map<string, string>;
}
const blockRangesCache = new WeakMap<object, BlockRanges>();
// 按文档对象缓存 Frontmatter 解析结果。
const frontmatterCache = new WeakMap<object, FrontmatterInfo>();
// 块级渲染结果缓存（表格、容器、块级公式、Mermaid、脚注定义共用）。
const renderedBlockCache = new Map<string, string>();

/** 获取指定文档对象的 Frontmatter 解析结果（带缓存）。 */
function getFrontmatter(doc: EditorState["doc"]): FrontmatterInfo {
  let info = frontmatterCache.get(doc);
  if (!info) {
    info = parseFrontmatter(doc.toString());
    frontmatterCache.set(doc, info);
  }
  return info;
}

/** 获取指定文档的表格、块级 HTML、独立图片、自定义扩展块与引用定义（带缓存）。 */
function getBlockRanges(state: EditorState): BlockRanges {
  const cached = blockRangesCache.get(state.doc);
  if (cached) return cached;
  const frontmatter = getFrontmatter(state.doc);
  const rawTables = collectTableRanges(state, frontmatter);
  const rawHtmlBlocks = collectHtmlBlockRanges(state, frontmatter);
  const imageDefinitions = collectImageDefinitions(state);

  const excludedLines = new Set<number>();
  if (frontmatter.hasFrontmatter) {
    for (let n = 1; n <= Math.min(frontmatter.endLine, state.doc.lines); n += 1) {
      excludedLines.add(n);
    }
  }
  for (const block of rawHtmlBlocks) {
    for (let n = block.startLine; n <= block.endLine; n += 1) excludedLines.add(n);
  }
  for (const table of rawTables) {
    for (let n = table.startLine; n <= table.endLine; n += 1) excludedLines.add(n);
  }
  const rawBlockImages = collectBlockImageRanges(
    state,
    frontmatter,
    imageDefinitions,
    excludedLines,
  );
  for (const image of rawBlockImages) {
    for (let n = image.startLine; n <= image.endLine; n += 1) excludedLines.add(n);
  }

  // 自定义容器、Mermaid、块级公式、脚注定义由共享扫描器识别；
  // 与 Lezer 已有表格/HTML/图片块冲突时以自定义块整体渲染为准。
  const customBlocks = collectCustomBlockRanges(state.doc, frontmatter, excludedLines);
  const overlapsCustom = (startLine: number, endLine: number) =>
    customBlocks.some(
      (block) => startLine <= block.endLine && endLine >= block.startLine,
    );
  const tables = rawTables.filter((table) => !overlapsCustom(table.startLine, table.endLine));
  const htmlBlocks = rawHtmlBlocks.filter(
    (block) => !overlapsCustom(block.startLine, block.endLine),
  );
  const blockImages = rawBlockImages.filter(
    (image) => !overlapsCustom(image.startLine, image.endLine),
  );

  const ranges: BlockRanges = {
    tables,
    htmlBlocks,
    blockImages,
    customBlocks,
    imageDefinitions,
  };
  blockRangesCache.set(state.doc, ranges);
  return ranges;
}

/** 渲染块级源码为清洗后的 HTML（带缓存）。 */
function renderBlockHtmlCached(
  kind: string,
  source: string,
  renderContext: MarkdownRenderContext,
  renderId: string,
): string {
  const cacheKey =
    `${kind}\u0000${renderId}\u0000${renderContext.workspace ?? ""}\u0000` +
    `${renderContext.documentPath ?? ""}\u0000${source}`;
  const cached = renderedBlockCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const context: MarkdownRenderContext = { ...renderContext, renderId };
  const html =
    kind === "footnote"
      ? renderFootnoteDefinitionBlock(source, context)
      : renderMarkdownBlock(source, context);
  if (renderedBlockCache.size >= 300) renderedBlockCache.clear();
  renderedBlockCache.set(cacheKey, html);
  return html;
}

function toggleTaskInView(view: EditorView, lineNumber: number): boolean {
  const clamped = Math.max(1, Math.min(Math.floor(lineNumber), view.state.doc.lines));
  const lineInfo = view.state.doc.line(clamped);
  const toggle = getTaskMarkerToggle(lineInfo.text);
  if (!toggle) return false;
  const markerPos = lineInfo.from + toggle.index;
  view.dispatch({
    changes: { from: markerPos, to: markerPos + 1, insert: toggle.replacement },
  });
  return true;
}

/**
 * 遍历可见范围内的 Lezer 语法树节点，为实时模式生成整套行内/行级装饰。
 * 语法树提供精确节点与范围：不再使用正则解析 Markdown 结构。
 * 光标/选区所在行、Frontmatter、HTML 块与表格块保留原始源码便于编辑，
 * 其余内容隐藏语法标记并应用排版样式；HTML 片段渲染为清洗后的行内 Widget。
 */
function buildLiveDecorations(view: EditorView): DecorationSet {
  const state = view.state;
  const doc = state.doc;
  const ranges: DecoRange[] = [];

  // 记录当前光标或选区覆盖的行（选区过大时最多处理 100 行，避免性能问题）。
  const activeLines = new Set<number>();
  for (const selection of state.selection.ranges) {
    const startLine = doc.lineAt(selection.from).number;
    const endLine = doc.lineAt(selection.to).number;
    const limit = Math.min(endLine, startLine + 100);
    for (let n = startLine; n <= limit; n += 1) activeLines.add(n);
  }

  // 当前视口覆盖的行号集合，避免对视口外内容生成装饰。
  const visibleLines = new Set<number>();
  for (const range of view.visibleRanges) {
    const startLine = doc.lineAt(range.from).number;
    const endLine = doc.lineAt(range.to).number;
    for (let n = startLine; n <= endLine; n += 1) visibleLines.add(n);
  }

  // 预留行（Frontmatter、块级 HTML、表格）：这些行由块级 Widget 接管或显示纯源码，
  // 不再叠加普通 Markdown 行内/行级装饰，避免与块替换范围重叠。
  const reservedLines = new Set<number>();
  const frontmatter = getFrontmatter(doc);
  if (frontmatter.hasFrontmatter) {
    const last = Math.min(frontmatter.endLine, doc.lines);
    for (let n = 1; n <= last; n += 1) reservedLines.add(n);
  }
  const blocks = getBlockRanges(state);
  for (const block of blocks.htmlBlocks) {
    for (let n = block.startLine; n <= block.endLine; n += 1) reservedLines.add(n);
  }
  for (const table of blocks.tables) {
    for (let n = table.startLine; n <= table.endLine; n += 1) reservedLines.add(n);
  }
  for (const image of blocks.blockImages) {
    for (let n = image.startLine; n <= image.endLine; n += 1) reservedLines.add(n);
  }
  for (const block of blocks.customBlocks) {
    for (let n = block.startLine; n <= block.endLine; n += 1) reservedLines.add(n);
  }

  const isOpenLine = (line: number) => visibleLines.has(line) && !reservedLines.has(line);
  const isActiveLine = (line: number) => activeLines.has(line);
  const lineOf = (pos: number) =>
    doc.lineAt(Math.max(0, Math.min(pos, doc.length))).number;
  const slice = (from: number, to: number) => state.sliceDoc(from, to);

  // 预扫描可见且非光标行的扩展行内语法（Wiki、脚注引用、高亮、行内公式、标题属性）。
  const liveInlineTokens = new Map<number, ReturnType<typeof scanLiveLine>>();
  const liveInlineRanges: Array<[number, number]> = [];
  for (const lineNumber of visibleLines) {
    if (reservedLines.has(lineNumber) || activeLines.has(lineNumber)) continue;
    const line = doc.line(lineNumber);
    const tokens = scanLiveLine(line.text, line.from, lineNumber);
    if (tokens.length === 0) continue;
    liveInlineTokens.set(lineNumber, tokens);
    for (const token of tokens) liveInlineRanges.push([token.from, token.to]);
  }
  const inlineSyntaxNodeNames = new Set([
    "Emphasis",
    "StrongEmphasis",
    "Strikethrough",
    "Subscript",
    "Superscript",
    "InlineCode",
    "Link",
    "Image",
    "HTMLTag",
    "Comment",
    "ProcessingInstruction",
  ]);
  const isHandledInlineToken = (node: SyntaxNode) =>
    inlineSyntaxNodeNames.has(node.name) &&
    liveInlineRanges.some(([from, to]) => node.from < to && node.to > from);

  // 已由行内 HTML Widget 整体替换的范围（配对标签与子节点不再重复处理）。
  const handledHtmlRanges: Array<[number, number]> = [];
  const isHandledHtml = (node: SyntaxNode) =>
    handledHtmlRanges.some(([from, to]) => node.from >= from && node.to <= to);

  // 行级/代码/引用行去重集合。
  const lineClassesAdded = new Set<string>();
  const addLineClass = (line: number, className: string) => {
    const key = `${line}:${className}`;
    if (lineClassesAdded.has(key)) return;
    lineClassesAdded.add(key);
    ranges.push(Decoration.line({ class: className }).range(doc.line(line).from));
  };

  /** 隐藏标记范围；extraSpace 为 true 时连同紧随的一个空格/制表符一起隐藏。 */
  const hideMark = (node: SyntaxNode, extraSpace = false) => {
    let to = node.to;
    if (extraSpace) {
      const next = slice(to, Math.min(doc.length, to + 1));
      if (next === " " || next === "\t") to += 1;
    }
    if (to > node.from) {
      ranges.push(Decoration.replace({}).range(node.from, to));
    }
  };

  /** 处理被成对标记包裹的行内节点（加粗/斜体/删除线/行内代码）。 */
  const decorateDelimited = (
    markName: string,
    className: string,
    children: SyntaxNode[],
  ) => {
    const marks = children.filter((child) => child.name === markName);
    if (marks.length < 2) return;
    const first = marks[0];
    const last = marks[marks.length - 1];
    ranges.push(Decoration.replace({}).range(first.from, first.to));
    ranges.push(Decoration.replace({}).range(last.from, last.to));
    if (last.from > first.to) {
      ranges.push(Decoration.mark({ class: className }).range(first.to, last.from));
    }
  };

  const tree = getMarkdownTree(state);
  forEachNodeInRanges(tree, view.visibleRanges, (node) => {
    const { name, from, to } = node;
    if (isHandledHtml(node) || isHandledInlineToken(node)) return false;
    const startLine = lineOf(from);
    const endLine = lineOf(Math.max(from, to - 1));

    // ---------- 块级节点 ----------
    const heading = /^(?:ATX|Setext)Heading([1-6])$/.exec(name);
    if (heading) {
      if (!isOpenLine(startLine)) return false;
      addLineClass(startLine, `cm-live-h${heading[1]}`);
      if (!isActiveLine(startLine) && name.startsWith("ATX")) {
        for (const child of directChildren(node)) {
          if (child.name === "HeaderMark") hideMark(child, true);
        }
      } else if (!isActiveLine(startLine)) {
        for (const child of directChildren(node)) {
          if (child.name === "HeaderMark") hideMark(child);
        }
      }
      return undefined;
    }

    if (name === "Blockquote") {
      for (let n = startLine; n <= endLine; n += 1) {
        if (isOpenLine(n)) addLineClass(n, "cm-live-quote");
      }
      return undefined;
    }

    if (name === "QuoteMark") {
      if (isOpenLine(startLine) && !isActiveLine(startLine)) hideMark(node, true);
      return false;
    }

    if (name === "FencedCode") {
      const children = directChildren(node);
      const infoNode = children.find((child) => child.name === "CodeInfo");
      const info = infoNode ? slice(infoNode.from, infoNode.to).trim() : "";
      const codeMarks = children.filter((child) => child.name === "CodeMark");
      const closingMark = codeMarks.length > 1 ? codeMarks[codeMarks.length - 1] : null;
      const closingLine = closingMark ? lineOf(closingMark.from) : -1;

      if (isOpenLine(startLine)) {
        const opening = doc.line(startLine);
        addLineClass(startLine, "cm-live-code-fence");
        if (!isActiveLine(startLine) && opening.length > 0) {
          ranges.push(
            Decoration.replace({
              widget: new CodeFenceWidget(info ? `代码 · ${info}` : "代码"),
            }).range(opening.from, opening.to),
          );
        }
      }
      const contentEnd = closingLine > startLine ? closingLine - 1 : endLine;
      for (let n = startLine + 1; n <= contentEnd; n += 1) {
        if (isOpenLine(n)) addLineClass(n, "cm-live-code-line");
      }
      if (closingLine > startLine && isOpenLine(closingLine)) {
        const closing = doc.line(closingLine);
        addLineClass(closingLine, "cm-live-code-fence");
        if (!isActiveLine(closingLine) && closing.length > 0) {
          ranges.push(
            Decoration.replace({ widget: new CodeFenceWidget("代码结束") }).range(
              closing.from,
              closing.to,
            ),
          );
        }
      }
      return false;
    }

    if (name === "CodeBlock") {
      for (let n = startLine; n <= endLine; n += 1) {
        if (isOpenLine(n)) addLineClass(n, "cm-live-code-line");
      }
      return false;
    }

    if (name === "HorizontalRule") {
      if (!isOpenLine(startLine)) return false;
      const line = doc.line(startLine);
      addLineClass(startLine, "cm-live-hr");
      if (!isActiveLine(startLine) && line.length > 0) {
        ranges.push(Decoration.replace({ widget: new HrWidget() }).range(line.from, line.to));
      }
      return false;
    }

    if (name === "Table") return false;
    if (name === "HTMLBlock" || name === "CommentBlock" || name === "ProcessingInstructionBlock") {
      return false;
    }
    if (name === "LinkReference") return false;

    // ---------- 任务列表 ----------
    if (name === "TaskMarker") {
      if (!isOpenLine(startLine) || isActiveLine(startLine)) return false;
      const task = node.parent;
      const item = task?.parent;
      const listMark =
        item && item.name === "ListItem"
          ? directChildren(item).find((child) => child.name === "ListMark")
          : undefined;
      const checked = /^\[[xX]\]$/.test(slice(from, Math.min(to, from + 3)));
      const replaceFrom = listMark && lineOf(listMark.from) === startLine ? listMark.from : from;
      const widget = new CheckboxWidget(checked, from);
      if (to > replaceFrom) {
        ranges.push(Decoration.replace({ widget }).range(replaceFrom, to));
      }
      if (checked) addLineClass(startLine, "cm-live-task-done");
      return false;
    }

    // ---------- 行内节点 ----------
    if (!isOpenLine(startLine) || isActiveLine(startLine)) {
      // 行内节点位于当前行/预留行：保持源码显示；跳过子树避免继续生成装饰。
      if (
        name !== "Document" &&
        name !== "Paragraph" &&
        name !== "BulletList" &&
        name !== "OrderedList" &&
        name !== "ListItem" &&
        name !== "Task"
      ) {
        return false;
      }
      return undefined;
    }

    if (
      name === "StrongEmphasis" ||
      name === "Emphasis" ||
      name === "Strikethrough" ||
      name === "Subscript" ||
      name === "Superscript"
    ) {
      const children = directChildren(node);
      if (name === "Strikethrough") {
        decorateDelimited("StrikethroughMark", "cm-live-strike", children);
      } else if (name === "StrongEmphasis") {
        decorateDelimited("EmphasisMark", "cm-live-bold", children);
      } else if (name === "Subscript") {
        decorateDelimited("SubscriptMark", "cm-live-sub", children);
      } else if (name === "Superscript") {
        decorateDelimited("SuperscriptMark", "cm-live-sup", children);
      } else {
        decorateDelimited("EmphasisMark", "cm-live-italic", children);
      }
      return undefined;
    }

    if (name === "InlineCode") {
      decorateDelimited("CodeMark", "cm-live-inline-code", directChildren(node));
      return false;
    }

    if (name === "Link") {
      const marks = directChildren(node).filter((child) => child.name === "LinkMark");
      if (marks.length >= 2) {
        const open = marks[0];
        const close = marks[1];
        ranges.push(Decoration.replace({}).range(open.from, open.to));
        if (to > close.from) {
          ranges.push(Decoration.replace({}).range(close.from, to));
        }
        if (close.from > open.to) {
          ranges.push(Decoration.mark({ class: "cm-live-link" }).range(open.to, close.from));
        }
      }
      return undefined;
    }

    if (name === "Image") {
      const descriptor = getImageDescriptor(state, node, blocks.imageDefinitions);
      const source: ImageSourceResult =
        descriptor.destination !== null
          ? resolveImageSource(descriptor.destination, state.facet(markdownRenderContextFacet))
          : { status: "error", reason: "unresolved" };
      ranges.push(
        Decoration.replace({
          widget: new ImageWidget(descriptor.alt, source, from),
        }).range(from, to),
      );
      return false;
    }

    if (name === "HTMLTag") {
      const tagText = slice(from, to);
      // 闭合标签由配对的起始标签统一处理；未配对的闭合标签保留源码。
      if (tagText.startsWith("</")) return false;
      const nameMatch = /^<([a-zA-Z][a-zA-Z0-9-]*)/.exec(tagText);
      if (!nameMatch) return false;
      const tagName = nameMatch[1];
      const isVoid =
        /\/>$/.test(tagText) ||
        /^(?:br|img|input|hr|meta|link|area|base|col|embed|param|source|track|wbr)$/i.test(
          tagName,
        );
      if (!isVoid) {
        const line = doc.line(startLine);
        const lineText = line.text;
        const closingTag = `</${tagName.toLowerCase()}`;
        const searchFrom = to - line.from;
        const index = lineText.toLowerCase().indexOf(closingTag, searchFrom);
        if (index >= 0) {
          const closeEndInLine = lineText.indexOf(">", index + closingTag.length);
          if (closeEndInLine >= 0) {
            const closeEnd = line.from + closeEndInLine + 1;
            const raw = slice(from, closeEnd);
            const safe = sanitizeHtml(raw);
            const widget = safe.trim() ? new HtmlInlineWidget(safe) : new FilteredHtmlWidget();
            ranges.push(Decoration.replace({ widget }).range(from, closeEnd));
            handledHtmlRanges.push([from, closeEnd]);
            return false;
          }
        }
      }
      if (/^<br\s*\/?>$/i.test(tagText)) {
        ranges.push(Decoration.replace({ widget: new BrWidget() }).range(from, to));
        handledHtmlRanges.push([from, to]);
        return false;
      }
      const safe = sanitizeHtml(tagText);
      const widget = safe.trim() ? new HtmlInlineWidget(safe) : new FilteredHtmlWidget();
      ranges.push(Decoration.replace({ widget }).range(from, to));
      handledHtmlRanges.push([from, to]);
      return false;
    }

    if (name === "Comment" || name === "ProcessingInstruction") {
      ranges.push(Decoration.replace({}).range(from, to));
      handledHtmlRanges.push([from, to]);
      return false;
    }

    return undefined;
  });

  // 应用预扫描得到的扩展行内语法装饰。
  for (const tokens of liveInlineTokens.values()) {
    for (const token of tokens) {
      if (token.kind === "headingAttr") {
        if (token.to > token.from) {
          ranges.push(Decoration.replace({}).range(token.from, token.to));
        }
        continue;
      }
      if (token.kind === "mark") {
        ranges.push(Decoration.replace({}).range(token.openFrom, token.openTo));
        ranges.push(Decoration.replace({}).range(token.closeFrom, token.closeTo));
        if (token.closeFrom > token.openTo) {
          ranges.push(
            Decoration.mark({ class: "cm-live-mark" }).range(token.openTo, token.closeFrom),
          );
        }
        continue;
      }
      if (token.kind === "math") {
        const widget = new HtmlInlineWidget(
          renderInlineMathHtml(token.tex, token.displayMode),
        );
        ranges.push(Decoration.replace({ widget }).range(token.from, token.to));
        continue;
      }
      if (token.kind === "wiki") {
        const widget = new HtmlInlineWidget(renderWikiAnchorHtml(token.target));
        ranges.push(Decoration.replace({ widget }).range(token.from, token.to));
        continue;
      }
      if (token.kind === "footnoteRef") {
        const widget = new HtmlInlineWidget(renderFootnoteRefHtml(token.label));
        ranges.push(Decoration.replace({ widget }).range(token.from, token.to));
      }
    }
  }

  // 排序后生成装饰集合，避免范围重叠导致的顺序问题。
  return Decoration.set(ranges, true);
}

/**
 * 构建块级替换装饰（Frontmatter、块级 HTML、表格）。
 * CodeMirror 要求块级装饰（block: true）必须由 StateField 提供，
 * 不能放在 ViewPlugin 中。光标/选区位于块内时保留原始源码。
 */
function buildBlockDecorations(state: EditorState): DecorationSet {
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

  const blocks = getBlockRanges(state);
  const renderContext = state.facet(markdownRenderContextFacet);
  const resolveContext = (renderId: string): MarkdownRenderContext => ({
    ...renderContext,
    renderId,
  });

  for (const block of blocks.htmlBlocks) {
    const start = Math.min(block.startLine, doc.lines);
    const end = Math.max(start, Math.min(block.endLine, doc.lines));
    const blockFrom = doc.line(start).from;
    const blockTo = doc.line(end).to;
    // 判断当前选区是否与这个 HTML 块相交。
    const active = state.selection.ranges.some(
      (range) => range.from <= blockTo && range.to >= blockFrom,
    );
    if (active) continue;

    const safe = sanitizeHtml(block.content.trim());
    const html = safe.trim()
      ? safe
      : '<div class="cm-live-html-filtered">已过滤不安全的 HTML 内容</div>';
    const widget = new HtmlBlockWidget(
      html,
      start,
      "cm-live-html-block",
      "点击编辑 HTML 源码",
      `live-html-${start}`,
    );
    ranges.push(Decoration.replace({ widget, block: true }).range(blockFrom, blockTo));
  }

  for (const table of blocks.tables) {
    const start = Math.min(table.startLine, doc.lines);
    const end = Math.max(start, Math.min(table.endLine, doc.lines));
    const blockFrom = doc.line(start).from;
    const blockTo = doc.line(end).to;
    const active = state.selection.ranges.some(
      (range) => range.from <= blockTo && range.to >= blockFrom,
    );
    if (active) continue;

    const html = renderBlockHtmlCached(
      "table",
      table.source,
      resolveContext(`live-table-${start}`),
      `live-table-${start}`,
    );
    // 若渲染结果不是表格（极端情况下与预览端判定不一致），退回源码显示以保证可用。
    if (!/<table[\s>]/i.test(html)) continue;
    const widget = new HtmlBlockWidget(
      html,
      start,
      "cm-live-table-block",
      "点击编辑表格源码",
      `live-table-${start}`,
    );
    ranges.push(Decoration.replace({ widget, block: true }).range(blockFrom, blockTo));
  }

  for (const image of blocks.blockImages) {
    const start = Math.min(image.startLine, doc.lines);
    const end = Math.max(start, Math.min(image.endLine, doc.lines));
    const blockFrom = doc.line(start).from;
    const blockTo = doc.line(end).to;
    const active = state.selection.ranges.some(
      (range) => range.from <= blockTo && range.to >= blockFrom,
    );
    if (active) continue;
    const source: ImageSourceResult =
      image.destination !== null
        ? resolveImageSource(image.destination, renderContext)
        : { status: "error", reason: "unresolved" };
    const widget = new ImageBlockWidget(image.alt, source, start);
    ranges.push(Decoration.replace({ widget, block: true }).range(blockFrom, blockTo));
  }

  for (const block of blocks.customBlocks) {
    const start = Math.min(block.startLine, doc.lines);
    const end = Math.max(start, Math.min(block.endLine, doc.lines));
    const blockFrom = doc.line(start).from;
    const blockTo = doc.line(end).to;
    const active = state.selection.ranges.some(
      (range) => range.from <= blockTo && range.to >= blockFrom,
    );
    if (active) continue;

    const renderId = `live-${block.kind}-${start}-${renderContext.theme ?? "system"}`;
    const html = renderBlockHtmlCached(
      block.kind,
      block.source,
      resolveContext(renderId),
      renderId,
    );
    if (!html.trim()) continue;
    if (block.kind === "mermaid" && !/mermaid-block/.test(html)) continue;
    if (block.kind === "math" && !/md-math-block/.test(html)) continue;
    if (block.kind === "container" && !/md-container/.test(html)) continue;
    const titleMap: Record<CustomBlockRange["kind"], string> = {
      mermaid: "点击编辑 Mermaid 源码",
      math: "点击编辑公式源码",
      container: "点击编辑容器源码",
      footnote: "点击编辑脚注源码",
    };
    const widget = new HtmlBlockWidget(
      html,
      start,
      `cm-live-custom-block cm-live-${block.kind}-block`,
      titleMap[block.kind],
      renderId,
    );
    ranges.push(Decoration.replace({ widget, block: true }).range(blockFrom, blockTo));
  }

  return Decoration.set(ranges, true);
}

/** 块级结构装饰状态字段：文档、选区或图片上下文变化时重新计算。 */
const liveBlockField = StateField.define<DecorationSet>({
  create(state) {
    return buildBlockDecorations(state);
  },
  update(decorations, tr) {
    const contextChanged = !isSameRenderContext(
      tr.startState.facet(markdownRenderContextFacet),
      tr.state.facet(markdownRenderContextFacet),
    );
    if (tr.docChanged || tr.selection || contextChanged) {
      return buildBlockDecorations(tr.state);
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
      const contextChanged = !isSameRenderContext(
        update.startState.facet(markdownRenderContextFacet),
        update.state.facet(markdownRenderContextFacet),
      );
      if (update.docChanged || update.selectionSet || update.viewportChanged || contextChanged) {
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

/** 实时模式需要同时启用的扩展：语法树行内/行级装饰插件 + 块级结构字段。 */
const livePreviewExtension = [livePreviewPlugin, liveBlockField];

/** 编辑 / 分栏模式下启用的扩展：Frontmatter 行样式。 */
const sourceFrontmatterExtension = [sourceFrontmatterPlugin];

// ---------- 粘贴 / 拖拽图片入库 ----------

const IMAGE_MIME_EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/bmp": "bmp",
};
const SUPPORTED_IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp"]);
const MAX_IMAGE_UPLOAD_BYTES = 20 * 1024 * 1024;

/** 根据 MIME 或文件名推断可保存的图片扩展名。 */
function getImageExtension(file: File): string | null {
  const byMime = IMAGE_MIME_EXTENSIONS[file.type.toLowerCase()];
  if (byMime) return byMime;
  const name = file.name.toLowerCase();
  const dot = name.lastIndexOf(".");
  if (dot >= 0) {
    const ext = name.slice(dot + 1);
    if (SUPPORTED_IMAGE_EXTENSIONS.has(ext)) return ext === "jpeg" ? "jpg" : ext;
  }
  return null;
}

/** 从剪贴板数据中提取图片文件。 */
function getClipboardImageFiles(data: DataTransfer | null): File[] {
  if (!data) return [];
  const files: File[] = [];
  if (data.items) {
    for (const item of Array.from(data.items)) {
      if (item.kind !== "file" || !item.type.toLowerCase().startsWith("image/")) continue;
      const file = item.getAsFile();
      if (file && getImageExtension(file)) files.push(file);
    }
  }
  if (files.length === 0 && data.files) {
    for (const file of Array.from(data.files)) {
      if (file.type.toLowerCase().startsWith("image/") && getImageExtension(file)) {
        files.push(file);
      }
    }
  }
  return files;
}

/** 从拖拽数据中提取图片文件。 */
function getDroppedImageFiles(data: DataTransfer | null): File[] {
  if (!data) return [];
  const files: File[] = [];
  for (const file of Array.from(data.files ?? [])) {
    if (file.type.toLowerCase().startsWith("image/") && getImageExtension(file)) {
      files.push(file);
    }
  }
  return files;
}

/** 生成 Markdown 图片 alt 文本（去掉文件名扩展名与特殊字符）。 */
function imageAltFromFile(file: File, fallback: string): string {
  const base = file.name.replace(/\.[^.]+$/, "").replace(/[[\]\n\r]/g, "").trim();
  return base || fallback;
}

/**
 * 将粘贴/拖拽的图片文件保存到当前笔记所在目录的 `assets/` 下，
 * 并插入 `![alt](assets/xxx.png)` 引用。
 */
async function saveAndInsertImages(
  view: EditorView,
  files: File[],
  position: number,
  fallbackAlt: string,
  onError?: (message: string) => void,
) {
  const context = view.state.facet(markdownRenderContextFacet);
  if (!context.workspace || !context.documentPath) {
    onError?.("请先打开工作区与笔记后再插入图片");
    return;
  }
  const snippets: string[] = [];
  for (const file of files) {
    const extension = getImageExtension(file);
    if (!extension) {
      onError?.(`不支持的图片格式：${file.name || file.type || "未知"}`);
      continue;
    }
    if (file.size > MAX_IMAGE_UPLOAD_BYTES) {
      onError?.(`图片过大（超过 20MB）：${file.name || "剪贴板图片"}`);
      continue;
    }
    try {
      const buffer = await file.arrayBuffer();
      const bytes = Array.from(new Uint8Array(buffer));
      const saved = await invoke<{ path: string; markdownPath: string }>("save_image", {
        workspace: context.workspace,
        documentPath: context.documentPath,
        extension,
        bytes,
      });
      const alt = imageAltFromFile(file, fallbackAlt);
      snippets.push(`![${alt}](${saved.markdownPath})`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      onError?.(`保存图片失败：${message}`);
    }
  }
  if (snippets.length === 0) return;
  const insertText = snippets.join("\n");
  const safePos = Math.max(0, Math.min(position, view.state.doc.length));
  view.dispatch({
    changes: { from: safePos, insert: insertText },
    selection: { anchor: safePos + insertText.length },
  });
}

export const Editor = forwardRef<EditorHandle, EditorProps>(function Editor(
  {
    value,
    livePreview = false,
    workspace = null,
    documentPath = null,
    theme,
    initialLine = 1,
    showLineNumbers = true,
    onChange,
    onCursorLine,
    onImageError,
    onOpenWiki,
  },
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
  // 用于动态更新图片解析上下文（工作区/当前笔记路径）。
  const imageContextCompartmentRef = useRef<Compartment | null>(null);
  if (!imageContextCompartmentRef.current) {
    imageContextCompartmentRef.current = new Compartment();
  }
  const imageContextCompartment = imageContextCompartmentRef.current;
  // 用于动态开启/关闭行号与行号栏高亮。
  const lineNumbersCompartmentRef = useRef<Compartment | null>(null);
  if (!lineNumbersCompartmentRef.current) {
    lineNumbersCompartmentRef.current = new Compartment();
  }
  const lineNumbersCompartment = lineNumbersCompartmentRef.current;
  // 外部同步内容时置为 true，避免把程序化更新再次触发 onChange。
  const suppressRef = useRef(false);
  // 回调保存在 ref 中，使编辑器只需初始化一次仍能调用最新回调。
  const onChangeRef = useRef(onChange);
  const onCursorLineRef = useRef(onCursorLine);
  const onImageErrorRef = useRef(onImageError);
  const onOpenWikiRef = useRef(onOpenWiki);

  onChangeRef.current = onChange;
  onCursorLineRef.current = onCursorLine;
  onImageErrorRef.current = onImageError;
  onOpenWikiRef.current = onOpenWiki;

  const actions = useMemo<MarkdownActions>(
    () => ({
      openWiki: (page, heading) => onOpenWikiRef.current?.(page, heading),
      openUrl: (href) => {
        void openUrl(href).catch((error) => {
          console.error("打开链接失败", error);
        });
      },
      toggleTask: (line) => {
        const view = viewRef.current;
        if (view) toggleTaskInView(view, line);
      },
      jumpToFootnote: (label) => {
        const view = viewRef.current;
        if (!view) return;
        const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const pattern = new RegExp(`^\\s*\\[\\^${escaped}\\]:`);
        for (let n = 1; n <= view.state.doc.lines; n += 1) {
          const line = view.state.doc.line(n);
          if (!pattern.test(line.text)) continue;
          view.dispatch({
            selection: { anchor: line.from },
            effects: EditorView.scrollIntoView(line.from, { y: "center" }),
          });
          view.focus();
          return;
        }
      },
    }),
    [],
  );

  // 首次挂载时创建 EditorView，卸载时销毁。
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    // 首次挂载时根据传入的 initialLine 将光标放到上次浏览行。
    // CodeMirror 内部会把 CRLF 规范化为 LF，因此起始偏移也按规范化文本计算。
    const normalizedValue = normalizeLineEndings(value);
    const startPos = lineStartOffset(normalizedValue, initialLine);
    const state = EditorState.create({
      doc: normalizedValue,
      selection: { anchor: startPos },
      extensions: [
        lineNumbersCompartment.of(
          showLineNumbers ? [lineNumbers(), highlightActiveLineGutter()] : [],
        ),
        highlightActiveLine(),
        history(),
        drawSelection(),
        dropCursor(),
        EditorView.lineWrapping,
        // 传入语言描述列表，让围栏代码块按语言高亮；启用与预览对齐的 GFM 扩展。
        markdown({
          codeLanguages: languages,
          extensions: [Table, TaskList, Strikethrough, Subscript, Superscript],
        }),
        syntaxHighlighting(markdownHighlightStyle),
        editorTheme,
        imageContextCompartment.of(
          markdownRenderContextFacet.of({ workspace, documentPath, theme }),
        ),
        markdownActionsFacet.of(actions),
        liveCompartment.of(
          livePreview ? livePreviewExtension : sourceFrontmatterExtension,
        ),
        // 粘贴/拖拽图片：保存到工作区 assets 目录并插入 Markdown 引用。
        EditorView.domEventHandlers({
          paste(event, view) {
            const files = getClipboardImageFiles(event.clipboardData);
            if (files.length === 0) return false;
            event.preventDefault();
            const pos = view.state.selection.main.from;
            void saveAndInsertImages(
              view,
              files,
              pos,
              "粘贴图片",
              (message) => onImageErrorRef.current?.(message),
            );
            return true;
          },
          drop(event, view) {
            const files = getDroppedImageFiles(event.dataTransfer);
            if (files.length === 0) return false;
            event.preventDefault();
            const pos =
              view.posAtCoords({ x: event.clientX, y: event.clientY }) ??
              view.state.selection.main.from;
            void saveAndInsertImages(
              view,
              files,
              pos,
              "拖拽图片",
              (message) => onImageErrorRef.current?.(message),
            );
            return true;
          },
        }),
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

  // 设置中切换行号显示时，动态重配置行号扩展（不重建编辑器，保留内容与选区）。
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: lineNumbersCompartment.reconfigure(
        showLineNumbers ? [lineNumbers(), highlightActiveLineGutter()] : [],
      ),
    });
  }, [lineNumbersCompartment, showLineNumbers]);

  // 工作区或当前笔记变化时更新渲染上下文，触发实时模式图片/扩展重新解析。
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const next = { workspace, documentPath, theme };
    if (isSameRenderContext(view.state.facet(markdownRenderContextFacet), next)) return;
    view.dispatch({
      effects: imageContextCompartment.reconfigure(
        markdownRenderContextFacet.of(next),
      ),
    });
  }, [imageContextCompartment, workspace, documentPath, theme]);

  // 当父组件切换文件或从预览模式返回时，将新内容同步到编辑器。
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    const normalizedValue = normalizeLineEndings(value);
    // CRLF 文件被 CodeMirror 规范化后与原始 value 长度不同，但内容等价；
    // 此时不能整篇替换文档，否则会把光标与滚动位置重置到文档开头。
    if (current === normalizedValue) return;
    suppressRef.current = true;
    view.dispatch({
      changes: { from: 0, to: current.length, insert: normalizedValue },
      selection: { anchor: 0 },
      effects: EditorView.scrollIntoView(0, { y: "start" }),
    });
    suppressRef.current = false;
  }, [value]);

  // 暴露命令式方法给父组件（大纲跳转、搜索结果定位、预览区任务勾选回写）。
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
      selectTextInLine(line: number, query: string): boolean {
        const view = viewRef.current;
        if (!view) return false;
        const needle = query.trim();
        if (!needle) return false;
        const clamped = Math.max(1, Math.min(Math.floor(line), view.state.doc.lines));
        const lineInfo = view.state.doc.line(clamped);
        const index = lineInfo.text.toLowerCase().indexOf(needle.toLowerCase());
        if (index < 0) return false;
        const from = lineInfo.from + index;
        const to = from + needle.length;
        view.dispatch({
          selection: { anchor: from, head: Math.min(to, lineInfo.to) },
          effects: EditorView.scrollIntoView(from, { y: "center" }),
        });
        view.focus();
        return true;
      },
      toggleTaskAtLine(line: number): boolean {
        const view = viewRef.current;
        if (!view) return false;
        return toggleTaskInView(view, line);
      },
      focus() {
        viewRef.current?.focus();
      },
    }),
    [],
  );

  return <div className="editor-container" ref={containerRef} />;
});
