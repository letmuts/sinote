/**
 * 底部状态栏组件。
 * 左侧显示当前文档保存状态与相对路径（未打开文档时显示工作区路径），
 * 右侧显示当前文档字数。
 */
import type { SaveStatus } from "../types";

interface StatusBarProps {
  /** 当前打开的文档路径；为 null 表示未打开文档。 */
  currentPath: string | null;
  /** 当前文档相对工作区的展示路径。 */
  currentRelPath: string;
  /** 当前工作区绝对路径。 */
  workspace: string | null;
  saveStatus: SaveStatus;
  wordCount: number;
}

/** 将保存状态枚举转换为状态栏文案。 */
function saveStatusLabel(status: SaveStatus): string {
  switch (status) {
    case "saved":
      return "已保存";
    case "dirty":
      return "未保存";
    case "saving":
      return "保存中…";
    case "error":
      return "保存失败";
  }
}

export function StatusBar({
  currentPath,
  currentRelPath,
  workspace,
  saveStatus,
  wordCount,
}: StatusBarProps) {
  return (
    <footer className="statusbar">
      <div className="status-left">
        {currentPath ? (
          <>
            <span className={`save-dot save-${saveStatus}`} />
            <span>{saveStatusLabel(saveStatus)}</span>
            {currentRelPath && <span className="status-path">· {currentRelPath}</span>}
          </>
        ) : (
          <span className="status-path">{workspace}</span>
        )}
      </div>
      <div className="status-right">字数：{wordCount}</div>
    </footer>
  );
}
