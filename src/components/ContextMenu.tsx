/**
 * 文件树右键菜单组件。
 *
 * `node` 为 null 表示在工作区根目录空白处右键，否则为具体文件或文件夹节点。
 * 所有操作先关闭菜单再交由 App 处理。
 */
import type { TreeNode } from "../types";

export interface ContextMenuState {
  x: number;
  y: number;
  node: TreeNode | null;
}

interface ContextMenuProps {
  state: ContextMenuState;
  onClose: () => void;
  onNewNote: (parentDir: string) => void;
  onNewFolder: (parentDir: string) => void;
  onRefresh: () => void;
  onOpenFile: (path: string) => void;
  onRename: (node: TreeNode) => void;
  onDelete: (node: TreeNode) => void;
  /** 工作区根目录路径，用于根目录右键新建。 */
  workspace: string;
}

export function ContextMenu({
  state,
  onClose,
  onNewNote,
  onNewFolder,
  onRefresh,
  onOpenFile,
  onRename,
  onDelete,
  workspace,
}: ContextMenuProps) {
  const node = state.node;
  return (
    <>
      {/* 点击菜单外部遮罩或再次右键关闭菜单 */}
      <div
        className="menu-backdrop"
        onClick={onClose}
        onContextMenu={(event) => {
          event.preventDefault();
          onClose();
        }}
      />
      <div
        className="context-menu"
        style={{ left: state.x, top: state.y }}
        role="menu"
      >
        {node === null ? (
          <>
            <button
              type="button"
              className="menu-item"
              onClick={() => {
                onClose();
                onNewNote(workspace);
              }}
            >
              新建笔记
            </button>
            <button
              type="button"
              className="menu-item"
              onClick={() => {
                onClose();
                onNewFolder(workspace);
              }}
            >
              新建文件夹
            </button>
            <div className="menu-separator" />
            <button
              type="button"
              className="menu-item"
              onClick={() => {
                onClose();
                onRefresh();
              }}
            >
              刷新文件树
            </button>
          </>
        ) : (
          <>
            {node.isDir && (
              <>
                <button
                  type="button"
                  className="menu-item"
                  onClick={() => {
                    onClose();
                    onNewNote(node.path);
                  }}
                >
                  在此新建笔记
                </button>
                <button
                  type="button"
                  className="menu-item"
                  onClick={() => {
                    onClose();
                    onNewFolder(node.path);
                  }}
                >
                  在此新建文件夹
                </button>
                <div className="menu-separator" />
              </>
            )}
            {!node.isDir && (
              <button
                type="button"
                className="menu-item"
                onClick={() => {
                  onClose();
                  onOpenFile(node.path);
                }}
              >
                打开
              </button>
            )}
            <button
              type="button"
              className="menu-item"
              onClick={() => {
                onClose();
                onRename(node);
              }}
            >
              重命名
            </button>
            <button
              type="button"
              className="menu-item danger"
              onClick={() => {
                onClose();
                onDelete(node);
              }}
            >
              删除
            </button>
          </>
        )}
      </div>
    </>
  );
}
