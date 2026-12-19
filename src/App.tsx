/**
 * Sinote 主应用组件。
 *
 * 统一管理应用配置、工作区、文件树、当前文档、搜索、弹窗与大纲状态，
 * 通过 Tauri invoke 调用 Rust 后端完成所有本地文件读写。
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import "./App.css";
import { Dialog, type DialogState } from "./components/Dialog";
import { Editor, type EditorHandle } from "./components/Editor";
import { FileTree } from "./components/FileTree";
import {
  FileIcon,
  FolderPlusIcon,
  PlusIcon,
  RefreshIcon,
} from "./components/Icons";
import { Outline } from "./components/Outline";
import { SettingsModal } from "./components/SettingsModal";
import { TitleBar, type FileAction } from "./components/TitleBar";
import { formatError } from "./lib/errors";
import { extractOutline, renderMarkdown } from "./lib/markdown";
import { countWords } from "./lib/wordCount";
import {
  DEFAULT_CONFIG,
  DEFAULT_WORKSPACE_CONFIG,
  type AppConfig,
  type EditorMode,
  type OutlineItem,
  type SaveStatus,
  type SearchHit,
  type Theme,
  type TreeNode,
  type WorkspaceConfig,
} from "./types";

/** 将路径中的反斜杠统一为正斜杠，便于跨平台比较。 */
function normalizeSlashes(path: string): string {
  return path.replace(/\\/g, "/");
}

/** 去除路径末尾的斜杠。 */
function trimTrailingSlashes(path: string): string {
  return path.replace(/[\\/]+$/, "");
}

/** 判断 child 是否等于 parent 或位于 parent 目录内部。 */
function isSameOrInside(parent: string, child: string): boolean {
  const p = trimTrailingSlashes(normalizeSlashes(parent));
  const c = normalizeSlashes(child);
  return c === p || c.startsWith(`${p}/`);
}

/** 获取路径最后一段（文件或文件夹名称）。 */
function basename(path: string): string {
  const normalized = trimTrailingSlashes(normalizeSlashes(path));
  const index = normalized.lastIndexOf("/");
  return index >= 0 ? normalized.slice(index + 1) : normalized;
}

/** 获取路径所在的父目录；保留原始分隔符。 */
function dirname(path: string): string {
  const index = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/"));
  return index > 0 ? path.slice(0, index) : path;
}

/** 将绝对路径转换为相对工作区的展示路径。 */
function relativeDisplay(workspace: string, path: string): string {
  const ws = trimTrailingSlashes(normalizeSlashes(workspace));
  const target = normalizeSlashes(path);
  return target.startsWith(`${ws}/`) ? target.slice(ws.length + 1) : basename(path);
}

/** 校验并从配置文件反序列化出的主题值中恢复合法主题。 */
function normalizeTheme(value: string): Theme {
  return value === "light" || value === "dark" || value === "system" ? value : "system";
}

/** 校验并恢复合法的编辑模式。 */
function normalizeMode(value: string): EditorMode {
  return value === "edit" || value === "live" || value === "split" || value === "preview"
    ? value
    : "live";
}

/** 规范化工作区配置，兼容缺失字段或异常数据。 */
function normalizeWorkspaceConfig(raw: WorkspaceConfig | null | undefined): WorkspaceConfig {
  const progress =
    raw?.readingProgress && typeof raw.readingProgress === "object"
      ? raw.readingProgress
      : {};
  return {
    lastFile: typeof raw?.lastFile === "string" && raw.lastFile ? raw.lastFile : null,
    expandedDirs: Array.isArray(raw?.expandedDirs) ? raw.expandedDirs : [],
    readingProgress: Object.fromEntries(
      Object.entries(progress).map(([key, value]) => [
        key,
        Math.max(1, Math.floor(Number(value) || 1)),
      ]),
    ),
  };
}

/** 文件树右键菜单的位置与目标节点；node 为 null 表示工作区根目录。 */
interface ContextMenuState {
  x: number;
  y: number;
  node: TreeNode | null;
}

