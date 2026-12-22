/**
 * 编辑区顶部栏组件。
 * 左侧显示当前笔记文件名，右侧提供编辑 / 实时 / 分栏 / 预览四种模式切换。
 */
import type { EditorMode } from "../types";
import { FileIcon } from "./Icons";

interface EditorHeaderProps {
  fileName: string;
  /** 相对工作区的展示路径，用作标题悬浮提示。 */
  relPath: string;
  mode: EditorMode;
  onModeChange: (mode: EditorMode) => void;
}

/** 编辑模式的可切换选项与显示文案。 */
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

export function EditorHeader({ fileName, relPath, mode, onModeChange }: EditorHeaderProps) {
  return (
    <div className="editor-header">
      <div className="file-title" title={relPath}>
        <span className="file-title-icon">
          <FileIcon size={14} />
        </span>
        <span className="file-title-name">{fileName}</span>
      </div>
      <div className="mode-switch" role="tablist" aria-label="编辑模式">
        {MODE_OPTIONS.map((option) => (
          <button
            key={option.value}
            type="button"
            role="tab"
            aria-selected={mode === option.value}
            title={option.title}
            className={`mode-button ${mode === option.value ? "active" : ""}`}
            onClick={() => onModeChange(option.value)}
          >
            {option.label}
          </button>
        ))}
      </div>
    </div>
  );
}
