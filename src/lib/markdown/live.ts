/**
 * 实时模式共享扫描器：从源码行范围提取块级/行内扩展语法。
 * 块级与行内结果都交给统一 markdown-it 渲染管线与 DOM 增强层，
 * 不在 Editor 组件中重复实现各特性的 HTML 规则。
 */
import type { Text } from "@codemirror/state";
import type { FrontmatterInfo } from "../frontmatter";
import { parseWikiInner, type WikiTarget } from "./index";

export type CustomBlockKind = "mermaid" | "math" | "container" | "footnote";

export interface CustomBlockRange {
  kind: CustomBlockKind;
  startLine: number;
  endLine: number;
  from: number;
  to: number;
  source: string;
  info?: string;
  label?: string;
}

export type LiveInlineToken =
  | {
      kind: "mark";
      from: number;
      to: number;
      openFrom: number;
      openTo: number;
      closeFrom: number;
      closeTo: number;
    }
  | {
      kind: "math";
      from: number;
      to: number;
      tex: string;
      displayMode: boolean;
    }
  | {
      kind: "wiki";
      from: number;
      to: number;
      target: WikiTarget;
    }
  | {
      kind: "footnoteRef";
      from: number;
      to: number;
      label: string;
    }
  | {
      kind: "headingAttr";
      from: number;
      to: number;
    };

const CONTAINER_TYPES = new Set([
  "note",
  "tip",
  "info",
  "warning",
  "danger",
  "details",
  "quote",
  "example",
]);

