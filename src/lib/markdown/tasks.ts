/**
 * GFM 任务列表标记解析与切换工具。
 * 预览模式与实时编辑器共用同一套行内匹配规则，避免两处判断不一致。
 */
const TASK_LINE_RE = /^(\s*(?:[-*+]|\d+[.)])\s+\[)([ xX])(\])/;

export interface TaskMarkerToggle {
  /** 标记字符在行文本中的 0 起始下标（`[ ]` 中的空格或 x）。 */
  index: number;
  /** 替换后的字符：`" "` 或 `"x"`。 */
  replacement: string;
}

/** 解析一行中的任务标记，返回需要替换的字符位置；不是任务行时返回 null。 */
export function getTaskMarkerToggle(lineText: string): TaskMarkerToggle | null {
  const match = TASK_LINE_RE.exec(lineText);
  if (!match) return null;
  const checked = match[2].toLowerCase() === "x";
  return {
    index: match[1].length,
    replacement: checked ? " " : "x",
  };
}

/** 切换整篇文档中指定行（1 起始）的任务状态；行不是任务行或越界返回 null。 */
export function toggleTaskInContent(content: string, lineNumber: number): string | null {
  const lines = content.split("\n");
  const index = Math.floor(lineNumber) - 1;
  if (index < 0 || index >= lines.length) return null;
  const toggle = getTaskMarkerToggle(lines[index]);
  if (!toggle) return null;
  const line = lines[index];
  lines[index] =
    line.slice(0, toggle.index) + toggle.replacement + line.slice(toggle.index + 1);
  return lines.join("\n");
}
