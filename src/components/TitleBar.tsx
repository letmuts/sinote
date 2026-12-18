/**
 * 顶部栏组件。
 * 按开发书要求只显示：Sinote 品牌名、“文件”按钮、“设置”按钮与搜索栏。
 */
import type { KeyboardEvent, RefObject } from "react";
import type { SearchHit } from "../types";
import { SearchIcon } from "./Icons";

/** “文件”下拉菜单可触发的动作类型。 */
export type FileAction =
  | "new-note"
  | "new-folder"
  | "save"
  | "refresh"
  | "open-workspace";

/** 顶部栏接收的全部状态与回调。 */
interface TitleBarProps {
  searchQuery: string;
  onSearchQueryChange: (value: string) => void;
  searchInputRef: RefObject<HTMLInputElement | null>;
  searchHits: SearchHit[];
  searching: boolean;
  searchOpen: boolean;
  onSearchFocus: () => void;
  onSearchBlur: () => void;
  onSearchKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void;
  onSelectHit: (hit: SearchHit) => void;
  fileMenuOpen: boolean;
  onToggleFileMenu: () => void;
  onCloseFileMenu: () => void;
  onFileAction: (action: FileAction) => void;
  onOpenSettings: () => void;
}

/** “文件”菜单项定义；separator 表示分隔线。 */
const FILE_MENU_ITEMS: Array<
  | { type: "item"; action: FileAction; label: string; shortcut?: string }
  | { type: "separator" }
> = [
  { type: "item", action: "new-note", label: "新建笔记", shortcut: "Ctrl+N" },
  { type: "item", action: "new-folder", label: "新建文件夹" },
  { type: "separator" },
  { type: "item", action: "save", label: "保存", shortcut: "Ctrl+S" },
  { type: "item", action: "refresh", label: "刷新文件树" },
  { type: "separator" },
  { type: "item", action: "open-workspace", label: "打开工作区…" },
];

export function TitleBar({
  searchQuery,
  onSearchQueryChange,
  searchInputRef,
  searchHits,
  searching,
  searchOpen,
  onSearchFocus,
  onSearchBlur,
  onSearchKeyDown,
  onSelectHit,
  fileMenuOpen,
  onToggleFileMenu,
  onCloseFileMenu,
  onFileAction,
  onOpenSettings,
}: TitleBarProps) {
  return (
    <header className="titlebar">
      <div className="brand">Sinote</div>

      {/* 文件菜单：点击外部遮罩关闭，菜单项回调交给 App 处理 */}
      <div className="titlebar-menu">
        <button
          type="button"
          className={`topbar-button ${fileMenuOpen ? "active" : ""}`}
          onClick={onToggleFileMenu}
        >
          文件
        </button>
        {fileMenuOpen && (
          <>
            <div className="menu-backdrop" onClick={onCloseFileMenu} />
            <div className="dropdown-menu file-menu" role="menu">
              {FILE_MENU_ITEMS.map((item, index) =>
                item.type === "separator" ? (
                  <div key={`sep-${index}`} className="menu-separator" />
                ) : (
                  <button
                    key={item.action}
                    type="button"
                    className="menu-item"
                    role="menuitem"
                    onClick={() => {
                      onCloseFileMenu();
                      onFileAction(item.action);
                    }}
                  >
                    <span>{item.label}</span>
                    {item.shortcut && <span className="menu-shortcut">{item.shortcut}</span>}
                  </button>
                ),
              )}
            </div>
          </>
        )}
      </div>

      <button type="button" className="topbar-button" onClick={onOpenSettings}>
        设置
      </button>

      {/* 搜索栏：输入防抖与搜索结果状态由 App 管理 */}
      <div className="search-box">
        <span className="search-icon">
          <SearchIcon />
        </span>
        <input
          ref={searchInputRef}
          className="search-input"
          type="text"
          placeholder="搜索笔记…"
          value={searchQuery}
          onChange={(event) => onSearchQueryChange(event.target.value)}
          onFocus={onSearchFocus}
          onBlur={onSearchBlur}
          onKeyDown={onSearchKeyDown}
          spellCheck={false}
        />
        {/* 有内容时显示清空按钮 */}
        {searchQuery && (
          <button
            type="button"
            className="search-clear"
            aria-label="清空搜索"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              onSearchQueryChange("");
              searchInputRef.current?.focus();
            }}
          >
            ×
          </button>
        )}

        {/* 搜索结果下拉面板：点击结果打开文件并跳转到命中行 */}
        {searchOpen && searchQuery.trim() !== "" && (
          <div className="search-results" onMouseDown={(event) => event.preventDefault()}>
            <div className="search-results-header">
              {searching
                ? "搜索中…"
                : searchHits.length > 0
                  ? `找到 ${searchHits.length} 条结果`
                  : "未找到匹配结果"}
            </div>
            {!searching && searchHits.length > 0 && (
              <div className="search-results-list">
                {searchHits.map((hit, index) => (
                  <button
                    key={`${hit.path}-${hit.line ?? "file"}-${index}`}
                    type="button"
                    className="search-hit"
                    onClick={() => onSelectHit(hit)}
                  >
                    <div className="search-hit-meta">
                      <span className="search-hit-kind">
                        {hit.kind === "file" ? "文件名" : `第 ${hit.line ?? 1} 行`}
                      </span>
                      <span className="search-hit-path">{hit.relPath}</span>
                    </div>
                    <div className="search-hit-snippet">{hit.snippet}</div>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </header>
  );
}
