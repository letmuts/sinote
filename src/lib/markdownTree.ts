/**
 * Lezer Markdown 语法树工具。
 *
 * 实时模式的行内/行级装饰与块级结构识别（表格、HTML 块）统一从语法树读取，
 * 不再使用正则逐行重新解析 Markdown。预览 HTML 仍由 markdown-it 渲染（见 markdown.ts）。
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { SyntaxNode, Tree } from "@lezer/common";
import type { FrontmatterInfo } from "./frontmatter";

/** 文档中一段源代码范围。 */
export interface TextRange {
  from: number;
  to: number;
}

/** 顶层 GFM 表格的源码范围（行号 1 起始，endLine 包含在块内）。 */
export interface TableRange {
  from: number;
  to: number;
  startLine: number;
  endLine: number;
  source: string;
}

/** 块级 HTML 的源码范围（行号 1 起始，endLine 包含在块内）。 */
export interface HtmlBlockRange {
  from: number;
  to: number;
  startLine: number;
  endLine: number;
  content: string;
}

/** 解析后的图片信息（alt 与目标地址；引用式图片已按定义解析）。 */
export interface ImageDescriptor {
  alt: string;
  destination: string | null;
  /** 引用式图片使用的引用标签；非引用图片为 null。 */
  referenceLabel: string | null;
}

/** 独立成行的图片所在行范围。 */
export interface BlockImageRange extends ImageDescriptor {
  from: number;
  to: number;
  startLine: number;
  endLine: number;
}

/** 获取语法树节点的直接子节点列表。 */
export function getChildNodes(node: SyntaxNode): SyntaxNode[] {
  const children: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) {
    children.push(child);
  }
  return children;
}

/** 强制语法树覆盖整篇文档，保证块级结构扫描完整；超时则退回当前可用的部分树。 */
export function getMarkdownTree(state: EditorState): Tree {
  const tree = syntaxTree(state);
  if (tree.length >= state.doc.length) return tree;
  return ensureSyntaxTree(state, state.doc.length, 100) ?? tree;
}

/** 判断行号是否落在 Frontmatter 范围内（Frontmatter 由独立工具处理，不属于 Markdown 语法树）。 */
export function isFrontmatterLine(line: number, frontmatter: FrontmatterInfo): boolean {
  return frontmatter.hasFrontmatter && line <= frontmatter.endLine;
}

/**
 * 遍历多个可见范围内重叠的语法树节点，并避免同一节点在多个范围中重复访问。
 * visit 返回 false 时跳过该节点的子树。
 */
export function forEachNodeInRanges(
  tree: Tree,
  ranges: readonly TextRange[],
  visit: (node: SyntaxNode) => boolean | void,
): void {
  const seen = new Set<string>();
  for (const range of ranges) {
    if (range.to < range.from) continue;
    tree.iterate({
      from: range.from,
      to: range.to,
      enter(ref) {
        const key = `${ref.from}:${ref.to}:${ref.name}`;
        if (seen.has(key)) return undefined;
        seen.add(key);
        return visit(ref.node);
      },
    });
  }
}

/** 收集文档顶层（Document 直接子级）的所有 GFM 表格。 */
export function collectTableRanges(
  state: EditorState,
  frontmatter: FrontmatterInfo,
): TableRange[] {
  const doc = state.doc;
  const tree = getMarkdownTree(state);
  const tables: TableRange[] = [];
  tree.iterate({
    enter(ref) {
      if (ref.name !== "Table") return undefined;
      if (ref.node.parent?.name === "Document") {
        const startLine = doc.lineAt(ref.from).number;
        const endLine = doc.lineAt(Math.max(ref.from, ref.to - 1)).number;
        if (!isFrontmatterLine(startLine, frontmatter)) {
          const from = doc.line(startLine).from;
          const to = doc.line(endLine).to;
          tables.push({
            from,
            to,
            startLine,
            endLine,
            source: state.sliceDoc(from, to),
          });
        }
      }
      return false;
    },
  });
  return tables;
}

/** 规范化引用标签：去除多余空白并转小写（与 CommonMark 引用标签匹配规则一致）。 */
function normalizeReferenceLabel(label: string): string {
  return label.replace(/\s+/g, " ").trim().toLowerCase();
}

