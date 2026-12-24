/**
 * 顶部多标签栏组件（位于自绘标题栏下方，占满整行）。
 * - 左侧展示打开的文件标签页，最多占用整行宽度的一半；
 * - 标签页过多时自动压缩宽度，仍超出则出现左右翻页按钮；
 * - 标签页右侧紧邻新建标签页按钮；
 * - 右侧预留空位，当前文件视图模式开关固定在最右侧。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { EditorMode, EditorTab } from "../types";
import { basename } from "../lib/path";
import { CloseIcon, FileIcon, PlusIcon } from "./Icons";

interface TabBarProps {
  /** 当前打开的全部标签页。 */
  tabs: EditorTab[];
  /** 当前激活的标签页标识。 */
  activeTabId: string | null;
  /** 切换到指定标签页。 */
  onActivateTab: (tabId: string) => void;
  /** 关闭指定标签页。 */
  onCloseTab: (tabId: string) => void;
  /** 新建空白标签页。 */
  onAddTab: () => void;
  /** 当前文件绑定的视图模式。 */
  editorMode: EditorMode;
  /** 切换当前文件的视图模式。 */
  onModeChange: (mode: EditorMode) => void;
  /** 是否存在当前文件（空白标签页或无标签页时隐藏视图切换）。 */
  showModeSwitch: boolean;
}

/** 文件视图（编辑模式）的可切换选项与显示文案。 */
const MODE_OPTIONS: Array<{ value: EditorMode; label: string; title?: string }> = [
  { value: "edit", label: "编辑" },
  {
    value: "live",
    label: "实时",
    title: "实时模式：单栏直接在 Markdown 上编辑并即时渲染排版",
  },
  { value: "split", label: "分栏" },
  { value: "preview", label: "预览" },
];

/** 标签栏左右翻页箭头。 */
function TabScrollArrow({ direction }: { direction: "left" | "right" }) {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {direction === "left" ? <polyline points="7.5 2.5 4 6 7.5 9.5" /> : <polyline points="4.5 2.5 8 6 4.5 9.5" />}
    </svg>
  );
}

export function TabBar({
  tabs,
  activeTabId,
  onActivateTab,
  onCloseTab,
  onAddTab,
  editorMode,
  onModeChange,
  showModeSwitch,
}: TabBarProps) {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  // 标签视口是否溢出（决定是否显示左右翻页按钮），以及左右是否还能继续滚动。
  const [overflow, setOverflow] = useState(false);
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);

  /** 重新计算标签视口的溢出与滚动状态。 */
  const updateScrollState = useCallback(() => {
    const el = viewportRef.current;
    if (!el) return;
    const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
    setOverflow(maxScroll > 1);
    setCanScrollLeft(el.scrollLeft > 1);
    setCanScrollRight(el.scrollLeft < maxScroll - 1);
  }, []);

  // 监听容器尺寸与滚动变化。
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return undefined;
    updateScrollState();
    const observer = new ResizeObserver(updateScrollState);
    observer.observe(el);
    el.addEventListener("scroll", updateScrollState, { passive: true });
    return () => {
      observer.disconnect();
      el.removeEventListener("scroll", updateScrollState);
    };
  }, [updateScrollState]);

  // 标签页列表或激活项变化后刷新溢出状态，并保证当前标签页可见。
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    updateScrollState();
    const activeEl = el.querySelector<HTMLElement>(".editor-tab.active");
    if (!activeEl) return;
    const viewportRect = el.getBoundingClientRect();
    const activeRect = activeEl.getBoundingClientRect();
    if (activeRect.left < viewportRect.left) {
      el.scrollBy({ left: activeRect.left - viewportRect.left - 4, behavior: "smooth" });
    } else if (activeRect.right > viewportRect.right) {
      el.scrollBy({ left: activeRect.right - viewportRect.right + 4, behavior: "smooth" });
    }
  }, [activeTabId, tabs, updateScrollState]);

  /** 向左或向右翻动标签视口。 */
  const scrollTabs = (direction: "left" | "right") => {
    const el = viewportRef.current;
    if (!el) return;
    const delta = Math.max(120, Math.floor(el.clientWidth * 0.7));
    el.scrollBy({ left: direction === "left" ? -delta : delta, behavior: "smooth" });
  };

  return (
    <div className="editor-tabbar">
      {/* 标签页展示区域：最大宽度为整行一半，超出时压缩并出现翻页按钮 */}
      <div className="editor-tabs-area">
        {overflow && (
          <button
            type="button"
            className="editor-tabs-arrow"
            aria-label="向左翻动标签页"
            title="向左翻动标签页"
            disabled={!canScrollLeft}
            onClick={() => scrollTabs("left")}
          >
            <TabScrollArrow direction="left" />
          </button>
        )}
        <div className="editor-tabs-scroll" ref={viewportRef} role="tablist" aria-label="打开的文件">
          {tabs.map((tab) => {
            const active = tab.id === activeTabId;
            const label = tab.path ? basename(tab.path) : "新标签页";
            return (
              <div
                key={tab.id}
                className={`editor-tab ${active ? "active" : ""} ${tab.path ? "" : "blank"}`}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className="editor-tab-button"
                  title={tab.path ?? "空白标签页"}
                  onClick={() => onActivateTab(tab.id)}
                >
                  <span className="editor-tab-icon">
                    <FileIcon size={13} />
                  </span>
                  <span className="editor-tab-name">{label}</span>
                </button>
                <button
                  type="button"
                  className="editor-tab-close"
                  aria-label={`关闭标签页 ${label}`}
                  title="关闭标签页"
                  onClick={(event) => {
                    event.stopPropagation();
                    onCloseTab(tab.id);
                  }}
                >
                  <CloseIcon size={11} />
                </button>
              </div>
            );
          })}
        </div>
        {overflow && (
          <button
            type="button"
            className="editor-tabs-arrow"
            aria-label="向右翻动标签页"
            title="向右翻动标签页"
            disabled={!canScrollRight}
            onClick={() => scrollTabs("right")}
          >
            <TabScrollArrow direction="right" />
          </button>
        )}
      </div>

      {/* 紧邻标签页区域右侧的新建标签页按钮 */}
      <button
        type="button"
        className="editor-tab-add"
        aria-label="新建标签页"
        title="新建标签页"
        onClick={onAddTab}
      >
        <PlusIcon size={14} />
      </button>

      {/* 预留空位：后续可在此放置其他工具组件 */}
      <div className="editor-tabbar-slot" aria-hidden="true" />

      {/* 文件视图切换开关固定在整行最右侧 */}
      {showModeSwitch && (
        <div className="mode-switch" role="tablist" aria-label="编辑模式">
          {MODE_OPTIONS.map((option) => (
            <button
              key={option.value}
              type="button"
              role="tab"
              aria-selected={editorMode === option.value}
              title={option.title}
              className={`mode-button ${editorMode === option.value ? "active" : ""}`}
              onClick={() => onModeChange(option.value)}
            >
              {option.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
