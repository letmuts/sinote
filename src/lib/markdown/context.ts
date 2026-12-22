/**
 * 预览与实时模式共享的渲染上下文与交互动作类型。
 */
import { Facet } from "@codemirror/state";
import type { ImageContext } from "../images";

export interface MarkdownRenderContext extends ImageContext {
  /** 本次渲染的唯一标识，用于脚注/标题/公式等 DOM id 命名空间，避免分栏模式重复。 */
  renderId?: string;
  /** 当前主题偏好，用于 Mermaid 跟随浅色/深色主题渲染。 */
  theme?: string;
}

export interface MarkdownActions {
  /** 打开（或解析）一个 Wiki 链接目标。 */
  openWiki?: (page: string, heading?: string) => void;
  /** 切换指定行（1 起始）的任务复选框状态。 */
  toggleTask?: (line: number) => void;
  /** 跳转到指定标签的脚注定义行。 */
  jumpToFootnote?: (label: string) => void;
  /** 打开外部链接。 */
  openUrl?: (href: string) => void;
}

/** 实时模式使用的渲染上下文 Facet。 */
export const markdownRenderContextFacet = Facet.define<
  MarkdownRenderContext,
  MarkdownRenderContext
>({
  combine(values) {
    return values.length > 0 ? values[values.length - 1] : {};
  },
});

/** 实时模式 Widget 使用的交互动作 Facet。 */
export const markdownActionsFacet = Facet.define<MarkdownActions, MarkdownActions>({
  combine(values) {
    return values.length > 0 ? values[values.length - 1] : {};
  },
});

export function isSameRenderContext(
  a: MarkdownRenderContext,
  b: MarkdownRenderContext,
): boolean {
  return (
    a.workspace === b.workspace &&
    a.documentPath === b.documentPath &&
    a.theme === b.theme
  );
}
