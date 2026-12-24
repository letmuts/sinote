/**
 * 空白标签页内容区。
 * 显示“切换工作区”“新建文件夹”“新建 Markdown 文件”三个快捷操作。
 */
import { FileIcon, FolderIcon, FolderPlusIcon } from "./Icons";

interface BlankTabViewProps {
  /** 切换工作区。 */
  onSwitchWorkspace: () => void;
  /** 在当前工作区根目录新建文件夹。 */
  onNewFolder: () => void;
  /** 新建 Markdown 文件并复用当前空白标签页。 */
  onNewNote: () => void;
}

export function BlankTabView({
  onSwitchWorkspace,
  onNewFolder,
  onNewNote,
}: BlankTabViewProps) {
  return (
    <div className="blank-tab-view">
      <div className="blank-tab-card">
        <div className="blank-tab-title">空白标签页</div>
        <div className="blank-tab-hint">选择以下操作开始使用 Sinote</div>
        <div className="blank-tab-actions">
          <button type="button" className="btn btn-ghost" onClick={onSwitchWorkspace}>
            <span className="blank-tab-action-icon">
              <FolderIcon size={15} />
            </span>
            切换工作区
          </button>
          <button type="button" className="btn btn-ghost" onClick={onNewFolder}>
            <span className="blank-tab-action-icon">
              <FolderPlusIcon size={15} />
            </span>
            新建文件夹
          </button>
          <button type="button" className="btn btn-primary" onClick={onNewNote}>
            <span className="blank-tab-action-icon">
              <FileIcon size={15} />
            </span>
            新建 md 文件
          </button>
        </div>
      </div>
    </div>
  );
}
