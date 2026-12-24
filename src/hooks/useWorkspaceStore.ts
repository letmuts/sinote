/**
 * 工作区与文档状态中心 Hook。
 *
 * 从 App.tsx 拆分出的核心业务逻辑，统一管理：
 * - 工作区会话：选择/恢复工作区、工作区配置读写、文件树与展开目录；
 * - 当前文档：打开、保存、自动保存、阅读进度、外部修改检测与重载；
 * - 文件操作：新建笔记/文件夹、重命名、删除及其对进度与展开状态的影响；
 * - 派生数据：大纲、预览 HTML、字数统计。
 *
 * 约定：所有磁盘读写都通过 Tauri `invoke` 调用 Rust 后端完成，
 * 所有跨渲染周期共享的最新值同时保存在 state 与 ref 中，供异步回调同步读取。
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import type { EditorHandle } from "../components/Editor";
import type { DialogState } from "../components/Dialog";
import { formatError } from "../lib/errors";
import { extractOutline, renderMarkdown } from "../lib/markdown";
import { toggleTaskInContent } from "../lib/markdown/tasks";
import {
  dirname,
  isSameOrInside,
  joinPath,
  normalizeSlashes,
  pathSeparator,
  trimTrailingSlashes,
} from "../lib/path";
import { treeHasFile } from "../lib/tree";
import { countWords } from "../lib/wordCount";
import type {
  AppConfig,
  EditorMode,
  EditorTab,
  OutlineItem,
  SaveStatus,
  TreeNode,
  WorkspaceConfig,
} from "../types";

type ShowToast = (message: string, kind?: "error" | "info") => void;

/** 深度优先收集工作区文件树中的全部文件节点。 */
function collectTreeFiles(nodes: TreeNode[], out: TreeNode[] = []): TreeNode[] {
  for (const node of nodes) {
    if (node.isDir) collectTreeFiles(node.children, out);
    else out.push(node);
  }
  return out;
}