const FENCE_OPEN_RE = /^\s{0,3}(`{3,}|~{3,})(.*)$/;
const HEADING_ATTR_VALID_RE =
  /^(?:#[A-Za-z0-9_-]+|\.[A-Za-z0-9_-]+|data-[a-z0-9-]+=(?:"[^"]*"|'[^']*'))(?:\s+(?:#[A-Za-z0-9_-]+|\.[A-Za-z0-9_-]+|data-[a-z0-9-]+=(?:"[^"]*"|'[^']*')))*$/;

function isFenceClose(line: string, char: string, len: number): boolean {
  const re = new RegExp(`^\\s{0,3}${char === "`" ? "`" : "~"}{${len},}\\s*$`);
  return re.test(line);
}

function pushBlockRange(
  doc: Text,
  ranges: CustomBlockRange[],
  covered: Set<number>,
  kind: CustomBlockKind,
  startLine: number,
  endLine: number,
  info?: string,
  label?: string,
) {
  const start = Math.max(1, Math.min(startLine, doc.lines));
  const end = Math.max(start, Math.min(endLine, doc.lines));
  for (let n = start; n <= end; n += 1) covered.add(n);
  ranges.push({
    kind,
    startLine: start,
    endLine: end,
    from: doc.line(start).from,
    to: doc.line(end).to,
    source: doc.sliceString(doc.line(start).from, doc.line(end).to),
    info,
    label,
  });
}

/**
 * 扫描自定义块：自定义容器、Mermaid 围栏块、`$$` 块级公式与脚注定义。
 * 普通围栏代码块会被整体跳过，避免误识别其中的 `$$`、`:::` 或 `[^x]:`。
 */
export function collectCustomBlockRanges(
  doc: Text,
  frontmatter: FrontmatterInfo,
  excludedLines: ReadonlySet<number>,
): CustomBlockRange[] {
  const ranges: CustomBlockRange[] = [];
  const covered = new Set<number>();
  const frontmatterEnd = frontmatter.hasFrontmatter ? frontmatter.endLine : 0;
  const isFrontmatter = (line: number) => line <= frontmatterEnd;

  // 第一遍：自定义容器（容器内部可能包含表格、HTML 或其他代码块，整体优先接管）。
  let fence: { char: string; len: number } | null = null;
  for (let i = 1; i <= doc.lines; i += 1) {
    if (isFrontmatter(i)) continue;
    const text = doc.line(i).text;
    if (fence) {
      if (isFenceClose(text, fence.char, fence.len)) fence = null;
      continue;
    }
    const fenceMatch = FENCE_OPEN_RE.exec(text);
    if (fenceMatch) {
      fence = { char: fenceMatch[1][0], len: fenceMatch[1].length };
      continue;
    }
    const containerMatch = /^\s{0,3}:{3,}\s+([A-Za-z][\w-]*)(?:\s+(.*))?$/.exec(text);
    if (containerMatch && CONTAINER_TYPES.has(containerMatch[1].toLowerCase())) {
      let end = doc.lines;
      for (let j = i + 1; j <= doc.lines; j += 1) {
        if (/^\s{0,3}:{3,}\s*$/.test(doc.line(j).text)) {
          end = j;
          break;
        }
      }
      pushBlockRange(
        doc,
        ranges,
        covered,
        "container",
        i,
        end,
        `${containerMatch[1]}${containerMatch[2] ? ` ${containerMatch[2]}` : ""}`,
      );
      i = end;
    }
  }

  // 第二遍：Mermaid 围栏块、块级公式、脚注定义。
  fence = null;
  for (let i = 1; i <= doc.lines; i += 1) {
    if (isFrontmatter(i) || covered.has(i)) continue;
    const text = doc.line(i).text;
    if (fence) {
      if (isFenceClose(text, fence.char, fence.len)) fence = null;
      continue;
    }
    if (excludedLines.has(i)) continue;

    const fenceMatch = FENCE_OPEN_RE.exec(text);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const info = fenceMatch[2].trim().split(/\s+/, 1)[0] ?? "";
      if (info.toLowerCase() === "mermaid") {
        let end = doc.lines;
        for (let j = i + 1; j <= doc.lines; j += 1) {
          if (isFenceClose(doc.line(j).text, marker[0], marker.length)) {
            end = j;
            break;
          }
        }
        pushBlockRange(doc, ranges, covered, "mermaid", i, end);
        i = end;
      } else {
        fence = { char: marker[0], len: marker.length };
      }
      continue;
    }

    const trimmed = text.trim();
    if (trimmed.startsWith("$$")) {
      const firstIndex = text.indexOf("$$");
      const secondIndex = text.indexOf("$$", firstIndex + 2);
      if (secondIndex >= 0) {
        pushBlockRange(doc, ranges, covered, "math", i, i);
      } else {
        let end = doc.lines;
        for (let j = i + 1; j <= doc.lines; j += 1) {
          if (doc.line(j).text.trim() === "$$") {
            end = j;
            break;
          }
        }
        pushBlockRange(doc, ranges, covered, "math", i, end);
        i = end;
      }
      continue;
    }

    const footnoteMatch = /^\[\^([^\]\s]+)\]:\s?/.exec(trimmed);
    if (footnoteMatch) {
      let end = i;
      for (let j = i + 1; j <= doc.lines; j += 1) {
        const nextText = doc.line(j).text;
        if (!nextText.trim()) break;
        if (/^\s*\[\^[^\]\s]+\]:/.test(nextText)) break;
        end = j;
      }
      pushBlockRange(doc, ranges, covered, "footnote", i, end, undefined, footnoteMatch[1]);
      i = end;
    }
  }

  return ranges.sort((a, b) => a.startLine - b.startLine);
}

function findClosingDelimiter(text: string, from: number, delimiter: string): number {
  let index = from;
  while (index < text.length) {
    const found = text.indexOf(delimiter, index);
    if (found < 0) return -1;
    if (found > 0 && text[found - 1] === "\\") {
      index = found + delimiter.length;
      continue;
    }
    return found;
  }
  return -1;
}

/**
 * 扫描单行源码中的行内扩展语法，返回绝对偏移范围。
 * 跳过反引号代码、内嵌 HTML 标签与普通 Markdown 链接目标。
 */
export function scanLiveLine(
  text: string,
  lineFrom: number,
  lineNumber: number,
): LiveInlineToken[] {
  void lineNumber;
  const tokens: LiveInlineToken[] = [];
  let limit = text.length;

  // 标题属性：非光标行隐藏末尾 `{#id .class}`。
  const headingMatch = /^\s{0,3}#{1,6}(?:\s|$)[^\n]*?(\s*\{([^{}\n]*)\})\s*$/.exec(text);
  if (headingMatch) {
    const attrText = headingMatch[2].trim();
    if (attrText && HEADING_ATTR_VALID_RE.test(attrText)) {
      const suffix = headingMatch[1];
      const start = headingMatch[0].length - suffix.length;
      tokens.push({
        kind: "headingAttr",
        from: lineFrom + start,
        to: lineFrom + text.length,
      });
      limit = start;
    }
  }

  let i = 0;
  while (i < limit) {
    const ch = text[i];
    if (ch === "\\") {
      if (text[i + 1] === "(" || text[i + 1] === "[") {
        const closeDelimiter = text[i + 1] === "(" ? "\\)" : "\\]";
        const close = findClosingDelimiter(text, i + 2, closeDelimiter);
        if (close >= 0 && close + 2 <= limit) {
          const tex = text.slice(i + 2, close);
          if (tex.trim()) {
            tokens.push({
              kind: "math",
              from: lineFrom + i,
              to: lineFrom + close + 2,
              tex,
              displayMode: text[i + 1] === "[",
            });
            i = close + 2;
            continue;
          }
        }
      }
      i += 2;
      continue;
    }
    if (ch === "`") {
      let run = 1;
      while (text[i + run] === "`") run += 1;
      const marker = "`".repeat(run);
      const close = text.indexOf(marker, i + run);
      if (close < 0) break;
      i = close + run;
      continue;
    }
    if (ch === "<" && /[A-Za-z/!]/.test(text[i + 1] ?? "")) {
      const close = text.indexOf(">", i + 1);
      if (close >= 0) {
        i = close + 1;
        continue;
      }
    }
    if (ch === "!" && text[i + 1] === "[") {
      const close = text.indexOf(")", i + 2);
      if (close >= 0 && close < limit) {
        i = close + 1;
        continue;
      }
    }
    if (ch === "[" && text[i + 1] === "[") {
      const close = text.indexOf("]]", i + 2);
      if (close >= 0 && close + 2 <= limit) {
        const target = parseWikiInner(text.slice(i + 2, close));
        if (target) {
          tokens.push({
            kind: "wiki",
            from: lineFrom + i,
            to: lineFrom + close + 2,
            target,
          });
          i = close + 2;
          continue;
        }
      }
    }
    if (ch === "[" && text[i + 1] === "^") {
      const match = /^\[\^([^\]\s]+)\]/.exec(text.slice(i, limit));
      if (match) {
        tokens.push({
          kind: "footnoteRef",
          from: lineFrom + i,
          to: lineFrom + i + match[0].length,
          label: match[1],
        });
        i += match[0].length;
        continue;
      }
    }
    if (ch === "[" && text[i + 1] !== "^" && text[i + 1] !== "[") {
      // 跳过普通 Markdown 链接/图片的完整语法，避免在链接目标中误解析。
      const closeBracket = text.indexOf("]", i + 1);
      if (closeBracket > 0 && text[closeBracket + 1] === "(") {
        const closeParen = text.indexOf(")", closeBracket + 2);
        if (closeParen >= 0 && closeParen < limit) {
          i = closeParen + 1;
          continue;
        }
      }
    }
    if (ch === "=" && text[i + 1] === "=" && text[i + 2] !== "=") {
      const close = findClosingDelimiter(text, i + 2, "==");
      if (close > i + 2 && close + 2 <= limit) {
        const content = text.slice(i + 2, close);
        if (content && !content.startsWith("=")) {
          tokens.push({
            kind: "mark",
            from: lineFrom + i,
            to: lineFrom + close + 2,
            openFrom: lineFrom + i,
            openTo: lineFrom + i + 2,
            closeFrom: lineFrom + close,
            closeTo: lineFrom + close + 2,
          });
          i = close + 2;
          continue;
        }
      }
    }
    if (ch === "$") {
      const doubleMarker = text[i + 1] === "$";
      const delimiter = doubleMarker ? "$$" : "$";
      const searchFrom = i + delimiter.length;
      const close = findClosingDelimiter(text, searchFrom, delimiter);
      if (close >= 0 && close + delimiter.length <= limit) {
        const tex = text.slice(searchFrom, close);
        const validSingle = !doubleMarker && /^[^\s]/.test(tex) && /[^\s]$/.test(tex);
        const validDouble = doubleMarker && tex.trim().length > 0;
        if ((validSingle || validDouble) && !/^\d+$/.test(tex.trim())) {
          tokens.push({
            kind: "math",
            from: lineFrom + i,
            to: lineFrom + close + delimiter.length,
            tex,
            displayMode: doubleMarker,
          });
          i = close + delimiter.length;
          continue;
        }
      }
    }
    i += 1;
  }

  return tokens;
}