/** 解码链接目标：去掉尖括号包裹并处理常见反斜杠转义。 */
function decodeLinkDestination(raw: string): string {
  let value = raw.trim();
  if (value.startsWith("<") && value.endsWith(">")) {
    value = value.slice(1, -1);
  }
  return value.replace(/\\([\\`*{}\[\]()#+\-.!_>~| ])/g, "$1");
}

/** 收集文档中的引用式链接/图片定义（`[label]: destination`）。 */
export function collectImageDefinitions(state: EditorState): Map<string, string> {
  const tree = getMarkdownTree(state);
  const definitions = new Map<string, string>();
  tree.iterate({
    enter(ref) {
      if (ref.name !== "LinkReference") return undefined;
      const children = getChildNodes(ref.node);
      const labelNode = children.find((child) => child.name === "LinkLabel");
      const urlNode = children.find((child) => child.name === "URL");
      if (labelNode && urlNode) {
        const rawLabel = state.sliceDoc(labelNode.from, labelNode.to);
        const inner =
          rawLabel.startsWith("[") && rawLabel.endsWith("]")
            ? rawLabel.slice(1, -1)
            : rawLabel;
        const key = normalizeReferenceLabel(inner);
        if (key && !definitions.has(key)) {
          definitions.set(key, decodeLinkDestination(state.sliceDoc(urlNode.from, urlNode.to)));
        }
      }
      return false;
    },
  });
  return definitions;
}

/** 从 Lezer `Image` 节点提取 alt 与图片目标，并解析引用式图片定义。 */
export function getImageDescriptor(
  state: EditorState,
  imageNode: SyntaxNode,
  definitions: Map<string, string>,
): ImageDescriptor {
  const children = getChildNodes(imageNode);
  const marks = children.filter((child) => child.name === "LinkMark");
  const alt = marks.length >= 2 ? state.sliceDoc(marks[0].to, marks[1].from) : "";

  const urlNode = children.find((child) => child.name === "URL");
  if (urlNode) {
    return {
      alt,
      destination: decodeLinkDestination(state.sliceDoc(urlNode.from, urlNode.to)),
      referenceLabel: null,
    };
  }

  const labelNode = children.find((child) => child.name === "LinkLabel");
  if (labelNode) {
    // `![alt][ref]` 或折叠引用 `![alt][]`（空标签时使用 alt 作为引用标签）。
    const rawLabel = state.sliceDoc(labelNode.from, labelNode.to);
    const inner =
      rawLabel.startsWith("[") && rawLabel.endsWith("]") ? rawLabel.slice(1, -1) : rawLabel;
    const referenceLabel = inner.trim() ? inner : alt;
    const destination = definitions.get(normalizeReferenceLabel(referenceLabel)) ?? null;
    return { alt, destination, referenceLabel };
  }

  // 简写引用 `![ref]`：用 alt 作为引用标签。
  const destination = definitions.get(normalizeReferenceLabel(alt)) ?? null;
  return { alt, destination, referenceLabel: alt };
}

/**
 * 收集独立成行（该行仅包含图片语法，允许前后空白）的图片范围，
 * 供实时模式以块级 Widget 渲染。已归属 Frontmatter / HTML 块 / 表格的行不重复收集。
 */
export function collectBlockImageRanges(
  state: EditorState,
  frontmatter: FrontmatterInfo,
  definitions: Map<string, string>,
  excludedLines: ReadonlySet<number>,
): BlockImageRange[] {
  const doc = state.doc;
  const tree = getMarkdownTree(state);
  const images: BlockImageRange[] = [];
  tree.iterate({
    enter(ref) {
      if (ref.name !== "Image") return undefined;
      const startLine = doc.lineAt(ref.from).number;
      const endLine = doc.lineAt(Math.max(ref.from, ref.to - 1)).number;
      if (startLine !== endLine) return false;
      if (isFrontmatterLine(startLine, frontmatter) || excludedLines.has(startLine)) {
        return false;
      }
      const line = doc.line(startLine);
      const imageText = state.sliceDoc(ref.from, ref.to);
      if (line.text.trim() !== imageText.trim()) return false;
      const descriptor = getImageDescriptor(state, ref.node, definitions);
      images.push({
        from: line.from,
        to: line.to,
        startLine,
        endLine,
        ...descriptor,
      });
      return false;
    },
  });
  return images;
}

/** 收集所有块级 HTML（普通 HTML 块、注释块、处理指令块）。 */
export function collectHtmlBlockRanges(
  state: EditorState,
  frontmatter: FrontmatterInfo,
): HtmlBlockRange[] {
  const doc = state.doc;
  const tree = getMarkdownTree(state);
  const blocks: HtmlBlockRange[] = [];
  const blockNames = new Set(["HTMLBlock", "CommentBlock", "ProcessingInstructionBlock"]);
  tree.iterate({
    enter(ref) {
      if (!blockNames.has(ref.name)) return undefined;
      const startLine = doc.lineAt(ref.from).number;
      if (isFrontmatterLine(startLine, frontmatter)) return false;
      const endLine = doc.lineAt(Math.max(ref.from, ref.to - 1)).number;
      const from = doc.line(startLine).from;
      const to = doc.line(endLine).to;
      blocks.push({
        from,
        to,
        startLine,
        endLine,
        content: state.sliceDoc(ref.from, ref.to),
      });
      return false;
    },
  });
  return blocks;
}
