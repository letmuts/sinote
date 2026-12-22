/**
 * 工作区搜索 Hook。
 *
 * 负责搜索输入状态、250ms 输入防抖、请求序号防过期、搜索结果面板开关，
 * 以及搜索框键盘操作（Esc 关闭、Enter 打开第一条结果）。
 */
import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { SearchHit } from "../types";

interface UseSearchOptions {
  /** 当前工作区路径；为空时清空搜索结果。 */
  workspace: string | null;
  /**
   * 工作区会话标识：启动恢复或每次成功选择工作区时递增。
   * 即使重新选择同一个工作区路径，也会借此重置搜索状态。
   */
  workspaceSession: number;
  /** 点击或回车选中某条结果后的回调（通常用于打开文件并跳转/选中命中文本）。 */
  onSelectHit: (hit: SearchHit, query: string) => void;
}

/** 搜索面板的全部状态；`session` 标记该状态所属的工作区会话。 */
interface SearchState {
  session: number;
  query: string;
  hits: SearchHit[];
  searching: boolean;
  open: boolean;
}

/** 生成指定工作区会话下的空搜索状态。 */
function emptySearchState(session: number): SearchState {
  return { session, query: "", hits: [], searching: false, open: false };
}

export interface SearchController {
  query: string;
  setQuery: (value: string) => void;
  hits: SearchHit[];
  searching: boolean;
  open: boolean;
  setOpen: (open: boolean) => void;
  inputRef: RefObject<HTMLInputElement | null>;
  /** 选择某条搜索结果：关闭面板并交给外部打开文件。 */
  selectHit: (hit: SearchHit) => void;
  /** 搜索框键盘事件处理。 */
  handleKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void;
}

export function useSearch({
  workspace,
  workspaceSession,
  onSelectHit,
}: UseSearchOptions): SearchController {
  const [state, setState] = useState<SearchState>(() => emptySearchState(workspaceSession));
  const inputRef = useRef<HTMLInputElement | null>(null);
  /** 搜索请求序号，用于丢弃过期请求的结果。 */
  const searchReqRef = useRef(0);

  // 会话变化后，在渲染阶段立即按空状态展示，避免旧工作区的搜索词/结果闪现，
  // 也避免旧查询在切换后的首次提交里触发一次无用请求。
  const current =
    state.session === workspaceSession ? state : emptySearchState(workspaceSession);
  const { query, hits, searching, open } = current;

  /** 以当前会话为基础更新搜索状态；跨会话时先丢弃旧会话状态。 */
  const updateState = useCallback(
    (updater: (prev: SearchState) => SearchState) => {
      setState((prev) => {
        const base =
          prev.session === workspaceSession ? prev : emptySearchState(workspaceSession);
        return updater(base);
      });
    },
    [workspaceSession],
  );

  /** 更新搜索输入；输入变更由下方防抖 effect 负责查询。 */
  const setQuery = useCallback(
    (value: string) => {
      updateState((prev) => (prev.query === value ? prev : { ...prev, query: value }));
    },
    [updateState],
  );

  /** 开关搜索结果面板。 */
  const setOpen = useCallback(
    (value: boolean) => {
      updateState((prev) => (prev.open === value ? prev : { ...prev, open: value }));
    },
    [updateState],
  );

  // 搜索防抖：输入停止 250ms 后调用后端，并用请求序号丢弃过期结果。
  // 会话切换后派生 query 为空，因此这里只会把内部状态同步为新会话的空状态，不会发起旧查询。
  useEffect(() => {
    const trimmed = query.trim();
    if (!workspace || !trimmed) {
      searchReqRef.current += 1;
      // 通知后端取消可能仍在执行的旧搜索请求。
      void invoke("cancel_search").catch(() => undefined);
      setState((prev) => {
        const base =
          prev.session === workspaceSession ? prev : emptySearchState(workspaceSession);
        if (base.hits.length === 0 && !base.searching) return base;
        return { ...base, hits: [], searching: false };
      });
      return undefined;
    }
    const reqId = ++searchReqRef.current;
    setState((prev) => {
      const base =
        prev.session === workspaceSession ? prev : emptySearchState(workspaceSession);
      return base.searching ? base : { ...base, searching: true };
    });
    const timer = window.setTimeout(async () => {
      try {
        const results = await invoke<SearchHit[]>("search_workspace", {
          workspace,
          query: trimmed,
          requestId: reqId,
        });
        if (reqId !== searchReqRef.current) return;
        setState((prev) =>
          prev.session === workspaceSession ? { ...prev, hits: results } : prev,
        );
      } catch (err) {
        if (reqId !== searchReqRef.current) return;
        console.error("搜索失败", err);
        setState((prev) =>
          prev.session === workspaceSession ? { ...prev, hits: [] } : prev,
        );
      } finally {
        if (reqId === searchReqRef.current) {
          setState((prev) =>
            prev.session === workspaceSession && prev.searching
              ? { ...prev, searching: false }
              : prev,
          );
        }
      }
    }, 250);
    return () => window.clearTimeout(timer);
  }, [query, workspace, workspaceSession]);

  /** 选择搜索结果：关闭下拉面板、收起输入框焦点并打开对应文件。 */
  const selectHit = useCallback(
    (hit: SearchHit) => {
      setOpen(false);
      inputRef.current?.blur();
      onSelectHit(hit, query.trim());
    },
    [onSelectHit, query, setOpen],
  );

  /** 搜索框键盘操作：Esc 关闭，Enter 打开第一条结果。 */
  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLInputElement>) => {
      if (event.key === "Escape") {
        setOpen(false);
        event.currentTarget.blur();
      } else if (event.key === "Enter" && hits.length > 0) {
        event.preventDefault();
        selectHit(hits[0]);
      }
    },
    [hits, selectHit, setOpen],
  );

  return {
    query,
    setQuery,
    hits,
    searching,
    open,
    setOpen,
    inputRef,
    selectHit,
    handleKeyDown,
  };
}