export default function App() {
  // ---------- 主程序配置与工作区状态 ----------
  const [config, setConfig] = useState<AppConfig>(DEFAULT_CONFIG);
  const [configLoaded, setConfigLoaded] = useState(false);
  /** 当前工作区配置（工作区根目录 .sinote.toml）。 */
  const [workspaceConfig, setWorkspaceConfig] =
    useState<WorkspaceConfig>(DEFAULT_WORKSPACE_CONFIG);
  const [workspaceConfigLoaded, setWorkspaceConfigLoaded] = useState(false);
  const [workspace, setWorkspace] = useState<string | null>(null);
  const [workspaceNotice, setWorkspaceNotice] = useState<string | null>(null);
  const [selectingWorkspace, setSelectingWorkspace] = useState(false);
  const [tree, setTree] = useState<TreeNode[]>([]);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  // ---------- 当前文档与保存状态 ----------
  const [currentPath, setCurrentPath] = useState<string | null>(null);
  const [content, setContent] = useState("");
  /** 最近一次成功加载或保存到磁盘的内容，用于判断是否存在未保存修改。 */
  const [savedContent, setSavedContent] = useState("");
  const [saveStatus, setSaveStatus] = useState<SaveStatus>("saved");
  const [loadingFile, setLoadingFile] = useState(false);

  // ---------- 搜索状态 ----------
  const [searchQuery, setSearchQuery] = useState("");
  const [searchHits, setSearchHits] = useState<SearchHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);

  // ---------- 界面浮层与提示状态 ----------
  const [fileMenuOpen, setFileMenuOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [activeHeadingId, setActiveHeadingId] = useState<string | null>(null);
  const [toast, setToast] = useState<{ message: string; kind: "error" | "info" } | null>(null);

  // ---------- 跨渲染周期共享的引用 ----------
  // 这些 ref 保存对应 state 的最新值，供异步回调与事件监听中同步读取，避免闭包陈旧。
  const editorRef = useRef<EditorHandle | null>(null);
  const previewRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const configRef = useRef(config);
  /** 工作区配置副本，供异步回调（如打开文件、保存进度）读取最新值。 */
  const workspaceConfigRef = useRef(workspaceConfig);
  const workspaceRef = useRef<string | null>(null);
  const currentPathRef = useRef<string | null>(null);
  const contentRef = useRef("");
  const savedContentRef = useRef("");
  const expandedRef = useRef<Set<string>>(new Set());
  const outlineRef = useRef<OutlineItem[]>([]);
  /** 当前文档光标/浏览位置（1 起始行号）。 */
  const currentLineRef = useRef(1);
  /** 打开或跳转文件期间暂时屏蔽浏览进度写入，避免默认第 1 行覆盖已保存的进度。 */
  const suppressProgressRef = useRef(false);
  /** 打开文件后延迟恢复阅读位置的定时器。 */
  const pendingJumpTimerRef = useRef<number | null>(null);
  /** 文件系统事件触发的文件树刷新防抖定时器。 */
  const treeRefreshTimerRef = useRef<number | null>(null);
  /** 当前文件外部修改检查的防抖定时器。 */
  const externalCheckTimerRef = useRef<number | null>(null);
  /** 正在等待用户确认外部修改重载的文件路径，避免重复弹窗。 */
  const externalPromptPathRef = useRef<string | null>(null);
  /** 当前弹窗状态副本，供事件回调判断是否已有弹窗打开。 */
  const dialogRef = useRef<DialogState | null>(null);
  /** 搜索请求序号，用于丢弃过期请求的结果。 */
  const searchReqRef = useRef(0);
  /** 打开文件请求序号，避免快速切换文件时旧结果覆盖新文件。 */
  const openSeqRef = useRef(0);

  configRef.current = config;
  workspaceConfigRef.current = workspaceConfig;
  dialogRef.current = dialog;

  /** 显示一个 5 秒后自动消失的轻提示。 */
  const showToast = useCallback((message: string, kind: "error" | "info" = "error") => {
    setToast({ message, kind });
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 5000);
    return () => window.clearTimeout(timer);
  }, [toast]);

  /** 局部更新主程序配置状态，持久化由下方 effect 统一处理。 */
  const updateConfig = useCallback((patch: Partial<AppConfig>) => {
    setConfig((prev) => ({ ...prev, ...patch }));
  }, []);

  /** 局部更新当前工作区配置状态。 */
  const updateWorkspaceConfig = useCallback((patch: Partial<WorkspaceConfig>) => {
    setWorkspaceConfig((prev) => ({ ...prev, ...patch }));
  }, []);

  /**
   * 记录某个文件的浏览进度（1 起始行号），写入工作区配置并触发防抖持久化。
   * 值未变化时返回原状态，避免无意义的重新渲染。
   */
  const saveProgress = useCallback((filePath: string, line: number) => {
    const value = Math.max(1, Math.floor(line));
    setWorkspaceConfig((prev) => {
      if (prev.readingProgress[filePath] === value) return prev;
      return {
        ...prev,
        readingProgress: { ...prev.readingProgress, [filePath]: value },
      };
    });
  }, []);

  // 主程序配置变化后防抖 300ms 写入程序数据目录 config.toml。
  useEffect(() => {
    if (!configLoaded) return;
    const timer = window.setTimeout(() => {
      invoke("save_app_config", { config }).catch((err) => {
        const message = formatError(err);
        console.error("保存主程序配置失败", err);
        showToast(`保存主程序配置失败：${message}`);
      });
    }, 300);
    return () => window.clearTimeout(timer);
  }, [config, configLoaded, showToast]);

  // 工作区配置变化后防抖 300ms 写入工作区根目录 .sinote.toml。
  useEffect(() => {
    if (!workspace || !workspaceConfigLoaded) return;
    const timer = window.setTimeout(() => {
      invoke("save_workspace_config", { workspace, config: workspaceConfig }).catch((err) => {
        const message = formatError(err);
        console.error("保存工作区配置失败", err);
        showToast(`保存工作区配置失败：${message}`);
      });
    }, 300);
    return () => window.clearTimeout(timer);
  }, [workspace, workspaceConfig, workspaceConfigLoaded, showToast]);

  // 组件卸载时清理各类延迟定时器。
  useEffect(
    () => () => {
      if (pendingJumpTimerRef.current !== null) {
        window.clearTimeout(pendingJumpTimerRef.current);
        pendingJumpTimerRef.current = null;
      }
      if (treeRefreshTimerRef.current !== null) {
        window.clearTimeout(treeRefreshTimerRef.current);
        treeRefreshTimerRef.current = null;
      }
      if (externalCheckTimerRef.current !== null) {
        window.clearTimeout(externalCheckTimerRef.current);
        externalCheckTimerRef.current = null;
      }
    },
    [],
  );

  // 根据主题设置解析实际明暗主题，并写入 html[data-theme] 驱动 CSS 变量。
  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const applyTheme = () => {
      const resolved =
        config.theme === "system" ? (media.matches ? "dark" : "light") : config.theme;
      document.documentElement.dataset.theme = resolved;
    };
    applyTheme();
    if (config.theme === "system") {
      media.addEventListener("change", applyTheme);
      return () => media.removeEventListener("change", applyTheme);
    }
    return undefined;
  }, [config.theme]);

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
      const normWs = trimTrailingSlashes(normalizeSlashes(ws));
      const normFile = normalizeSlashes(filePath);
      if (!normFile.startsWith(`${normWs}/`)) return;
      const parts = normFile.slice(normWs.length + 1).split("/");
      parts.pop();
      if (parts.length === 0) return;
      const sep = ws.includes("\\") ? "\\" : "/";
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
  useEffect(() => {
    if (!currentPath) return;
    if (content === savedContent) {
      setSaveStatus((prev) => (prev === "error" ? prev : "saved"));
      return;
    }
    setSaveStatus("dirty");
    if (!config.autoSave) return;
    const timer = window.setTimeout(() => {
      void saveCurrent();
    }, 500);
    return () => window.clearTimeout(timer);
  }, [content, savedContent, currentPath, config.autoSave, saveCurrent]);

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
    async (path: string, line: number | null = null) => {
      const ws = workspaceRef.current;
      if (!ws) return;
      // 切换文件前记录旧文档的浏览进度，确保不丢失。
      if (currentPathRef.current) {
        saveProgress(currentPathRef.current, currentLineRef.current);
      }
      // 切换文件前确保旧文档的修改不会丢失。
      if (currentPathRef.current && contentRef.current !== savedContentRef.current) {
        const ok = await saveCurrent();
        if (!ok) return;
      }
      const seq = ++openSeqRef.current;
      setLoadingFile(true);
      try {
        const text = await invoke<string>("read_file", { workspace: ws, path });
        // 忽略过期请求，防止快速切换时后返回的旧文件覆盖当前文档。
        if (seq !== openSeqRef.current) return;
        const savedLine = workspaceConfigRef.current.readingProgress[path];
        const targetLine =
          line && line > 0 ? line : savedLine && savedLine > 0 ? savedLine : 1;

        if (pendingJumpTimerRef.current !== null) {
          window.clearTimeout(pendingJumpTimerRef.current);
          pendingJumpTimerRef.current = null;
        }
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
          if (configRef.current.editorMode === "preview") {
            if (targetLine > 1) scrollPreviewToLine(targetLine);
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
        if (configRef.current.editorMode !== "preview") {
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
    setDialog({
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
  }, [applyExternalContent, showToast]);

  // 监听 Rust 后端的目录事件：防抖刷新文件树，并在当前文件被外部修改时检查重载。
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    listen<{ kind: string; paths: string[] }>("workspace-fs-event", (event) => {
      if (disposed) return;
      const paths = Array.isArray(event.payload?.paths) ? event.payload.paths : [];
      if (paths.length === 0) return;

      // 大量连续文件事件只触发一次文件树扫描。
      if (treeRefreshTimerRef.current !== null) {
        window.clearTimeout(treeRefreshTimerRef.current);
      }
      treeRefreshTimerRef.current = window.setTimeout(() => {
        treeRefreshTimerRef.current = null;
        if (!disposed) void refreshTree();
      }, 180);

      // 如果事件路径是当前文件或当前文件所在目录，则进一步检查内容是否被外部修改。
      const current = currentPathRef.current;
      if (current && paths.some((changed) => isSameOrInside(changed, current))) {
        if (externalCheckTimerRef.current !== null) {
          window.clearTimeout(externalCheckTimerRef.current);
        }
        externalCheckTimerRef.current = window.setTimeout(() => {
          externalCheckTimerRef.current = null;
          if (!disposed) void checkExternalChange();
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
      if (treeRefreshTimerRef.current !== null) {
        window.clearTimeout(treeRefreshTimerRef.current);
        treeRefreshTimerRef.current = null;
      }
      if (externalCheckTimerRef.current !== null) {
        window.clearTimeout(externalCheckTimerRef.current);
        externalCheckTimerRef.current = null;
      }
    };
  }, [checkExternalChange, refreshTree]);

  // 应用启动初始化：读取主程序配置 → 恢复工作区 → 读取工作区配置 → 扫描文件树 → 恢复上次打开的笔记。
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const loaded = await invoke<AppConfig>("load_app_config");
        if (cancelled) return;
        const merged: AppConfig = {
          ...DEFAULT_CONFIG,
          ...loaded,
          workspacePath: loaded.workspacePath || null,
          theme: normalizeTheme(loaded.theme ?? DEFAULT_CONFIG.theme),
          editorMode: normalizeMode(loaded.editorMode ?? DEFAULT_CONFIG.editorMode),
        };
        configRef.current = merged;
        setConfig(merged);

        if (merged.workspacePath) {
          try {
            const scanned = await invoke<TreeNode[]>("scan_workspace", {
              workspace: merged.workspacePath,
            });
            if (cancelled) return;
            const storedWorkspaceConfig = await invoke<WorkspaceConfig>(
              "load_workspace_config",
              { workspace: merged.workspacePath },
            );
            if (cancelled) return;
            const wc = normalizeWorkspaceConfig(storedWorkspaceConfig);
            workspaceRef.current = merged.workspacePath;
            workspaceConfigRef.current = wc;
            setWorkspace(merged.workspacePath);
            setWorkspaceConfig(wc);
            setWorkspaceConfigLoaded(true);
            setTree(scanned);
            startWatching(merged.workspacePath);
            const expandedSet = new Set(wc.expandedDirs);
            expandedRef.current = expandedSet;
            setExpanded(expandedSet);
            if (wc.lastFile) {
              const target = wc.lastFile;
              // 确认上次打开的文件仍存在于文件树中，再恢复打开。
              const exists = (function hasFile(nodes: TreeNode[]): boolean {
                return nodes.some((node) =>
                  node.isDir ? hasFile(node.children) : node.path === target,
                );
              })(scanned);
              if (exists) {
                void openFile(target);
              }
            }
          } catch (err) {
            if (cancelled) return;
            // 上次的工作区已失效：回到欢迎页并提示用户重新选择。
            workspaceRef.current = null;
            workspaceConfigRef.current = DEFAULT_WORKSPACE_CONFIG;
            setWorkspace(null);
            setWorkspaceConfig(DEFAULT_WORKSPACE_CONFIG);
            setWorkspaceConfigLoaded(false);
            setWorkspaceNotice(
              `上次使用的工作区无法访问：\n${merged.workspacePath}\n${formatError(err)}`,
            );
          }
        }
        if (!cancelled) setConfigLoaded(true);
      } catch (err) {
        if (cancelled) return;
        setConfigLoaded(true);
        setWorkspaceNotice(`加载配置失败：${formatError(err)}`);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [openFile, startWatching]);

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
        if (currentPathRef.current) {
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
      const storedWorkspaceConfig = await invoke<WorkspaceConfig>("load_workspace_config", {
        workspace: ws,
      });
      const wc = normalizeWorkspaceConfig(storedWorkspaceConfig);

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
      const expandedSet = new Set(wc.expandedDirs);
      expandedRef.current = expandedSet;
      setWorkspace(ws);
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
      setSearchQuery("");
      setSearchHits([]);
      setSearchOpen(false);
      setSettingsOpen(false);
      updateConfig({ workspacePath: ws });
      startWatching(ws);

      // 恢复该工作区上次打开的笔记（若仍存在）。
      if (wc.lastFile) {
        const target = wc.lastFile;
        const exists = (function hasFile(nodes: TreeNode[]): boolean {
          return nodes.some((node) =>
            node.isDir ? hasFile(node.children) : node.path === target,
          );
        })(scanned);
        if (exists) {
          void openFile(target);
        }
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
  }, [openFile, saveCurrent, selectingWorkspace, showToast, startWatching, updateConfig]);

  /** 获取新建文件/文件夹时应使用的默认父目录（当前文档所在目录或工作区根目录）。 */
  const getActiveDirectory = useCallback((): string => {
    const ws = workspaceRef.current;
    if (!ws) return "";
    const current = currentPathRef.current;
    return current ? dirname(current) : ws;
  }, []);

  /** 弹出“新建笔记”输入框，创建后刷新文件树并打开新文件。 */
  const promptNewNote = useCallback(
    (parentDir: string) => {
      const ws = workspaceRef.current;
      if (!ws) return;
      const parent = parentDir || ws;
      setDialog({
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
          await openFile(newPath);
        },
      });
    },
    [expandAncestors, openFile, refreshTree],
  );

  /** 弹出“新建文件夹”输入框，创建后刷新文件树并展开对应位置。 */
  const promptNewFolder = useCallback(
    (parentDir: string) => {
      const ws = workspaceRef.current;
      if (!ws) return;
      const parent = parentDir || ws;
      setDialog({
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
          const sep = activeWs.includes("\\") ? "\\" : "/";
          expandAncestors(`${newPath}${sep}placeholder.md`, activeWs);
        },
      });
    },
    [expandAncestors, refreshTree],
  );

  /**
   * 重命名文件或文件夹。
   * 如果当前打开的文档位于被重命名路径下，需要同步更新当前路径与展开目录记录。
   */
  const promptRename = useCallback(
    (node: TreeNode) => {
      setDialog({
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
          // 同步迁移被重命名文件/文件夹下所有文件的浏览进度键。
          setWorkspaceConfig((prev) => {
            let changed = false;
            const nextProgress: Record<string, number> = {};
            for (const [key, value] of Object.entries(prev.readingProgress)) {
              if (isSameOrInside(node.path, key)) {
                nextProgress[newPath + key.slice(node.path.length)] = value;
                changed = true;
              } else {
                nextProgress[key] = value;
              }
            }
            if (!changed) return prev;
            return { ...prev, readingProgress: nextProgress };
          });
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
    [refreshTree, setExpandedAndPersist, updateWorkspaceConfig],
  );

  /**
   * 二次确认后删除文件或文件夹。
   * 如果删除影响当前打开的文档，则关闭编辑器并清空未保存状态。
   */
  const promptDelete = useCallback(
    (node: TreeNode) => {
      setDialog({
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
          if (current && isSameOrInside(node.path, current)) {
            currentPathRef.current = null;
            contentRef.current = "";
            savedContentRef.current = "";
            currentLineRef.current = 1;
            suppressProgressRef.current = false;
            setCurrentPath(null);
            setContent("");
            setSavedContent("");
            setSaveStatus("saved");
            setActiveHeadingId(null);
            updateWorkspaceConfig({ lastFile: null });
          }
          // 删除被删文件/文件夹下对应的浏览进度记录。
          setWorkspaceConfig((prev) => {
            const entries = Object.entries(prev.readingProgress);
            const remaining = entries.filter(([key]) => !isSameOrInside(node.path, key));
            if (remaining.length === entries.length) return prev;
            return { ...prev, readingProgress: Object.fromEntries(remaining) };
          });
          const nextExpanded = new Set(
            Array.from(expandedRef.current).filter((item) => !isSameOrInside(node.path, item)),
          );
          setExpandedAndPersist(nextExpanded);
          await refreshTree();
        },
      });
    },
    [refreshTree, setExpandedAndPersist, updateWorkspaceConfig],
  );

  /** 分发“文件”下拉菜单中的动作。 */
  const handleFileAction = useCallback(
    (action: FileAction) => {
      setFileMenuOpen(false);
      switch (action) {
        case "new-note":
          promptNewNote(getActiveDirectory());
          break;
        case "new-folder":
          promptNewFolder(getActiveDirectory());
          break;
        case "save":
          void saveCurrent();
          break;
        case "refresh":
          void refreshTree();
          break;
        case "open-workspace":
          void chooseWorkspace();
          break;
      }
    },
    [chooseWorkspace, getActiveDirectory, promptNewFolder, promptNewNote, refreshTree, saveCurrent],
  );

  // 搜索防抖：输入停止 250ms 后调用后端，并用请求序号丢弃过期结果。
  useEffect(() => {
    const query = searchQuery.trim();
    if (!workspace || !query) {
      searchReqRef.current += 1;
      setSearchHits([]);
      setSearching(false);
      return undefined;
    }
    const reqId = ++searchReqRef.current;
    setSearching(true);
    const timer = window.setTimeout(async () => {
      try {
        const hits = await invoke<SearchHit[]>("search_workspace", {
          workspace,
          query,
        });
        if (reqId !== searchReqRef.current) return;
        setSearchHits(hits);
      } catch (err) {
        if (reqId !== searchReqRef.current) return;
        console.error("搜索失败", err);
        setSearchHits([]);
      } finally {
        if (reqId === searchReqRef.current) setSearching(false);
      }
    }, 250);
    return () => window.clearTimeout(timer);
  }, [searchQuery, workspace]);

  /** 点击搜索结果：关闭结果面板并打开对应文件（如有行号则跳转到该行）。 */
  const handleSelectHit = useCallback(
    (hit: SearchHit) => {
      setSearchOpen(false);
      searchInputRef.current?.blur();
      void openFile(hit.path, hit.line);
    },
    [openFile],
  );

  /** 搜索框键盘操作：Esc 关闭，Enter 打开第一条结果。 */
  const handleSearchKeyDown = useCallback(
    (event: KeyboardEvent<HTMLInputElement>) => {
      if (event.key === "Escape") {
        setSearchOpen(false);
        event.currentTarget.blur();
      } else if (event.key === "Enter" && searchHits.length > 0) {
        event.preventDefault();
        handleSelectHit(searchHits[0]);
      }
    },
    [handleSelectHit, searchHits],
  );

  // 全局快捷键：Ctrl/Cmd+S 保存、Ctrl/Cmd+K 聚焦搜索、Ctrl/Cmd+N 新建笔记。
  useEffect(() => {
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      const mod = event.ctrlKey || event.metaKey;
      const key = event.key.toLowerCase();
      if (mod && key === "s") {
        event.preventDefault();
        if (workspaceRef.current) void saveCurrent();
      } else if (mod && key === "k") {
        event.preventDefault();
        if (workspaceRef.current) {
          searchInputRef.current?.focus();
          setSearchOpen(true);
        }
      } else if (mod && key === "n") {
        event.preventDefault();
        if (workspaceRef.current && !dialog && !settingsOpen) {
          promptNewNote(getActiveDirectory());
        }
      } else if (event.key === "Escape") {
        setFileMenuOpen(false);
        setContextMenu(null);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [dialog, getActiveDirectory, promptNewNote, saveCurrent, settingsOpen]);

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
      if (configRef.current.editorMode === "preview") return;
      const items = outlineRef.current;
      const sourceLine = line - 1;
      let current: OutlineItem | null = null;
      for (const item of items) {
        if (item.line <= sourceLine) current = item;
        else break;
      }
      setActiveHeadingId(current ? current.id : null);
    },
    [saveProgress],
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
      const mode = configRef.current.editorMode;
      if (mode !== "preview") {
        editorRef.current?.jumpToLine(item.line + 1);
      }
      if (mode === "split" || mode === "preview") {
        window.requestAnimationFrame(() => {
          const el = previewRef.current?.querySelector<HTMLElement>(`#${item.id}`);
          el?.scrollIntoView({ behavior: "smooth", block: "start" });
        });
      }
    },
    [saveProgress],
  );

  /** 拦截预览区链接点击：页内锚点滚动，外部链接交给系统浏览器打开。 */
  const handlePreviewClick = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      const target = event.target as HTMLElement;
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
    [showToast],
  );

  /** 文件树右键菜单：限制在可视区域内，避免菜单超出窗口。 */
  const handleTreeContextMenu = useCallback((event: ReactMouseEvent, node: TreeNode | null) => {
    event.preventDefault();
    const x = Math.min(event.clientX, window.innerWidth - 190);
    const y = Math.min(event.clientY, window.innerHeight - 220);
    setContextMenu({ x: Math.max(8, x), y: Math.max(8, y), node });
  }, []);

  /** 拖拽分隔条调整左右栏宽度，并限制最小/最大宽度。 */
  const startResize = useCallback(
    (side: "left" | "right", event: ReactPointerEvent<HTMLDivElement>) => {
      event.preventDefault();
      const startX = event.clientX;
      const startWidth =
        side === "left" ? configRef.current.leftWidth : configRef.current.rightWidth;
      const onMove = (moveEvent: PointerEvent) => {
        const delta = moveEvent.clientX - startX;
        if (side === "left") {
          const width = Math.min(440, Math.max(160, startWidth + delta));
          setConfig((prev) => (prev.leftWidth === width ? prev : { ...prev, leftWidth: width }));
        } else {
          const width = Math.min(380, Math.max(140, startWidth - delta));
          setConfig((prev) => (prev.rightWidth === width ? prev : { ...prev, rightWidth: width }));
        }
      };
      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        document.body.classList.remove("resizing");
      };
      document.body.classList.add("resizing");
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    },
    [],
  );

  // 派生数据：大纲、预览 HTML、字数统计均在内容变化时重新计算。
  const outline = useMemo(() => extractOutline(content), [content]);
  outlineRef.current = outline;
  const previewHtml = useMemo(() => renderMarkdown(content), [content]);
  const wordCount = useMemo(() => countWords(content), [content]);

  const workspaceName = workspace ? basename(workspace) : "";
  const currentFileName = currentPath ? basename(currentPath) : "";
  const currentRelPath =
    currentPath && workspace ? relativeDisplay(workspace, currentPath) : "";
  const saveLabel =
    saveStatus === "saved"
      ? "已保存"
      : saveStatus === "dirty"
        ? "未保存"
        : saveStatus === "saving"
          ? "保存中…"
          : "保存失败";

  const setEditorMode = (mode: EditorMode) => updateConfig({ editorMode: mode });

  // 尚未读取完配置前显示加载提示。
  if (!configLoaded) {
    return (
      <div className="welcome-screen">
        <div className="welcome-loading">正在加载 Sinote…</div>
      </div>
    );
  }

  // 首次启动或工作区失效时显示欢迎页，引导用户选择工作区。
  if (!workspace) {
    return (
      <div className="welcome-screen">
        <div className="welcome-card">
          <div className="welcome-brand">Sinote</div>
          <p className="welcome-subtitle">轻量、纯净的本地 Markdown 笔记</p>
          {workspaceNotice && <div className="welcome-notice">{workspaceNotice}</div>}
          <button
            type="button"
            className="btn btn-primary btn-large"
            onClick={() => void chooseWorkspace()}
            disabled={selectingWorkspace}
          >
            {selectingWorkspace ? "正在打开…" : "选择工作区文件夹"}
          </button>
          <p className="welcome-hint">
            选择一个本地文件夹作为工作区，所有笔记将以 .md 文件保存在其中。
          </p>
        </div>
        {toast && (
          <div className={`toast toast-${toast.kind}`} onClick={() => setToast(null)}>
            {toast.message}
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      className="app"
      style={{ ["--editor-font-size" as string]: `${config.fontSize}px` }}
    >
      <TitleBar
        searchQuery={searchQuery}
        onSearchQueryChange={setSearchQuery}
        searchInputRef={searchInputRef}
        searchHits={searchHits}
        searching={searching}
        searchOpen={searchOpen}
        onSearchFocus={() => setSearchOpen(true)}
        onSearchBlur={() => {
          window.setTimeout(() => setSearchOpen(false), 150);
        }}
        onSearchKeyDown={handleSearchKeyDown}
        onSelectHit={handleSelectHit}
        fileMenuOpen={fileMenuOpen}
        onToggleFileMenu={() => setFileMenuOpen((prev) => !prev)}
        onCloseFileMenu={() => setFileMenuOpen(false)}
        onFileAction={handleFileAction}
        onOpenSettings={() => setSettingsOpen(true)}
      />

      {/* 主工作区：左文件树 | 分隔条 | 中间编辑/预览 | 分隔条 | 右大纲 */}
      <main
        className="workspace"
        style={{
          gridTemplateColumns: `${config.leftWidth}px 4px minmax(0, 1fr) 4px ${config.rightWidth}px`,
        }}
      >
        <aside className="panel sidebar-left">
          <div className="panel-header">
            <span className="workspace-name" title={workspace}>
              {workspaceName}
            </span>
            <div className="panel-actions">
              <button
                type="button"
                className="icon-button"
                title="新建笔记"
                aria-label="新建笔记"
                onClick={() => promptNewNote(getActiveDirectory())}
              >
                <PlusIcon />
              </button>
              <button
                type="button"
                className="icon-button"
                title="新建文件夹"
                aria-label="新建文件夹"
                onClick={() => promptNewFolder(getActiveDirectory())}
              >
                <FolderPlusIcon />
              </button>
              <button
                type="button"
                className="icon-button"
                title="刷新文件树"
                aria-label="刷新文件树"
                onClick={() => void refreshTree()}
              >
                <RefreshIcon />
              </button>
            </div>
          </div>
          <FileTree
            nodes={tree}
            expanded={expanded}
            selectedPath={currentPath}
            onToggle={toggleExpanded}
            onOpen={(node) => void openFile(node.path)}
            onContextMenu={handleTreeContextMenu}
          />
        </aside>

        <div
          className="resizer"
          role="separator"
          aria-orientation="vertical"
          onPointerDown={(event) => startResize("left", event)}
        />

        {/* 中间栏：有打开文档时显示编辑器/预览，否则显示空状态引导 */}
        <section className="panel editor-panel">
          {currentPath ? (
            <>
              <div className="editor-header">
                <div className="file-title" title={currentRelPath}>
                  <span className="file-title-icon">
                    <FileIcon size={14} />
                  </span>
                  <span className="file-title-name">{currentFileName}</span>
                </div>
                <div className="mode-switch" role="tablist" aria-label="编辑模式">
                  {(["edit", "live", "split", "preview"] as EditorMode[]).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      role="tab"
                      aria-selected={config.editorMode === mode}
                      title={
                        mode === "live"
                          ? "实时模式：单栏直接在 Markdown 上编辑并即时渲染排版"
                          : undefined
                      }
                      className={`mode-button ${config.editorMode === mode ? "active" : ""}`}
                      onClick={() => setEditorMode(mode)}
                    >
                      {mode === "edit"
                        ? "编辑"
                        : mode === "live"
                          ? "实时"
                          : mode === "split"
                            ? "分栏"
                            : "预览"}
                    </button>
                  ))}
                </div>
              </div>
              {/* 根据编辑模式渲染编辑区、分栏分隔线与预览区 */}
              <div className={`editor-body mode-${config.editorMode}`}>
                {loadingFile && <div className="editor-loading">正在打开…</div>}
                {config.editorMode !== "preview" && (
                  <div className="editor-pane">
                    <Editor
                      ref={editorRef}
                      value={content}
                      livePreview={config.editorMode === "live"}
                      initialLine={
                        currentPath ? (workspaceConfig.readingProgress[currentPath] ?? 1) : 1
                      }
                      onChange={handleContentChange}
                      onCursorLine={handleCursorLine}
                    />
                  </div>
                )}
                {config.editorMode === "split" && <div className="editor-split-divider" />}
                {(config.editorMode === "split" || config.editorMode === "preview") && (
                  <div
                    className="preview-pane preview-scroll"
                    ref={previewRef}
                    onScroll={handlePreviewScroll}
                  >
                    {content.trim() ? (
                      <article
                        className="markdown-body"
                        onClick={handlePreviewClick}
                        dangerouslySetInnerHTML={{ __html: previewHtml }}
                      />
                    ) : (
                      <div className="preview-placeholder">空白笔记</div>
                    )}
                  </div>
                )}
              </div>
            </>
          ) : (
            <div className="editor-empty">
              <div className="editor-empty-icon">
                <FileIcon size={34} />
              </div>
              <div className="editor-empty-title">开始写作</div>
              <div className="editor-empty-hint">从左侧选择一篇笔记，或新建一篇笔记</div>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => promptNewNote(workspace)}
              >
                新建笔记
              </button>
            </div>
          )}
        </section>

        <div
          className="resizer"
          role="separator"
          aria-orientation="vertical"
          onPointerDown={(event) => startResize("right", event)}
        />

        <aside className="panel sidebar-right">
          <div className="panel-header">
            <span>大纲</span>
            {outline.length > 0 && <span className="outline-count">{outline.length}</span>}
          </div>
          <Outline
            items={outline}
            activeId={activeHeadingId}
            onSelect={handleOutlineSelect}
          />
        </aside>
      </main>

      {/* 底部状态栏：左侧显示保存状态/路径，右下角显示字数 */}
      <footer className="statusbar">
        <div className="status-left">
          {currentPath ? (
            <>
              <span className={`save-dot save-${saveStatus}`} />
              <span>{saveLabel}</span>
              {currentRelPath && <span className="status-path">· {currentRelPath}</span>}
            </>
          ) : (
            <span className="status-path">{workspace}</span>
          )}
        </div>
        <div className="status-right">字数：{wordCount}</div>
      </footer>

      {/* 文件树右键菜单 */}
      {contextMenu && (
        <>
          <div
            className="menu-backdrop"
            onClick={() => setContextMenu(null)}
            onContextMenu={(event) => {
              event.preventDefault();
              setContextMenu(null);
            }}
          />
          <div
            className="context-menu"
            style={{ left: contextMenu.x, top: contextMenu.y }}
            role="menu"
          >
            {contextMenu.node === null ? (
              <>
                <button
                  type="button"
                  className="menu-item"
                  onClick={() => {
                    setContextMenu(null);
                    promptNewNote(workspace);
                  }}
                >
                  新建笔记
                </button>
                <button
                  type="button"
                  className="menu-item"
                  onClick={() => {
                    setContextMenu(null);
                    promptNewFolder(workspace);
                  }}
                >
                  新建文件夹
                </button>
                <div className="menu-separator" />
                <button
                  type="button"
                  className="menu-item"
                  onClick={() => {
                    setContextMenu(null);
                    void refreshTree();
                  }}
                >
                  刷新文件树
                </button>
              </>
            ) : (
              <>
                {contextMenu.node.isDir && (
                  <>
                    <button
                      type="button"
                      className="menu-item"
                      onClick={() => {
                        const node = contextMenu.node;
                        setContextMenu(null);
                        if (node) promptNewNote(node.path);
                      }}
                    >
                      在此新建笔记
                    </button>
                    <button
                      type="button"
                      className="menu-item"
                      onClick={() => {
                        const node = contextMenu.node;
                        setContextMenu(null);
                        if (node) promptNewFolder(node.path);
                      }}
                    >
                      在此新建文件夹
                    </button>
                    <div className="menu-separator" />
                  </>
                )}
                {!contextMenu.node.isDir && (
                  <button
                    type="button"
                    className="menu-item"
                    onClick={() => {
                      const node = contextMenu.node;
                      setContextMenu(null);
                      if (node) void openFile(node.path);
                    }}
                  >
                    打开
                  </button>
                )}
                <button
                  type="button"
                  className="menu-item"
                  onClick={() => {
                    const node = contextMenu.node;
                    setContextMenu(null);
                    if (node) promptRename(node);
                  }}
                >
                  重命名
                </button>
                <button
                  type="button"
                  className="menu-item danger"
                  onClick={() => {
                    const node = contextMenu.node;
                    setContextMenu(null);
                    if (node) promptDelete(node);
                  }}
                >
                  删除
                </button>
              </>
            )}
          </div>
        </>
      )}

      {/* 设置弹窗、通用对话框与全局轻提示 */}
      {settingsOpen && (
        <SettingsModal
          config={config}
          workspace={workspace}
          onChange={updateConfig}
          onClose={() => setSettingsOpen(false)}
          onChooseWorkspace={() => {
            setSettingsOpen(false);
            void chooseWorkspace();
          }}
        />
      )}

      {dialog && (
        <Dialog
          dialog={dialog}
          onClose={() => {
            setDialog(null);
            externalPromptPathRef.current = null;
          }}
        />
      )}

      {toast && (
        <div className={`toast toast-${toast.kind}`} onClick={() => setToast(null)}>
          {toast.message}
        </div>
      )}
    </div>
  );
}
