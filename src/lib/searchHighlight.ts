/**
 * 预览区搜索高亮：在渲染后的 Markdown DOM 中把匹配搜索词的文本包裹为 `<mark>`。
 *
 * 仅操作预览区 DOM，不修改 Markdown 源码；每次应用前会先清理上一次生成的
 * 高亮节点，避免搜索词变化时嵌套或残留旧高亮。
 */
const HIGHLIGHT_CLASS = "search-highlight";
const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "TEXTAREA", "NOSCRIPT"]);

/** 清除预览区中由本模块生成的搜索高亮标记。 */
function clearSearchHighlights(root: HTMLElement) {
  const marks = root.querySelectorAll<HTMLElement>(`mark.${HIGHLIGHT_CLASS}`);
  for (const mark of Array.from(marks)) {
    const parent = mark.parentNode;
    if (!parent) continue;
    while (mark.firstChild) {
      parent.insertBefore(mark.firstChild, mark);
    }
    parent.removeChild(mark);
    parent.normalize();
  }
}

/** 判断文本节点是否位于不应高亮的标签内（如脚本、样式）。 */
function isSkippedTextNode(node: Text, root: HTMLElement): boolean {
  let element = node.parentElement;
  while (element && element !== root) {
    if (SKIP_TAGS.has(element.tagName)) return true;
    element = element.parentElement;
  }
  return false;
}

/** 对预览容器内的匹配文字应用黄色高亮；query 为空时仅清理旧高亮。 */
export function applySearchHighlight(root: HTMLElement, rawQuery: string) {
  clearSearchHighlights(root);
  const needle = rawQuery.trim().toLowerCase();
  if (!needle) return;

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const textNodes: Text[] = [];
  let current = walker.nextNode();
  while (current) {
    const node = current as Text;
    if (node.data && !isSkippedTextNode(node, root)) {
      textNodes.push(node);
    }
    current = walker.nextNode();
  }

  for (const node of textNodes) {
    const text = node.data;
    const lower = text.toLowerCase();
    let match = lower.indexOf(needle, 0);
    if (match < 0) continue;

    const fragment = document.createDocumentFragment();
    let from = 0;
    while (match >= 0) {
      if (match > from) {
        fragment.appendChild(document.createTextNode(text.slice(from, match)));
      }
      const mark = document.createElement("mark");
      mark.className = HIGHLIGHT_CLASS;
      mark.textContent = text.slice(match, match + needle.length);
      fragment.appendChild(mark);
      from = match + needle.length;
      match = lower.indexOf(needle, from);
    }
    if (from < text.length) {
      fragment.appendChild(document.createTextNode(text.slice(from)));
    }
    node.parentNode?.replaceChild(fragment, node);
  }
}
