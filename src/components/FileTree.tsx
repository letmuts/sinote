/**
 * 左栏文件树组件。
 * 递归渲染文件夹与 Markdown 文件，负责展示展开/选中状态，
 * 具体的新建、重命名、删除等操作通过回调交由 App 处理。
 */
import type { MouseEvent } from "react";
import type { TreeNode } from "../types";
import { ChevronIcon, FileIcon, FolderIcon } from "./Icons";

interface FileTreeProps {
  /** 工作区顶层节点列表。 */
  nodes: TreeNode[];
  /** 当前处于展开状态的文件夹路径集合。 */
  expanded: Set<string>;
  /** 当前打开的笔记路径。 */
  selectedPath: string | null;
  /** 切换文件夹展开/折叠。 */
  onToggle: (path: string) => void;
  /** 打开某个 Markdown 文件。 */
  onOpen: (node: TreeNode) => void;
  /** 右键菜单回调；node 为 null 表示在工作区空白处右键。 */
  onContextMenu: (event: MouseEvent, node: TreeNode | null) => void;
}

export function FileTree({
  nodes,
  expanded,
  selectedPath,
  onToggle,
  onOpen,
  onContextMenu,
}: FileTreeProps) {
  // 递归渲染节点，根据层级 depth 计算左侧缩进。
  const renderNodes = (items: TreeNode[], depth: number) =>
    items.map((node) => {
      const isOpen = expanded.has(node.path);
      const isSelected = !node.isDir && selectedPath === node.path;
      // 文件夹点击切换展开，文件点击打开；右键事件阻止冒泡后交给父组件。
      return (
        <div key={node.path} className="tree-node">
          <button
            type="button"
            className={`tree-row ${isSelected ? "selected" : ""}`}
            style={{ paddingLeft: 10 + depth * 14 }}
            title={node.relPath}
            onClick={() => {
              if (node.isDir) onToggle(node.path);
              else onOpen(node);
            }}
            onContextMenu={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onContextMenu(event, node);
            }}
          >
            {node.isDir ? (
              <>
                <ChevronIcon open={isOpen} />
                <span className="tree-icon folder-icon">
                  <FolderIcon open={isOpen} />
                </span>
              </>
            ) : (
              <>
                <span className="tree-chevron-placeholder" />
                <span className="tree-icon file-icon">
                  <FileIcon />
                </span>
              </>
            )}
            <span className="tree-name">{node.name}</span>
          </button>
          {node.isDir && isOpen && node.children.length > 0 && (
            <div className="tree-children">{renderNodes(node.children, depth + 1)}</div>
          )}
          {node.isDir && isOpen && node.children.length === 0 && (
            <div className="tree-empty-folder" style={{ paddingLeft: 34 + depth * 14 }}>
              空文件夹
            </div>
          )}
        </div>
      );
    });

  // 空工作区状态：仍支持右键打开根目录菜单。
  if (nodes.length === 0) {
    return (
      <div
        className="tree-list tree-list-empty"
        onContextMenu={(event) => {
          event.preventDefault();
          onContextMenu(event, null);
        }}
      >
        <div className="tree-empty-title">工作区为空</div>
        <div className="tree-empty-hint">点击上方按钮新建第一篇笔记</div>
      </div>
    );
  }

  // 文件树空白处右键视为对工作区根目录操作。
  return (
    <div
      className="tree-list"
      onContextMenu={(event) => {
        event.preventDefault();
        onContextMenu(event, null);
      }}
    >
      {renderNodes(nodes, 0)}
    </div>
  );
}