/** 在 Markdown 文本中查找匹配标题文本的行号（1 起始），未找到返回 null。 */
function findHeadingLine(text: string, heading: string): number | null {
  const needle = heading.trim().toLowerCase();
  if (!needle) return null;
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const match = /^\s{0,3}#{1,6}\s+(.*?)\s*$/.exec(lines[i]);
    if (!match) continue;
    const title = match[1]
      .replace(/\s*\{[^{}]*\}\s*$/, "")
      .replace(/[*_`~=]/g, "")
      .trim()
      .toLowerCase();
    if (title === needle || title.includes(needle)) return i + 1;
  }
  return null;
}

interface UseWorkspaceStoreOptions {
  /** 主程序配置（加载完成前为 null）。 */
  config: AppConfig | null;
  configLoaded: boolean;
  configRef: RefObject<AppConfig | null>;
  updateConfig: (patch: Partial<AppConfig>) => void;
  showToast: ShowToast;
}

export function useWorkspaceStore({
  config,
  configLoaded,
  configRef,
  updateConfig,
  showToast,
}: UseWorkspaceStoreOptions) {
  // ---------- 工作区状态 ----------
  const [workspace, setWorkspace] = useState<string | null>(null);
  /** 工作区会话标识：启动恢复或每次成功选择工作区时递增，用于重置搜索等派生状态。 */
  const [workspaceSession, setWorkspaceSession] = useState(0);
  const [workspaceNotice, setWorkspaceNotice] = useState<string | null>(null);
  const [selectingWorkspace, setSelectingWorkspace] = useState(false);
  /**
   * 是否仍在执行启动阶段的工作区恢复。
   * 初始为 true；配置尚未加载或正在重试时保持 true，避免提前渲染欢迎页造成闪现与操作竞态。
   */
  const [restoringWorkspace, setRestoringWorkspace] = useState(true);
  const [tree, setTree] = useState<TreeNode[]>([]);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  /** 当前工作区配置；未选择工作区或加载中为 null，默认值由后端提供。 */
  const [workspaceConfig, setWorkspaceConfig] = useState<WorkspaceConfig | null>(null);
  const [workspaceConfigLoaded, setWorkspaceConfigLoaded] = useState(false);

  // ---------- 当前文档与保存状态 ----------
  const [currentPath, setCurrentPath] = useState<string | null>(null);
  const [content, setContent] = useState("");
  /** 最近一次成功加载或保存到磁盘的内容，用于判断是否存在未保存修改。 */
  const [savedContent, setSavedContent] = useState("");
  const [saveStatus, setSaveStatus] = useState<SaveStatus>("saved");
  const [loadingFile, setLoadingFile] = useState(false);

  // ---------- 多标签页状态 ----------
  const [tabs, setTabs] = useState<EditorTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);

  // ---------- 大纲高亮与通用对话框 ----------
  const [activeHeadingId, setActiveHeadingId] = useState<string | null>(null);
  const [dialog, setDialog] = useState<DialogState | null>(null);

  // ---------- 跨渲染周期共享的引用 ----------
  // 这些 ref 保存对应 state 的最新值，供异步回调与事件监听同步读取，避免闭包陈旧。
  const workspaceRef = useRef<string | null>(null);
  const workspaceConfigRef = useRef<WorkspaceConfig | null>(null);
  const currentPathRef = useRef<string | null>(null);
  const contentRef = useRef("");
  const savedContentRef = useRef("");
  const expandedRef = useRef<Set<string>>(new Set());
  const dialogRef = useRef<DialogState | null>(null);
  const tabsRef = useRef<EditorTab[]>([]);
  const activeTabIdRef = useRef<string | null>(null);
  const tabSeqRef = useRef(0);

  // 编辑器、预览区与大纲的 DOM/命令式引用。
  const editorRef = useRef<EditorHandle | null>(null);
  const previewRef = useRef<HTMLDivElement | null>(null);
  const outlineRef = useRef<OutlineItem[]>([]);
  const treeRef = useRef<TreeNode[]>([]);

  /** 当前文档光标/浏览位置（1 起始行号）。 */
  const currentLineRef = useRef(1);
  /** 打开或跳转文件期间暂时屏蔽浏览进度写入，避免默认第 1 行覆盖已保存的进度。 */
  const suppressProgressRef = useRef(false);
  /** 打开文件后延迟恢复阅读位置的定时器。 */
  const pendingJumpTimerRef = useRef<number | null>(null);
  /** 正在等待用户确认外部修改重载的文件路径，避免重复弹窗。 */
  const externalPromptPathRef = useRef<string | null>(null);
  /** 打开文件请求序号，避免快速切换文件时旧结果覆盖新文件。 */
  const openSeqRef = useRef(0);
  /** 当前文件绑定视图模式的即时引用，供异步回调读取。 */
  const editorModeRef = useRef<EditorMode>("live");
  /** 上一次生效的“文件路径 + 视图模式”，用于仅在模式切换时恢复阅读位置。 */
  const lastEditorViewRef = useRef<{ path: string | null; mode: EditorMode } | null>(null);

  // 注意：上述 ref 作为异步回调与事件监听的即时数据源，均在与对应 state
  // 同步更新的业务逻辑中显式写入（state updater 内不写 ref，渲染阶段也不覆盖 ref），
  // 避免 StrictMode 重复调用 updater 或并发渲染时产生副作用与陈旧值。

  /** 更新通用对话框状态并同步 `dialogRef`，保证事件回调能立即读到最新值。 */
  const setDialogState = useCallback((next: DialogState | null) => {
    dialogRef.current = next;
    setDialog(next);
  }, []);

  /** 清空当前文档相关状态（保留工作区与标签页列表），用于切换到空白标签页或关闭全部标签页。 */
  const resetDocumentState = useCallback(() => {
    openSeqRef.current += 1;
    if (pendingJumpTimerRef.current !== null) {
      window.clearTimeout(pendingJumpTimerRef.current);
      pendingJumpTimerRef.current = null;
    }
    suppressProgressRef.current = false;
    currentLineRef.current = 1;
    currentPathRef.current = null;
    contentRef.current = "";
    savedContentRef.current = "";
    setCurrentPath(null);
    setContent("");
    setSavedContent("");
    setSaveStatus("saved");
    setActiveHeadingId(null);
    setLoadingFile(false);
  }, []);

  // 当前文件的视图模式：按文件路径从工作区配置读取，未配置时回退到主程序默认模式。
  // 空白标签页或无打开文件时仅使用默认模式，但不会写回工作区配置。
  const editorMode: EditorMode = currentPath
    ? (workspaceConfig?.fileViewModes?.[currentPath] ?? config?.editorMode ?? "live")
    : (config?.editorMode ?? "live");
  editorModeRef.current = editorMode;

  /** 切换当前文件绑定的视图模式并写入工作区配置（不同文件相互独立）。 */
  const handleEditorModeChange = useCallback((mode: EditorMode) => {
    const path = currentPathRef.current;
    const prevConfig = workspaceConfigRef.current;
    if (!path || !prevConfig) return;
    if (prevConfig.fileViewModes?.[path] === mode) return;
    const nextConfig: WorkspaceConfig = {
      ...prevConfig,
      fileViewModes: { ...(prevConfig.fileViewModes ?? {}), [path]: mode },
    };
    workspaceConfigRef.current = nextConfig;
    setWorkspaceConfig(nextConfig);
  }, []);

  // ---------- 派生数据：大纲、预览 HTML、字数统计 ----------
  // 三者均在内容变化时重新计算，并通过 ref 提供给滚动/光标联动逻辑使用。
  const outline = useMemo(() => extractOutline(content), [content]);
  outlineRef.current = outline;
  const previewHtml = useMemo(
    () =>
      renderMarkdown(content, {
        workspace,
        documentPath: currentPath,
        renderId: "preview",
        theme: config?.theme,
      }),
    [content, workspace, currentPath, config?.theme],
  );
  const wordCount = useMemo(() => countWords(content), [content]);

  useEffect(() => {
    treeRef.current = tree;
  }, [tree]);

  // ---------- 配置与进度写回 ----------

  /** 局部更新当前工作区配置，同步 ref 与 state。 */
  const updateWorkspaceConfig = useCallback((patch: Partial<WorkspaceConfig>) => {
    const prev = workspaceConfigRef.current;
    if (!prev) return;
    const next = { ...prev, ...patch };
    workspaceConfigRef.current = next;
    setWorkspaceConfig(next);
  }, []);

  /**
   * 记录某个文件的浏览进度（1 起始行号），写入工作区配置并触发防抖持久化。
   * 值未变化时不更新状态，避免无意义的重新渲染。
   */
  const saveProgress = useCallback((filePath: string, line: number) => {
    const value = Math.max(1, Math.floor(line));
    const prev = workspaceConfigRef.current;
    if (!prev || prev.readingProgress[filePath] === value) return;
    const next: WorkspaceConfig = {
      ...prev,
      readingProgress: { ...prev.readingProgress, [filePath]: value },
    };
    workspaceConfigRef.current = next;
    setWorkspaceConfig(next);
  }, []);

  // 工作区配置变化后防抖 300ms 写入工作区根目录 .sinote.toml。
  useEffect(() => {
    if (!workspace || !workspaceConfig || !workspaceConfigLoaded) return;
    const timer = window.setTimeout(() => {
      invoke("save_workspace_config", { workspace, config: workspaceConfig }).catch((err) => {
        const message = formatError(err);
        console.error("保存工作区配置失败", err);
        showToast(`保存工作区配置失败：${message}`);
      });
    }, 300);
    return () => window.clearTimeout(timer);
  }, [workspace, workspaceConfig, workspaceConfigLoaded, showToast]);

  // 组件卸载时清理延迟恢复阅读位置的定时器。
  useEffect(
    () => () => {
      if (pendingJumpTimerRef.current !== null) {
        window.clearTimeout(pendingJumpTimerRef.current);
        pendingJumpTimerRef.current = null;
      }
    },
    [],
  );

  // ---------- 文件树与目录展开 ----------

  /** 更新已展开文件夹集合并同步写入工作区配置。 */
  const setExpandedAndPersist = useCallback(
    (next: Set<string>) => {
      expandedRef.current = next;
      setExpanded(next);
      updateWorkspaceConfig({ expandedDirs: Array.from(next) });
    },
    [updateWorkspaceConfig],
  );

  /**
   * 展开某个文件所在路径上的所有父文件夹。
   * 例如打开 `a/b/c.md` 时会自动展开 `a` 和 `a/b`。
   */
  const expandAncestors = useCallback(
    (filePath: string, ws: string) => {
      // 统一按正斜杠比较，实际拼接时沿用工作区原有分隔符风格。
      const normWs = trimTrailingSlashes(normalizeSlashes(ws));
      const normFile = normalizeSlashes(filePath);
      if (!normFile.startsWith(`${normWs}/`)) return;
      const parts = normFile.slice(normWs.length + 1).split("/");
      parts.pop();
      if (parts.length === 0) return;
      const sep = pathSeparator(ws);
      const next = new Set(expandedRef.current);
      let acc = trimTrailingSlashes(ws);
      let changed = false;
      for (const part of parts) {
        acc = `${acc}${sep}${part}`;
        if (!next.has(acc)) {
          next.add(acc);
          changed = true;
        }
      }
      if (changed) setExpandedAndPersist(next);
    },
    [setExpandedAndPersist],
  );

  /** 切换单个文件夹的展开/折叠状态。 */
  const toggleExpanded = useCallback(
    (path: string) => {
      const next = new Set(expandedRef.current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      setExpandedAndPersist(next);
    },
    [setExpandedAndPersist],
  );

  /** 重新扫描工作区并刷新左侧文件树。 */
  const refreshTree = useCallback(async () => {
    const ws = workspaceRef.current;
    if (!ws) return;
    try {
      const scanned = await invoke<TreeNode[]>("scan_workspace", { workspace: ws });
      // 扫描期间工作区可能已切换，丢弃过期结果。
      if (workspaceRef.current !== ws) return;
      setTree(scanned);
    } catch (err) {
      showToast(`刷新文件树失败：${formatError(err)}`);
    }
  }, [showToast]);

  /** 通知 Rust 后端启动（或替换）对工作区的递归目录监听。 */
  const startWatching = useCallback((ws: string) => {
    invoke("watch_workspace", { workspace: ws }).catch((err) => {
      console.error("启动目录监听失败", err);
    });
  }, []);

  // ---------- 文档保存与打开 ----------

  /**
   * 保存当前文档到磁盘。
   * 写盘完成后会再次检查当前路径与内容，避免异步期间切换文件导致状态错乱。
   */
  const saveCurrent = useCallback(async (): Promise<boolean> => {
    const path = currentPathRef.current;
    const ws = workspaceRef.current;
    if (!path || !ws) return true;
    const text = contentRef.current;
    if (text === savedContentRef.current) {
      setSaveStatus("saved");
      return true;
    }
    setSaveStatus("saving");
    try {
      await invoke("write_file", { workspace: ws, path, content: text });
      if (currentPathRef.current === path) {
        savedContentRef.current = text;
        setSavedContent(text);
        setSaveStatus(contentRef.current === text ? "saved" : "dirty");
      }
      return true;
    } catch (err) {
      if (currentPathRef.current === path) setSaveStatus("error");
      showToast(`保存失败：${formatError(err)}`);
      return false;
    }
  }, [showToast]);

  // 自动保存：内容变化后标记为未保存，开启自动保存时防抖 500ms 写盘。
  const autoSaveEnabled = config?.autoSave ?? false;
  useEffect(() => {
    if (!currentPath) return;
    if (content === savedContent) {
      setSaveStatus((prev) => (prev === "error" ? prev : "saved"));
      return;
    }
    setSaveStatus("dirty");
    if (!autoSaveEnabled) return;
    const timer = window.setTimeout(() => {
      void saveCurrent();
    }, 500);
    return () => window.clearTimeout(timer);
  }, [autoSaveEnabled, content, savedContent, currentPath, saveCurrent]);

  /**
   * 在预览模式下按源文档行号近似定位：
   * 优先滚动到该行之前最近的一个标题，没有标题时按行号比例估算滚动位置。
   */
  const scrollPreviewToLine = useCallback((line: number) => {
    const container = previewRef.current;
    if (!container) return;
    const sourceLine = Math.max(0, line - 1);
    const items = outlineRef.current;
    let target: OutlineItem | null = null;
    for (const item of items) {
      if (item.line <= sourceLine) target = item;
      else break;
    }
    if (target) {
      const el = container.querySelector<HTMLElement>(`#${target.id}`);
      if (el) {
        el.scrollIntoView({ block: "start" });
        setActiveHeadingId(target.id);
        return;
      }
    }
    const totalLines = Math.max(1, contentRef.current.split("\n").length);
    const ratio = Math.min(1, sourceLine / Math.max(1, totalLines - 1));
    container.scrollTop = ratio * Math.max(0, container.scrollHeight - container.clientHeight);
  }, []);

  /**
   * 打开指定笔记文件；如果当前文档有未保存修改会先尝试保存。
   * 跳转优先级：显式传入的 `line`（如搜索结果）> 该文件已保存的浏览进度 > 第 1 行。
   */
  const openFile = useCallback(
    async (
      path: string,
      line: number | null = null,
      matchText: string | null = null,
      options?: { reuseBlankTab?: boolean },
    ) => {
      const ws = workspaceRef.current;
      if (!ws) return;
      // 切换文件前记录旧文档的浏览进度，确保不丢失。
      const previousPath = currentPathRef.current;
      if (previousPath) {
        saveProgress(previousPath, currentLineRef.current);
      }
      // 切换文件前确保旧文档的修改不会丢失。
      if (previousPath && contentRef.current !== savedContentRef.current) {
        const ok = await saveCurrent();
        if (!ok) return;
      }
      const seq = ++openSeqRef.current;
      setLoadingFile(true);
      try {
        const text = await invoke<string>("read_file", { workspace: ws, path });
        // 忽略过期请求，防止快速切换时后返回的旧文件覆盖当前文档。
        if (seq !== openSeqRef.current) return;
        const savedLine = workspaceConfigRef.current?.readingProgress[path];
        const targetLine =
          line && line > 0 ? line : savedLine && savedLine > 0 ? savedLine : 1;

        if (pendingJumpTimerRef.current !== null) {
          window.clearTimeout(pendingJumpTimerRef.current);
          pendingJumpTimerRef.current = null;
        }
        // 标签页逻辑：同一路径只保留一个标签页；已存在则切换，不存在则新建。
        const existingTab = tabsRef.current.find((tab) => tab.path === path);
        let targetTabId = existingTab?.id;
        if (!targetTabId) {
          const activeTab = tabsRef.current.find((tab) => tab.id === activeTabIdRef.current);
          if (options?.reuseBlankTab && activeTab && activeTab.path === null) {
            // 从空白标签页直接新建/打开文件时，复用当前空白标签页。
            targetTabId = activeTab.id;
            const nextTabs = tabsRef.current.map((tab) =>
              tab.id === activeTab.id ? { ...tab, path } : tab,
            );
            tabsRef.current = nextTabs;
            setTabs(nextTabs);
          } else {
            targetTabId = `tab-${++tabSeqRef.current}`;
            const nextTabs = [...tabsRef.current, { id: targetTabId, path }];
            tabsRef.current = nextTabs;
            setTabs(nextTabs);
          }
        }
        activeTabIdRef.current = targetTabId;
        setActiveTabId(targetTabId);

        // 内容同步到编辑器时会先触发光标回到第 1 行，这里暂时屏蔽进度写入。
        suppressProgressRef.current = true;
        currentLineRef.current = targetLine;
        currentPathRef.current = path;
        contentRef.current = text;
        savedContentRef.current = text;
        setCurrentPath(path);
        setContent(text);
        setSavedContent(text);
        setSaveStatus("saved");
        setActiveHeadingId(null);
        updateWorkspaceConfig({ lastFile: path });
        expandAncestors(path, ws);

        // 等待编辑器完成内容同步/挂载后再恢复上次浏览位置。
        pendingJumpTimerRef.current = window.setTimeout(() => {
          pendingJumpTimerRef.current = null;
          if (seq !== openSeqRef.current) return;
          if (editorModeRef.current === "preview") {
            if (targetLine > 1) scrollPreviewToLine(targetLine);
          } else if (line && line > 0 && matchText) {
            const selected = editorRef.current?.selectTextInLine(targetLine, matchText);
            if (!selected) editorRef.current?.jumpToLine(targetLine);
          } else {
            editorRef.current?.jumpToLine(targetLine);
          }
          // 记录实际落点（目标行可能超过文件总行数而被编辑器截断）。
          saveProgress(path, currentLineRef.current);
          suppressProgressRef.current = false;
        }, 80);
      } catch (err) {
        if (seq !== openSeqRef.current) return;
        suppressProgressRef.current = false;
        showToast(`无法打开文件：${formatError(err)}`);
      } finally {
        if (seq === openSeqRef.current) setLoadingFile(false);
      }
    },
    [
      expandAncestors,
      saveCurrent,
      saveProgress,
      scrollPreviewToLine,
      showToast,
      updateWorkspaceConfig,
    ],
  );

  /** 切换标签页：文件标签页读取并激活对应文件；空白标签页清空当前文档视图。 */
  const activateTab = useCallback(
    async (tabId: string) => {
      if (tabId === activeTabIdRef.current) return;
      const tab = tabsRef.current.find((item) => item.id === tabId);
      if (!tab) return;
      if (tab.path) {
        await openFile(tab.path);
        return;
      }
      // 切到空白标签页前先保存旧文档的浏览进度与未保存内容。
      const previousPath = currentPathRef.current;
      if (previousPath) {
        saveProgress(previousPath, currentLineRef.current);
        if (contentRef.current !== savedContentRef.current) {
          const ok = await saveCurrent();
          if (!ok) return;
        }
      }
      resetDocumentState();
      activeTabIdRef.current = tabId;
      setActiveTabId(tabId);
      updateWorkspaceConfig({ lastFile: null });
    },
    [
      openFile,
      resetDocumentState,
      saveCurrent,
      saveProgress,
      updateWorkspaceConfig,
    ],
  );

  /** 在当前标签页列表末尾新建空白标签页并切换过去。 */
  const addBlankTab = useCallback(async () => {
    const previousPath = currentPathRef.current;
    if (previousPath) {
      saveProgress(previousPath, currentLineRef.current);
      if (contentRef.current !== savedContentRef.current) {
        const ok = await saveCurrent();
        if (!ok) return;
      }
    }
    const id = `tab-${++tabSeqRef.current}`;
    const nextTabs: EditorTab[] = [...tabsRef.current, { id, path: null }];
    tabsRef.current = nextTabs;
    setTabs(nextTabs);
    resetDocumentState();
    activeTabIdRef.current = id;
    setActiveTabId(id);
    updateWorkspaceConfig({ lastFile: null });
  }, [resetDocumentState, saveCurrent, saveProgress, updateWorkspaceConfig]);

  /**
   * 关闭指定标签页：
   * - 关闭当前文件标签页前保存阅读进度与未保存内容；
   * - 关闭当前标签页后自动切换到相邻标签页（优先右侧，否则左侧）；
   * - 关闭最后一个标签页后清空文档视图。
   */
  const closeTab = useCallback(
    async (tabId: string) => {
      const index = tabsRef.current.findIndex((tab) => tab.id === tabId);
      if (index < 0) return;
      const closing = tabsRef.current[index];
      const isActive = activeTabIdRef.current === tabId;
      if (isActive && closing.path) {
        saveProgress(closing.path, currentLineRef.current);
        if (contentRef.current !== savedContentRef.current) {
          const ok = await saveCurrent();
          if (!ok) return;
        }
      }
      if (!isActive) {
        const remaining = tabsRef.current.filter((tab) => tab.id !== tabId);
        tabsRef.current = remaining;
        setTabs(remaining);
        return;
      }

      const remaining = tabsRef.current.filter((tab) => tab.id !== tabId);
      const nextTab =
        remaining.length > 0 ? remaining[Math.min(index, remaining.length - 1)] : null;
      tabsRef.current = remaining;
      setTabs(remaining);
      if (!nextTab) {
        resetDocumentState();
        activeTabIdRef.current = null;
        setActiveTabId(null);
        updateWorkspaceConfig({ lastFile: null });
        return;
      }
      if (nextTab.path) {
        await openFile(nextTab.path);
      } else {
        resetDocumentState();
        activeTabIdRef.current = nextTab.id;
        setActiveTabId(nextTab.id);
        updateWorkspaceConfig({ lastFile: null });
      }
    },
    [
      openFile,
      resetDocumentState,
      saveCurrent,
      saveProgress,
      updateWorkspaceConfig,
    ],
  );

  /**
   * 将磁盘上的最新内容应用到当前编辑器：
   * 保留当前浏览行、不触发自动保存，并更新保存状态为已保存。
   */
  const applyExternalContent = useCallback(
    (path: string, text: string) => {
      if (pendingJumpTimerRef.current !== null) {
        window.clearTimeout(pendingJumpTimerRef.current);
        pendingJumpTimerRef.current = null;
      }
      suppressProgressRef.current = true;
      contentRef.current = text;
      savedContentRef.current = text;
      setContent(text);
      setSavedContent(text);
      setSaveStatus("saved");
      const line = currentLineRef.current;
      pendingJumpTimerRef.current = window.setTimeout(() => {
        pendingJumpTimerRef.current = null;
        if (currentPathRef.current !== path) {
          suppressProgressRef.current = false;
          return;
        }
        if (editorModeRef.current !== "preview") {
          editorRef.current?.jumpToLine(line);
        }
        saveProgress(path, currentLineRef.current);
        suppressProgressRef.current = false;
      }, 60);
    },
    [saveProgress],
  );

  /**
   * 检查当前打开的文件是否被外部程序修改：
   * - 与编辑器内容一致：说明是自身保存产生的文件事件，忽略；
   * - 内容不同且本地无未保存修改：自动重新加载并提示；
   * - 内容不同且本地有未保存修改：弹出确认框让用户决定是否重新加载。
   */
  const checkExternalChange = useCallback(async () => {
    const ws = workspaceRef.current;
    const path = currentPathRef.current;
    if (!ws || !path) return;
    let diskText: string;
    try {
      diskText = await invoke<string>("read_file", { workspace: ws, path });
    } catch {
      // 文件可能已被外部删除或重命名，文件树刷新会处理。
      return;
    }
    if (currentPathRef.current !== path || workspaceRef.current !== ws) return;
    if (diskText === contentRef.current || diskText === savedContentRef.current) return;

    const dirty = contentRef.current !== savedContentRef.current;
    if (!dirty) {
      applyExternalContent(path, diskText);
      showToast("检测到外部修改，已重新加载当前文件", "info");
      return;
    }
    if (dialogRef.current || externalPromptPathRef.current === path) return;
    externalPromptPathRef.current = path;
    setDialogState({
      kind: "confirm",
      title: "文件已被外部修改",
      message:
        "检测到当前文件在软件外部被修改。是否重新加载磁盘上的最新内容？当前未保存的修改将丢失。",
      confirmText: "重新加载",
      onConfirm: async () => {
        const activeWs = workspaceRef.current;
        const current = currentPathRef.current;
        if (!activeWs || !current) throw new Error("当前没有打开的文件");
        const latest = await invoke<string>("read_file", {
          workspace: activeWs,
          path: current,
        });
        if (currentPathRef.current === current) {
          applyExternalContent(current, latest);
        }
      },
    });
  }, [applyExternalContent, setDialogState, showToast]);

  // ---------- 工作区切换与恢复 ----------

  /**
   * 启动时恢复上次工作区：扫描文件树、读取工作区配置、启动目录监听，
   * 并恢复上次打开的笔记（若文件仍存在）。工作区失效时回到欢迎页并提示。
   */
  useEffect(() => {
    if (!configLoaded) {
      // 配置尚未加载（或加载失败后正在重试）：保持恢复中状态。
      setRestoringWorkspace(true);
      return;
    }
    const loaded = configRef.current;
    const workspacePath = loaded?.workspacePath;
    if (!workspacePath) {
      // 没有需要恢复的工作区，结束启动恢复流程。
      setRestoringWorkspace(false);
      return;
    }
    let cancelled = false;
    setRestoringWorkspace(true);
    (async () => {
      try {
        const scanned = await invoke<TreeNode[]>("scan_workspace", { workspace: workspacePath });
        if (cancelled) return;
        // 工作区配置的默认值与字段规范化由 Rust 后端负责。
        const wc = await invoke<WorkspaceConfig>("load_workspace_config", {
          workspace: workspacePath,
        });
        if (cancelled) return;

        workspaceRef.current = workspacePath;
        workspaceConfigRef.current = wc;
        currentPathRef.current = null;
        contentRef.current = "";
        savedContentRef.current = "";
        tabsRef.current = [];
        activeTabIdRef.current = null;
        lastEditorViewRef.current = null;
        setTabs([]);
        setActiveTabId(null);
        const expandedSet = new Set(wc.expandedDirs);
        expandedRef.current = expandedSet;
        setWorkspace(workspacePath);
        setWorkspaceSession((prev) => prev + 1);
        setWorkspaceConfig(wc);
        setWorkspaceConfigLoaded(true);
        setTree(scanned);
        setExpanded(expandedSet);
        setWorkspaceNotice(null);
        startWatching(workspacePath);

        if (wc.lastFile && treeHasFile(scanned, wc.lastFile)) {
          void openFile(wc.lastFile);
        }
      } catch (err) {
        if (cancelled) return;
        // 上次的工作区已失效：回到欢迎页并提示用户重新选择。
        workspaceRef.current = null;
        workspaceConfigRef.current = null;
        setWorkspace(null);
        setWorkspaceConfig(null);
        setWorkspaceConfigLoaded(false);
        setWorkspaceNotice(
          `上次使用的工作区无法访问：\n${workspacePath}\n${formatError(err)}`,
        );
      } finally {
        // 恢复成功或失败都结束启动加载状态；失败时由 workspaceNotice 引导用户重新选择。
        if (!cancelled) setRestoringWorkspace(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [configLoaded, configRef, openFile, startWatching]);

  /** 弹出系统文件夹选择框并切换到新的工作区。 */
  const chooseWorkspace = useCallback(async () => {
    if (selectingWorkspace) return;
    setSelectingWorkspace(true);
    try {
      const selected = await open({
        directory: true,
        multiple: false,
        title: "选择工作区文件夹",
      });
      const ws = typeof selected === "string" ? selected : null;
      if (!ws) return;

      // 切换前保存旧工作区当前文档的修改和最新浏览进度。
      const oldWorkspace = workspaceRef.current;
      if (oldWorkspace) {
        if (currentPathRef.current && workspaceConfigRef.current) {
          const oldConfig: WorkspaceConfig = {
            ...workspaceConfigRef.current,
            readingProgress: {
              ...workspaceConfigRef.current.readingProgress,
              [currentPathRef.current]: Math.max(1, currentLineRef.current),
            },
          };
          await invoke("save_workspace_config", {
            workspace: oldWorkspace,
            config: oldConfig,
          }).catch((err) => {
            console.error("保存旧工作区配置失败", err);
          });
        }
        if (contentRef.current !== savedContentRef.current) {
          const ok = await saveCurrent();
          if (!ok) return;
        }
      }

      const scanned = await invoke<TreeNode[]>("scan_workspace", { workspace: ws });
      const wc = await invoke<WorkspaceConfig>("load_workspace_config", { workspace: ws });

      // 重置所有与旧工作区相关的状态。
      if (pendingJumpTimerRef.current !== null) {
        window.clearTimeout(pendingJumpTimerRef.current);
        pendingJumpTimerRef.current = null;
      }
      suppressProgressRef.current = false;
      currentLineRef.current = 1;
      workspaceRef.current = ws;
      workspaceConfigRef.current = wc;
      currentPathRef.current = null;
      contentRef.current = "";
      savedContentRef.current = "";
      tabsRef.current = [];
      activeTabIdRef.current = null;
      lastEditorViewRef.current = null;
      setTabs([]);
      setActiveTabId(null);
      const expandedSet = new Set(wc.expandedDirs);
      expandedRef.current = expandedSet;
      setWorkspace(ws);
      setWorkspaceSession((prev) => prev + 1);
      setWorkspaceNotice(null);
      setWorkspaceConfig(wc);
      setWorkspaceConfigLoaded(true);
      setTree(scanned);
      setCurrentPath(null);
      setContent("");
      setSavedContent("");
      setSaveStatus("saved");
      setActiveHeadingId(null);
      setExpanded(expandedSet);
      updateConfig({ workspacePath: ws });
      startWatching(ws);

      // 恢复该工作区上次打开的笔记（若仍存在）。
      if (wc.lastFile && treeHasFile(scanned, wc.lastFile)) {
        void openFile(wc.lastFile);
      }
    } catch (err) {
      if (workspaceRef.current) {
        showToast(`无法打开工作区：${formatError(err)}`);
      } else {
        setWorkspaceNotice(formatError(err));
      }
    } finally {
      setSelectingWorkspace(false);
    }
  }, [
    openFile,
    saveCurrent,
    selectingWorkspace,
    showToast,
    startWatching,
    updateConfig,
  ]);

  // ---------- 编辑器 / 预览 / 大纲联动 ----------

  /** 编辑器内容变化时同步到状态与 ref。 */
  const handleContentChange = useCallback((next: string) => {
    contentRef.current = next;
    setContent(next);
  }, []);

  /**
   * 编辑器光标行号变化时：
   * 1. 更新当前行记录并保存该文件的浏览进度；
   * 2. 高亮光标之前最近的标题大纲项。
   */
  const handleCursorLine = useCallback(
    (line: number) => {
      currentLineRef.current = line;
      const path = currentPathRef.current;
      if (!suppressProgressRef.current && path) {
        saveProgress(path, line);
      }
      if (editorModeRef.current === "preview") return;
      const items = outlineRef.current;
      const sourceLine = line - 1;
      let current: OutlineItem | null = null;
      for (const item of items) {
        if (item.line <= sourceLine) current = item;
        else break;
      }
      setActiveHeadingId(current ? current.id : null);
    },
    [configRef, saveProgress],
  );

  /**
   * 预览区滚动时：
   * 1. 找出当前位于顶部的标题并更新大纲高亮；
   * 2. 用对应标题的源文档行号近似保存浏览进度。
   */
  const handlePreviewScroll = useCallback(() => {
    const container = previewRef.current;
    if (!container) return;
    const headingEls = container.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,h6");
    if (headingEls.length === 0) {
      setActiveHeadingId(null);
      return;
    }
    const top = container.getBoundingClientRect().top;
    let active = headingEls[0].id;
    for (const el of Array.from(headingEls)) {
      if (el.getBoundingClientRect().top - top <= 32) active = el.id;
      else break;
    }
    setActiveHeadingId((prev) => (prev === active ? prev : active));
    const item = outlineRef.current.find((entry) => entry.id === active);
    const path = currentPathRef.current;
    if (item && path && !suppressProgressRef.current) {
      currentLineRef.current = item.line + 1;
      saveProgress(path, item.line + 1);
    }
  }, [saveProgress]);

  /** 点击大纲条目：编辑区跳转对应行，预览区滚动到对应标题，并记录浏览进度。 */
  const handleOutlineSelect = useCallback(
    (item: OutlineItem) => {
      setActiveHeadingId(item.id);
      currentLineRef.current = item.line + 1;
      const path = currentPathRef.current;
      if (path) saveProgress(path, item.line + 1);
      const mode = editorModeRef.current;
      if (mode && mode !== "preview") {
        editorRef.current?.jumpToLine(item.line + 1);
      }
      if (mode === "split" || mode === "preview") {
        window.requestAnimationFrame(() => {
          const el = previewRef.current?.querySelector<HTMLElement>(`#${item.id}`);
          el?.scrollIntoView({ behavior: "smooth", block: "start" });
        });
      }
    },
    [configRef, saveProgress],
  );

  /**
   * 编辑模式切换时恢复阅读位置：
   * - 进入预览/分栏：等待预览容器挂载后滚动到当前行；
   * - 从预览返回编辑/实时：等待编辑器挂载后定位到当前行。
   */
  useEffect(() => {
    const mode = editorMode;
    const path = currentPath;
    const prevView = lastEditorViewRef.current;
    lastEditorViewRef.current = { path, mode };
    // 仅当同一文件内切换视图模式时恢复阅读位置；切换标签页/文件由 openFile 负责定位。
    if (!path || !prevView || prevView.path !== path || prevView.mode === mode) {
      return undefined;
    }
    const prevMode = prevView.mode;

    const wasPreview = prevMode === "preview" || prevMode === "split";
    const isPreview = mode === "preview" || mode === "split";
    if (wasPreview === isPreview) return undefined;

    const line = Math.max(1, currentLineRef.current);
    suppressProgressRef.current = true;

    const timer = window.setTimeout(() => {
      if (path && currentPathRef.current === path) {
        if (isPreview) {
          const container = previewRef.current;
          if (container) {
            if (line > 1) scrollPreviewToLine(line);
            else container.scrollTo({ top: 0 });
          }
        } else if (line > 1) {
          editorRef.current?.jumpToLine(line);
        }
        saveProgress(path, line);
      }
      suppressProgressRef.current = false;
    }, 80);

    return () => {
      window.clearTimeout(timer);
      suppressProgressRef.current = false;
    };
  }, [currentPath, editorMode, saveProgress, scrollPreviewToLine]);

  /**
   * 切换指定行任务复选框：
   * 实时/分栏模式下优先走编辑器事务保留撤销栈；纯预览模式直接修改内容状态。
   */
  const handleToggleTask = useCallback((line: number) => {
    if (editorRef.current?.toggleTaskAtLine(line)) return;
    const next = toggleTaskInContent(contentRef.current, line);
    if (next === null) return;
    contentRef.current = next;
    setContent(next);
  }, []);

  /** 打开 Wiki 链接对应笔记；目标不存在时询问是否在当前目录创建。 */
  const handleOpenWiki = useCallback(
    async (page: string, heading?: string) => {
      const ws = workspaceRef.current;
      if (!ws) return;
      const target = page.trim().replace(/\\/g, "/").replace(/^\/+/, "");
      if (!target) {
        showToast("Wiki 链接目标为空", "error");
        return;
      }
      const withExt = target.toLowerCase().endsWith(".md") ? target : `${target}.md`;
      const normalized = withExt.toLowerCase();
      const files = collectTreeFiles(treeRef.current);
      const exact = files.find((file) => file.relPath.toLowerCase() === normalized);
      const baseName = withExt.split("/").pop() ?? withExt;
      const byName = files.filter(
        (file) => file.name.toLowerCase() === baseName.toLowerCase(),
      );
      const suffix = files.find((file) =>
        file.relPath.toLowerCase().endsWith(`/${normalized}`),
      );
      const found = exact ?? byName[0] ?? suffix;
      if (!found) {
        if (target.includes("/")) {
          showToast(`未找到笔记：${target}`, "error");
          return;
        }
        const createName = target.replace(/\.md$/i, "");
        setDialogState({
          kind: "confirm",
          title: "创建笔记",
          message: `未找到笔记“${target}”，是否在当前目录创建并打开？`,
          confirmText: "创建",
          onConfirm: async () => {
            const activeWs = workspaceRef.current;
            if (!activeWs) throw new Error("尚未选择工作区");
            const parent = currentPathRef.current
              ? dirname(currentPathRef.current)
              : activeWs;
            const newPath = await invoke<string>("create_note", {
              workspace: activeWs,
              parentDir: parent,
              name: createName,
            });
            await refreshTree();
            expandAncestors(newPath, activeWs);
            await openFile(newPath);
          },
        });
        return;
      }
      let line: number | null = null;
      if (heading) {
        try {
          const text = await invoke<string>("read_file", {
            workspace: ws,
            path: found.path,
          });
          line = findHeadingLine(text, heading);
        } catch {
          line = null;
        }
      }
      await openFile(found.path, line);
    },
    [expandAncestors, openFile, refreshTree, setDialogState, showToast],
  );

  /**
   * 兼容保留：预览区交互现在由共享 enhanceMarkdownDom 事件委托处理，
   * 此函数仅作为旧调用方的兜底入口。
   */
  const handlePreviewClick = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      const target = event.target as HTMLElement;
      const checkbox = target.closest<HTMLInputElement>("input.task-list-checkbox");
      if (checkbox) {
        const line = Number(checkbox.getAttribute("data-line"));
        if (Number.isFinite(line) && line > 0) handleToggleTask(line);
        return;
      }
      const wiki = target.closest<HTMLAnchorElement>("a.wiki-link");
      if (wiki) {
        event.preventDefault();
        void handleOpenWiki(
          wiki.dataset.wikiTarget ?? "",
          wiki.dataset.wikiHeading || undefined,
        );
        return;
      }
      const anchor = target.closest("a");
      if (!anchor) return;
      const href = anchor.getAttribute("href");
      if (!href) return;
      event.preventDefault();
      if (href.startsWith("#")) {
        const id = href.slice(1);
        const el = previewRef.current?.querySelector<HTMLElement>(`#${CSS.escape(id)}`);
        el?.scrollIntoView({ behavior: "smooth", block: "start" });
        return;
      }
      openUrl(href).catch((err) => showToast(`无法打开链接：${formatError(err)}`));
    },
    [handleOpenWiki, handleToggleTask, showToast],
  );

  // ---------- 文件操作对话框 ----------

  /** 获取新建文件/文件夹时应使用的默认父目录（当前文档所在目录或工作区根目录）。 */
  const getActiveDirectory = useCallback((): string => {
    const ws = workspaceRef.current;
    if (!ws) return "";
    const current = currentPathRef.current;
    return current ? dirname(current) : ws;
  }, []);

  /** 关闭通用对话框，并清除外部修改提示的防重复标记。 */
  const closeDialog = useCallback(() => {
    setDialogState(null);
    externalPromptPathRef.current = null;
  }, [setDialogState]);

  /**
   * 弹出“新建笔记”输入框，创建后刷新文件树并打开新文件。
   * @param reuseBlankTab 是否复用当前空白标签页（从空白标签页按钮新建时使用）。
   */
  const promptNewNote = useCallback(
    (parentDir: string, reuseBlankTab = false) => {
      const ws = workspaceRef.current;
      if (!ws) return;
      const parent = parentDir || ws;
      setDialogState({
        kind: "prompt",
        title: "新建笔记",
        label: "笔记名称",
        placeholder: "例如：读书笔记",
        confirmText: "创建",
        onSubmit: async (name) => {
          const activeWs = workspaceRef.current;
          if (!activeWs) throw new Error("尚未选择工作区");
          const newPath = await invoke<string>("create_note", {
            workspace: activeWs,
            parentDir: parent,
            name,
          });
          await refreshTree();
          expandAncestors(newPath, activeWs);
          await openFile(newPath, null, null, { reuseBlankTab });
        },
      });
    },
    [expandAncestors, openFile, refreshTree, setDialogState],
  );

  /** 弹出“新建文件夹”输入框，创建后刷新文件树并展开对应位置。 */
  const promptNewFolder = useCallback(
    (parentDir: string) => {
      const ws = workspaceRef.current;
      if (!ws) return;
      const parent = parentDir || ws;
      setDialogState({
        kind: "prompt",
        title: "新建文件夹",
        label: "文件夹名称",
        placeholder: "例如：学习笔记",
        confirmText: "创建",
        onSubmit: async (name) => {
          const activeWs = workspaceRef.current;
          if (!activeWs) throw new Error("尚未选择工作区");
          const newPath = await invoke<string>("create_folder", {
            workspace: activeWs,
            parentDir: parent,
            name,
          });
          await refreshTree();
          // 传入一个占位文件名，让 expandAncestors 展开新文件夹及其所有父级目录。
          expandAncestors(joinPath(newPath, "placeholder.md"), activeWs);
        },
      });
    },
    [expandAncestors, refreshTree, setDialogState],
  );

  /**
   * 重命名文件或文件夹。
   * 如果当前打开的文档位于被重命名路径下，需要同步更新当前路径与展开目录记录。
   */
  const promptRename = useCallback(
    (node: TreeNode) => {
      setDialogState({
        kind: "prompt",
        title: node.isDir ? "重命名文件夹" : "重命名笔记",
        label: "新名称",
        initialValue: node.name,
        confirmText: "重命名",
        onSubmit: async (name) => {
          const ws = workspaceRef.current;
          if (!ws) throw new Error("尚未选择工作区");
          const newPath = await invoke<string>("rename_entry", {
            workspace: ws,
            path: node.path,
            newName: name,
          });
          const current = currentPathRef.current;
          if (current && isSameOrInside(node.path, current)) {
            const newCurrent = newPath + current.slice(node.path.length);
            currentPathRef.current = newCurrent;
            setCurrentPath(newCurrent);
            updateWorkspaceConfig({ lastFile: newCurrent });
          }
          // 同步更新标签页中受重命名影响的文件路径。
          const prevTabs = tabsRef.current;
          let tabsChanged = false;
          const nextTabs = prevTabs.map((tab) => {
            if (tab.path && isSameOrInside(node.path, tab.path)) {
              tabsChanged = true;
              return { ...tab, path: newPath + tab.path.slice(node.path.length) };
            }
            return tab;
          });
          if (tabsChanged) {
            tabsRef.current = nextTabs;
            setTabs(nextTabs);
          }
          // 同步迁移被重命名文件/文件夹下所有文件的浏览进度与视图模式键。
          const prevConfig = workspaceConfigRef.current;
          if (prevConfig) {
            let progressChanged = false;
            const nextProgress: Record<string, number> = {};
            for (const [key, value] of Object.entries(prevConfig.readingProgress)) {
              if (isSameOrInside(node.path, key)) {
                nextProgress[newPath + key.slice(node.path.length)] = value;
                progressChanged = true;
              } else {
                nextProgress[key] = value;
              }
            }
            let modesChanged = false;
            const nextModes: Record<string, EditorMode> = {};
            for (const [key, value] of Object.entries(prevConfig.fileViewModes ?? {})) {
              if (isSameOrInside(node.path, key)) {
                nextModes[newPath + key.slice(node.path.length)] = value;
                modesChanged = true;
              } else {
                nextModes[key] = value;
              }
            }
            if (progressChanged || modesChanged) {
              const nextConfig: WorkspaceConfig = {
                ...prevConfig,
                readingProgress: nextProgress,
                fileViewModes: nextModes,
              };
              workspaceConfigRef.current = nextConfig;
              setWorkspaceConfig(nextConfig);
            }
          }
          const nextExpanded = new Set(
            Array.from(expandedRef.current).map((item) =>
              isSameOrInside(node.path, item) ? newPath + item.slice(node.path.length) : item,
            ),
          );
          setExpandedAndPersist(nextExpanded);
          await refreshTree();
        },
      });
    },
    [refreshTree, setDialogState, setExpandedAndPersist, updateWorkspaceConfig],
  );

  /**
   * 二次确认后删除文件或文件夹。
   * 如果删除影响当前打开的文档，则关闭编辑器并清空未保存状态。
   */
  const promptDelete = useCallback(
    (node: TreeNode) => {
      setDialogState({
        kind: "confirm",
        title: node.isDir ? "删除文件夹" : "删除笔记",
        message: node.isDir
          ? `确定要删除文件夹“${node.name}”及其中的所有内容吗？此操作不可恢复。`
          : `确定要删除“${node.name}”吗？此操作不可恢复。`,
        confirmText: "删除",
        danger: true,
        onConfirm: async () => {
          const ws = workspaceRef.current;
          if (!ws) throw new Error("尚未选择工作区");
          await invoke("delete_entry", { workspace: ws, path: node.path });
          const current = currentPathRef.current;
          const activeAffected = !!current && isSameOrInside(node.path, current);
          const activeIndex = tabsRef.current.findIndex(
            (tab) => tab.id === activeTabIdRef.current,
          );
          const prevTabs = tabsRef.current;
          const nextTabs = prevTabs.filter(
            (tab) => !(tab.path && isSameOrInside(node.path, tab.path)),
          );
          const tabsChanged = nextTabs.length !== prevTabs.length;
          const nextTab = activeAffected && nextTabs.length > 0
            ? nextTabs[Math.min(Math.max(activeIndex, 0), nextTabs.length - 1)]
            : null;
          if (tabsChanged) {
            tabsRef.current = nextTabs;
            setTabs(nextTabs);
          }

          // 删除被删文件/文件夹下对应的浏览进度与视图模式记录。
          const prevConfig = workspaceConfigRef.current;
          if (prevConfig) {
            const progressEntries = Object.entries(prevConfig.readingProgress);
            const remainingProgress = progressEntries.filter(
              ([key]) => !isSameOrInside(node.path, key),
            );
            const modeEntries = Object.entries(prevConfig.fileViewModes ?? {});
            const remainingModes = modeEntries.filter(
              ([key]) => !isSameOrInside(node.path, key),
            );
            const progressChanged = remainingProgress.length !== progressEntries.length;
            const modesChanged = remainingModes.length !== modeEntries.length;
            if (progressChanged || modesChanged || activeAffected) {
              const nextConfig: WorkspaceConfig = {
                ...prevConfig,
                readingProgress: progressChanged
                  ? Object.fromEntries(remainingProgress)
                  : prevConfig.readingProgress,
                fileViewModes: modesChanged
                  ? Object.fromEntries(remainingModes)
                  : prevConfig.fileViewModes,
                lastFile: activeAffected ? null : prevConfig.lastFile,
              };
              workspaceConfigRef.current = nextConfig;
              setWorkspaceConfig(nextConfig);
            }
          }

          if (activeAffected) {
            resetDocumentState();
            activeTabIdRef.current = null;
            setActiveTabId(null);
          }
          const nextExpanded = new Set(
            Array.from(expandedRef.current).filter((item) => !isSameOrInside(node.path, item)),
          );
          setExpandedAndPersist(nextExpanded);
          await refreshTree();
          if (activeAffected && nextTab) {
            if (nextTab.path) {
              await openFile(nextTab.path);
            } else {
              activeTabIdRef.current = nextTab.id;
              setActiveTabId(nextTab.id);
            }
          }
        },
      });
    },
    [openFile, refreshTree, resetDocumentState, setDialogState, setExpandedAndPersist],
  );

  const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? null;

  return {
    // 工作区状态
    workspace,
    workspaceRef,
    workspaceSession,
    workspaceNotice,
    restoringWorkspace,
    selectingWorkspace,
    chooseWorkspace,
    tree,
    expanded,
    toggleExpanded,
    refreshTree,
    workspaceConfig,
    workspaceConfigLoaded,
    // 当前文档与保存状态
    currentPath,
    currentPathRef,
    content,
    saveStatus,
    loadingFile,
    saveCurrent,
    openFile,
    // 多标签页与文件绑定视图模式
    tabs,
    activeTabId,
    activeTab,
    activateTab,
    addBlankTab,
    closeTab,
    editorMode,
    handleEditorModeChange,
    // 派生数据与编辑器引用
    outline,
    previewHtml,
    wordCount,
    activeHeadingId,
    editorRef,
    previewRef,
    // 问答与提示
    dialog,
    closeDialog,
    // 外部修改与事件
    checkExternalChange,
    // 编辑 / 预览 / 大纲联动
    handleContentChange,
    handleCursorLine,
    handlePreviewScroll,
    handleOutlineSelect,
    handlePreviewClick,
    handleToggleTask,
    handleOpenWiki,
    // 文件操作
    getActiveDirectory,
    promptNewNote,
    promptNewFolder,
    promptRename,
    promptDelete,
  };
}
