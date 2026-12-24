/**
 * 编辑区多标签栏组件。
 * 左侧展示所有打开的文件标签页与新建标签页按钮；
 * 右侧放置当前文件的视图模式切换开关，并为后续扩展组件预留空位。
 */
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
  return (
    <div className="editor-tabbar">
      <div className="editor-tabs-scroll" role="tablist" aria-label="打开的文件">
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
        {/* 紧邻最后一个标签页右侧的新建标签页按钮 */}
        <button
          type="button"
          className="editor-tab-add"
          aria-label="新建标签页"
          title="新建标签页"
          onClick={onAddTab}
        >
          <PlusIcon size={14} />
        </button>
      </div>

      {/* 预留空位：后续可在此放置其他工具组件 */}
      <div className="editor-tabbar-slot" aria-hidden="true" />

      {/* 文件视图切换开关固定在标签栏最右侧 */}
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
