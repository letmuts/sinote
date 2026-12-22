/**
 * 工作区文件系统事件监听 Hook。
 *
 * 监听 Rust 后端发出的 `workspace-fs-event` 事件，根据事件负载中的
 * `treeChanged` 字段按需触发文件树刷新，而不是任何文件变动都重扫整棵树：
 * - 新建 / 删除 / 重命名等结构性变化：防抖 180ms 后刷新文件树；
 * - 当前打开文件或其所在目录发生变化：防抖 250ms 后检查外部修改。
 */
import { useEffect, type RefObject } from "react";
import { listen } from "@tauri-apps/api/event";
import { isSameOrInside } from "../lib/path";
import type { FsEventPayload } from "../types";

interface UseWorkspaceEventsOptions {
  /** 当前打开文件的路径引用。 */
  currentPathRef: RefObject<string | null>;
  /** 文件树结构变化时的刷新回调。 */
  onTreeRefresh: () => void;
  /** 当前打开文件可能被外部修改时的检查回调。 */
  onCheckExternalChange: () => void;
}

export function useWorkspaceEvents({
  currentPathRef,
  onTreeRefresh,
  onCheckExternalChange,
}: UseWorkspaceEventsOptions) {
  // 监听器在应用挂载时立即注册，确保早于后端 `watch_workspace` 启动，
  // 避免启动恢复工作区期间发出的文件事件因监听尚未建立而丢失。
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    let treeRefreshTimer: number | null = null;
    let externalCheckTimer: number | null = null;

    const clearTimers = () => {
      if (treeRefreshTimer !== null) {
        window.clearTimeout(treeRefreshTimer);
        treeRefreshTimer = null;
      }
      if (externalCheckTimer !== null) {
        window.clearTimeout(externalCheckTimer);
        externalCheckTimer = null;
      }
    };

    listen<FsEventPayload>("workspace-fs-event", (event) => {
      if (disposed) return;
      const payload = event.payload;
      const paths = Array.isArray(payload?.paths) ? payload.paths : [];
      if (paths.length === 0) return;

      // 大量连续且影响文件树结构的事件只触发一次文件树扫描；
      // 普通内容修改（treeChanged=false）不再触发整棵树重扫。
      if (payload.treeChanged) {
        if (treeRefreshTimer !== null) window.clearTimeout(treeRefreshTimer);
        treeRefreshTimer = window.setTimeout(() => {
          treeRefreshTimer = null;
          if (!disposed) onTreeRefresh();
        }, 180);
      }

      // 如果事件路径是当前文件或当前文件所在目录，则进一步检查内容是否被外部修改。
      const current = currentPathRef.current;
      if (current && paths.some((changed) => isSameOrInside(changed, current))) {
        if (externalCheckTimer !== null) window.clearTimeout(externalCheckTimer);
        externalCheckTimer = window.setTimeout(() => {
          externalCheckTimer = null;
          if (!disposed) onCheckExternalChange();
        }, 250);
      }
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch((err) => {
        console.error("监听工作区事件失败", err);
      });

    return () => {
      disposed = true;
      if (unlisten) unlisten();
      clearTimers();
    };
  }, [currentPathRef, onTreeRefresh, onCheckExternalChange]);
}
