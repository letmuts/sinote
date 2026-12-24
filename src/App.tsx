/**
 * Sinote 主应用组件（视图与交互编排层）。
 *
 * 业务状态与磁盘操作已拆分到自定义 Hook：
 * - `useAppConfig`：主程序配置加载、持久化与主题应用（默认值由 Rust 负责）；
 * - `useWorkspaceStore`：工作区会话、文件树、当前文档、保存、进度与文件操作；
 * - `useWorkspaceEvents`：监听后端细粒度目录事件，按需刷新文件树与检查外部修改；
 * - `useSearch`：搜索输入防抖与结果面板状态；
 * - `usePanelResize`：左右栏拖拽调宽；
 * - `useToast`：全局轻提示。
 *
 * App 自身只保留布局、菜单/弹窗开关、快捷键与各区域组件装配。
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import "./App.css";
import { ContextMenu, type ContextMenuState } from "./components/ContextMenu";
import { Dialog } from "./components/Dialog";
import { BlankTabView } from "./components/BlankTabView";
import { Editor } from "./components/Editor";
import { MarkdownPreview } from "./components/MarkdownPreview";
import { TabBar } from "./components/TabBar";
import { FileTree } from "./components/FileTree";
import { FileIcon, FolderPlusIcon, PlusIcon, RefreshIcon } from "./components/Icons";
import { Outline } from "./components/Outline";
import { SettingsModal } from "./components/SettingsModal";
import { StatusBar } from "./components/StatusBar";
import { TitleBar, type FileAction } from "./components/TitleBar";
import { WelcomeScreen } from "./components/WelcomeScreen";
import { useAppConfig } from "./hooks/useAppConfig";
import { usePanelResize } from "./hooks/usePanelResize";
import { useSearch } from "./hooks/useSearch";
import { useToast } from "./hooks/useToast";
import { useWorkspaceEvents } from "./hooks/useWorkspaceEvents";
import { useWorkspaceStore } from "./hooks/useWorkspaceStore";
import { basename, relativeDisplay } from "./lib/path";
import type { MarkdownActions, MarkdownRenderContext } from "./lib/markdown/context";
import { applySearchHighlight } from "./lib/searchHighlight";
import type { SearchHit, TreeNode } from "./types";

export default function App() {
  // ---------- 基础 Hook：轻提示、主程序配置、工作区/文档状态 ----------
  const { toast, showToast, dismissToast } = useToast();
  const { config, configRef, configLoaded, configLoadError, reloadConfig, updateConfig } =
    useAppConfig(showToast);

  const {
    workspace,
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
    currentPath,
    currentPathRef,
    content,
    saveStatus,
    loadingFile,
    saveCurrent,
    openFile,
    tabs,
    activeTabId,
    activeTab,
    activateTab,
    addBlankTab,
    closeTab,
    editorMode,
    handleEditorModeChange,
    outline,
    previewHtml,
    wordCount,
    activeHeadingId,
    editorRef,
    previewRef,
    dialog,
    closeDialog,
    checkExternalChange,
    handleContentChange,
    handleCursorLine,
    handlePreviewScroll,
    handleOutlineSelect,
    handleToggleTask,
    handleOpenWiki,
    getActiveDirectory,
    promptNewNote,
    promptNewFolder,
    promptRename,
    promptDelete,
  } = useWorkspaceStore({ config, configLoaded, configRef, updateConfig, showToast });

  const markdownActions = useMemo<MarkdownActions>(
    () => ({
      toggleTask: handleToggleTask,
      openWiki: (page, heading) => {
        void handleOpenWiki(page, heading);
      },
      openUrl: (href) => {
        void openUrl(href).catch((err) => showToast(`无法打开链接：${String(err)}`));
      },
    }),
    [handleOpenWiki, handleToggleTask, showToast],
  );
  const markdownContext = useMemo<MarkdownRenderContext>(
    () => ({
      workspace,
      documentPath: currentPath,
      renderId: "preview",
      theme: config?.theme,
    }),
    [workspace, currentPath, config?.theme],
  );

  // 点击搜索结果：打开对应文件并跳转到命中行；正文命中时在编辑器中选中命中文本。
  const handleSelectHit = useCallback(
    (hit: SearchHit, query: string) => {
      void openFile(hit.path, hit.line, hit.kind === "content" ? query : null);
    },
    [openFile],
  );

  const {
    query: searchQuery,
    setQuery: setSearchQuery,
    hits: searchHits,
    searching,
    open: searchOpen,
    setOpen: setSearchOpen,
    inputRef: searchInputRef,
    selectHit,
    handleKeyDown: handleSearchKeyDown,
  } = useSearch({ workspace, workspaceSession, onSelectHit: handleSelectHit });

  // 搜索框非空时，在预览区（渲染后的 Markdown 页面）黄色高亮匹配文字。
  useEffect(() => {
    const container = previewRef.current;
    if (!container) return;
    applySearchHighlight(container, searchQuery);
  }, [previewHtml, searchQuery, editorMode, previewRef]);

  const startResize = usePanelResize({ configRef, updateConfig });

  // 后端文件系统事件：结构性变化才刷新文件树，当前文件变更时检查外部修改。
  // 监听器在应用挂载时立即注册，早于后端 watcher 启动。
  useWorkspaceEvents({
    currentPathRef,
    onTreeRefresh: refreshTree,
    onCheckExternalChange: checkExternalChange,
  });

  // ---------- 仅属于视图层的浮层状态 ----------
  const [fileMenuOpen, setFileMenuOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);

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
          setSettingsOpen(false);
          void chooseWorkspace();
          break;
      }
    },
    [chooseWorkspace, getActiveDirectory, promptNewFolder, promptNewNote, refreshTree, saveCurrent],
  );

  // 全局快捷键：Ctrl/Cmd+S 保存、Ctrl/Cmd+K 聚焦搜索、Ctrl/Cmd+N 新建笔记。
  useEffect(() => {
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      const mod = event.ctrlKey || event.metaKey;
      const key = event.key.toLowerCase();
      if (mod && key === "s") {
        event.preventDefault();
        if (workspace) void saveCurrent();
      } else if (mod && key === "k") {
        event.preventDefault();
        if (workspace) {
          searchInputRef.current?.focus();
          setSearchOpen(true);
        }
      } else if (mod && key === "n") {
        event.preventDefault();
        if (workspace && !dialog && !settingsOpen) {
          promptNewNote(getActiveDirectory());
        }
      } else if (event.key === "Escape") {
        setFileMenuOpen(false);
        setContextMenu(null);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    dialog,
    getActiveDirectory,
    promptNewNote,
    saveCurrent,
    searchInputRef,
    setSearchOpen,
    settingsOpen,
    workspace,
  ]);

  /** 文件树右键菜单：限制在可视区域内，避免菜单超出窗口。 */
  const handleTreeContextMenu = useCallback(
    (event: ReactMouseEvent, node: TreeNode | null) => {
      event.preventDefault();
      const x = Math.min(event.clientX, window.innerWidth - 190);
      const y = Math.min(event.clientY, window.innerHeight - 220);
      setContextMenu({ x: Math.max(8, x), y: Math.max(8, y), node });
    },
    [],
  );

  // ---------- 加载中 / 欢迎页 ----------
  // 主程序配置尚未加载完成，或正在恢复上次工作区时保持加载页，
  // 避免在恢复完成前闪现欢迎页及出现并发选择工作区的竞态。
  if (!configLoaded || restoringWorkspace) {
    return (
      <WelcomeScreen
        loading
        notice={null}
        selecting={false}
        onChooseWorkspace={() => undefined}
        toast={toast}
        onDismissToast={dismissToast}
      />
    );
  }

  // 主程序配置加载失败：展示错误与重试入口，不提供选择工作区入口，
  // 避免在缺少配置对象时无法完成工作区切换而产生死路。
  if (!config) {
    return (
      <WelcomeScreen
        loading={false}
        notice={`加载配置失败：${configLoadError ?? "未知错误"}`}
        selecting={false}
        onChooseWorkspace={() => undefined}
        onRetry={reloadConfig}
        toast={toast}
        onDismissToast={dismissToast}
      />
    );
  }

  // 尚未选择有效工作区（首次启动或上次工作区失效）时显示欢迎页。
  if (!workspace) {
    return (
      <WelcomeScreen
        loading={false}
        notice={workspaceNotice}
        selecting={selectingWorkspace}
        onChooseWorkspace={() => void chooseWorkspace()}
        toast={toast}
        onDismissToast={dismissToast}
      />
    );
  }

  // ---------- 布局派生展示数据 ----------
  const workspaceName = basename(workspace);
  const currentRelPath = currentPath ? relativeDisplay(workspace, currentPath) : "";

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
        onSelectHit={selectHit}
        fileMenuOpen={fileMenuOpen}
        onToggleFileMenu={() => setFileMenuOpen((prev) => !prev)}
        onCloseFileMenu={() => setFileMenuOpen(false)}
        onFileAction={handleFileAction}
        onOpenSettings={() => setSettingsOpen(true)}
      />

      {/* 顶部多标签栏：左侧标签页与新建按钮，右侧预留空位并放置文件视图切换开关 */}
      <TabBar
        tabs={tabs}
        activeTabId={activeTabId}
        onActivateTab={(tabId) => void activateTab(tabId)}
        onCloseTab={(tabId) => void closeTab(tabId)}
        onAddTab={() => void addBlankTab()}
        editorMode={editorMode}
        onModeChange={handleEditorModeChange}
        showModeSwitch={!!currentPath}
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

        {/* 中间栏：根据当前标签页显示编辑器/预览、空白标签页或空状态引导 */}
        <section className="panel editor-panel">
          {currentPath ? (
            /* 根据当前文件绑定的编辑模式渲染编辑区、分栏分隔线与预览区 */
            <div className={`editor-body mode-${editorMode}`}>
              {loadingFile && <div className="editor-loading">正在打开…</div>}
              {editorMode !== "preview" && (
                <div className="editor-pane">
                  <Editor
                    ref={editorRef}
                    value={content}
                    livePreview={editorMode === "live"}
                    showLineNumbers={config.showLineNumbers}
                    workspace={workspace}
                    documentPath={currentPath}
                    theme={config.theme}
                    initialLine={workspaceConfig?.readingProgress[currentPath] ?? 1}
                    onChange={handleContentChange}
                    onCursorLine={handleCursorLine}
                    onImageError={(message) => showToast(message, "error")}
                    onOpenWiki={(page, heading) => {
                      void handleOpenWiki(page, heading);
                    }}
                  />
                </div>
              )}
              {editorMode === "split" && <div className="editor-split-divider" />}
              {(editorMode === "split" || editorMode === "preview") && (
                <div
                  className="preview-pane preview-scroll"
                  ref={previewRef}
                  onScroll={handlePreviewScroll}
                >
                  {content.trim() ? (
                    <MarkdownPreview
                      className="markdown-body"
                      html={previewHtml}
                      context={markdownContext}
                      actions={markdownActions}
                    />
                  ) : (
                    <div className="preview-placeholder">空白笔记</div>
                  )}
                </div>
              )}
            </div>
          ) : activeTab && activeTab.path === null ? (
            <BlankTabView
              onSwitchWorkspace={() => void chooseWorkspace()}
              onNewFolder={() => promptNewFolder(workspace)}
              onNewNote={() => promptNewNote(workspace, true)}
            />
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
                onClick={() => promptNewNote(getActiveDirectory())}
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

      {/* 底部状态栏：保存状态、路径与字数 */}
      <StatusBar
        currentPath={currentPath}
        currentRelPath={currentRelPath}
        workspace={workspace}
        saveStatus={saveStatus}
        wordCount={wordCount}
      />

      {/* 文件树右键菜单 */}
      {contextMenu && (
        <ContextMenu
          state={contextMenu}
          onClose={() => setContextMenu(null)}
          onNewNote={promptNewNote}
          onNewFolder={promptNewFolder}
          onRefresh={() => void refreshTree()}
          onOpenFile={(path) => void openFile(path)}
          onRename={promptRename}
          onDelete={promptDelete}
          workspace={workspace}
        />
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

      {dialog && <Dialog dialog={dialog} onClose={closeDialog} />}

      {toast && (
        <div className={`toast toast-${toast.kind}`} onClick={dismissToast}>
          {toast.message}
        </div>
      )}
    </div>
  );
}
