/**
 * 预览式 Markdown 渲染容器：挂载统一渲染管线生成的 HTML，
 * 并通过共享 enhanceMarkdownDom 完成 KaTeX、Mermaid 与交互事件绑定。
 */
import { useEffect, useRef } from "react";
import type { MarkdownActions, MarkdownRenderContext } from "../lib/markdown/context";
import { enhanceMarkdownDom } from "../lib/markdown/dom";

interface MarkdownPreviewProps {
  html: string;
  context: MarkdownRenderContext;
  actions: MarkdownActions;
  className?: string;
}

export function MarkdownPreview({
  html,
  context,
  actions,
  className,
}: MarkdownPreviewProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);

  const contextKey = `${context.workspace ?? ""}\u0000${context.documentPath ?? ""}\u0000${context.renderId ?? "preview"}\u0000${context.theme ?? ""}`;

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    container.innerHTML = html;
    return enhanceMarkdownDom(container, context, actions);
    // context 对象按关键字段变化触发，避免每次父组件渲染都重建 DOM。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [html, contextKey, actions]);

  return <div ref={containerRef} className={className} />;
}
