/**
 * 字数统计工具。
 *
 * 统计口径：
 * - 每个中日韩字符（含假名、韩文）计 1 字；
 * - 每段连续的英文/数字字符计 1 字；
 * - 空白字符与标点符号不计入；
 * - 统计前先去除 Markdown 语法标记，只统计可见文本。
 */
import { parseFrontmatter } from "./frontmatter";

const CJK_PATTERN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/;
const CJK_GLOBAL = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g;
const WORD_PATTERN = /[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*/g;

/** 去除 Markdown 语法，仅保留可见文本内容。 */
export function stripMarkdown(source: string): string {
  const withoutFences = source
    // 去除代码围栏标记行，但保留其中代码内容继续计时。
    .replace(/^```.*$/gm, "")
    .replace(/^~~~.*$/gm, "")
    // 去除标题、引用、列表、任务列表前缀。
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, "")
    .replace(/^[ \t]*>[ \t]?/gm, "")
    .replace(/^[ \t]*[-*+][ \t]+\[[ xX]\][ \t]+/gm, "")
    .replace(/^[ \t]*[-*+][ \t]+/gm, "")
    .replace(/^[ \t]*\d+[.)][ \t]+/gm, "")
    // 去除分隔线与表格分隔行。
    .replace(/^[ \t]*([-*_])([ \t]*\1){2,}[ \t]*$/gm, "")
    .replace(/^[ \t]*\|?[ \t]*:?-{3,}:?[ \t]*(\|[ \t]*:?-{3,}:?[ \t]*)*\|?[ \t]*$/gm, " ");

  return withoutFences
    // 图片只统计替代文字，链接只统计链接文本。
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/[|>*_~#]/g, " ");
}

/**
 * 按约定口径统计 Markdown 文档字数。
 * YAML Frontmatter 属于元数据，不计入正文字数。
 */
export function countWords(source: string): number {
  const frontmatter = parseFrontmatter(source);
  const body = frontmatter.hasFrontmatter ? frontmatter.body : source;
  const text = stripMarkdown(body);
  let count = 0;

  // 先逐个统计中日韩字符。
  for (const ch of text) {
    if (CJK_PATTERN.test(ch)) count += 1;
  }
  // 将中日韩字符替换为空格后，再按英文/数字连续段计数。
  const withoutCjk = text.replace(CJK_GLOBAL, " ");
  const words = withoutCjk.match(WORD_PATTERN);
  if (words) count += words.length;
  return count;
}
