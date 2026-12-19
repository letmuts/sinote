/**
 * YAML Frontmatter 解析工具。
 *
 * 仅支持位于文档最顶部的 YAML Frontmatter：
 * - 第一行必须是 `---`（允许 UTF-8 BOM 与行尾空白）；
 * - 结束行必须是 `---` 或 `...`；
 * - 没有闭合分隔线时不视为 Frontmatter，保持普通 Markdown 行为。
 *
 * 所有模式（预览、实时、大纲、字数统计、HTML 块检测）共用本模块，
 * 以保证行号偏移与解析结果一致。
 */
export interface FrontmatterInfo {
  /** 是否存在合法的 YAML Frontmatter。 */
  hasFrontmatter: boolean;
  /** 原始 Frontmatter 文本（包含首尾分隔线，换行统一为 \n）。 */
  raw: string;
  /** 两条分隔线之间的 YAML 内容。 */
  yaml: string;
  /** 去掉 Frontmatter 后的正文（换行统一为 \n）。 */
  body: string;
  /** Frontmatter 起始行号（1 起始，恒为 1）。 */
  startLine: number;
  /** Frontmatter 结束分隔线行号（1 起始）。 */
  endLine: number;
  /** 从正文行号换算回原始文件行号时需要增加的行数。 */
  lineOffset: number;
  /** 从 YAML 中粗略提取的顶层字段名列表，仅用于界面提示。 */
  fields: string[];
}

const EMPTY_FRONTMATTER: FrontmatterInfo = {
  hasFrontmatter: false,
  raw: "",
  yaml: "",
  body: "",
  startLine: 0,
  endLine: 0,
  lineOffset: 0,
  fields: [],
};

/** 粗略提取 YAML 顶层字段名，用于在实时模式提示文档包含哪些元数据。 */
function extractFields(yaml: string): string[] {
  const fields: string[] = [];
  for (const line of yaml.split("\n")) {
    // 忽略空行、注释行和缩进的嵌套内容
    if (!line.trim() || line.trimStart().startsWith("#") || /^[ \t]/.test(line)) continue;
    const match = /^([^:#][^:]*?)\s*:(?:\s|$)/.exec(line);
    if (match) {
      const key = match[1].trim().replace(/^["']|["']$/g, "");
      if (key) fields.push(key);
    }
  }
  return fields;
}

/**
 * 解析文档顶部的 YAML Frontmatter。
 * 不解析 YAML 值本身，只负责定位范围、拆分正文和提取顶层字段名。
 */
export function parseFrontmatter(source: string): FrontmatterInfo {
  // 去除 UTF-8 BOM 后再判断首行，避免 BOM 导致 `---` 无法识别。
  const normalized = source.startsWith("\uFEFF") ? source.slice(1) : source;
  const lines = normalized.split(/\r?\n/);

  if (lines.length < 2 || !/^---[ \t]*$/.test(lines[0])) {
    return { ...EMPTY_FRONTMATTER, body: normalized };
  }

  let closeIndex = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[i])) {
      closeIndex = i;
      break;
    }
  }
  // 没有闭合分隔线时按普通 Markdown 处理。
  if (closeIndex < 1) {
    return { ...EMPTY_FRONTMATTER, body: normalized };
  }

  const raw = lines.slice(0, closeIndex + 1).join("\n");
  const yaml = lines.slice(1, closeIndex).join("\n");
  const body = lines.slice(closeIndex + 1).join("\n");
  return {
    hasFrontmatter: true,
    raw,
    yaml,
    body,
    startLine: 1,
    endLine: closeIndex + 1,
    lineOffset: closeIndex + 1,
    fields: extractFields(yaml),
  };
}
