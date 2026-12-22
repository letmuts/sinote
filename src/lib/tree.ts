/**
 * 文件树相关工具。
 */
import type { TreeNode } from "../types";

/** 判断文件树中是否存在指定绝对路径的文件节点（用于恢复上次打开的笔记）。 */
export function treeHasFile(nodes: TreeNode[], targetPath: string): boolean {
  return nodes.some((node) =>
    node.isDir ? treeHasFile(node.children, targetPath) : node.path === targetPath,
  );
}
