/**
 * 设置弹窗组件。
 * 修改设置项时直接回调父组件更新配置，配置会自动持久化到本地。
 * 包含“常规”与“关于”两个页面，关于页内容由 `public/about.md` 渲染。
 */
import { useEffect, useMemo, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { openUrl } from "@tauri-apps/plugin-opener";
import type { AppConfig, EditorMode, Theme } from "../types";
import type { MarkdownActions, MarkdownRenderContext } from "../lib/markdown/context";
import { renderMarkdown } from "../lib/markdown";
import { CloseIcon } from "./Icons";
import { MarkdownPreview } from "./MarkdownPreview";

interface SettingsModalProps {
  /** 当前应用配置。 */
  config: AppConfig;
  /** 当前工作区路径，用于展示与切换。 */
  workspace: string | null;
  /** 更新部分配置字段。 */
  onChange: (patch: Partial<AppConfig>) => void;
  onClose: () => void;
  onChooseWorkspace: () => void;
}

/** 设置面板页面标识。 */
type SettingsPage = "general" | "about";

/** 读取 Tauri 应用版本号，失败时回退到当前发布版本。 */
function useAppVersion(): string {
  const [version, setVersion] = useState("0.1.5");
  useEffect(() => {
    let cancelled = false;
    getVersion()
      .then((value) => {
        if (!cancelled && value) setVersion(value);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);
  return version;
}

/** 主题选项定义。 */
const THEMES: Array<{ value: Theme; label: string }> = [
  { value: "light", label: "浅色" },
  { value: "dark", label: "深色" },
  { value: "system", label: "跟随系统" },
];

/** 中间栏显示模式选项定义。 */
const MODES: Array<{ value: EditorMode; label: string }> = [
  { value: "edit", label: "编辑" },
  { value: "live", label: "实时" },
  { value: "split", label: "分栏" },
  { value: "preview", label: "预览" },
];

/** 设置页左侧导航项定义。 */
const PAGES: Array<{ value: SettingsPage; label: string }> = [
  { value: "general", label: "常规" },
  { value: "about", label: "关于" },
];

export function SettingsModal({
  config,
  workspace,
  onChange,
  onClose,
  onChooseWorkspace,
}: SettingsModalProps) {
  const appVersion = useAppVersion();
  const [page, setPage] = useState<SettingsPage>("general");
  // 关于页 Markdown 源文、加载状态与错误信息。
  const [aboutSource, setAboutSource] = useState<string | null>(null);
  const [aboutLoading, setAboutLoading] = useState(false);
  const [aboutError, setAboutError] = useState<string | null>(null);

  // 按 Esc 关闭设置面板。
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  // 切换到“关于”页时从 public/about.md 读取内容（禁用缓存，便于修改后刷新）。
  useEffect(() => {
    if (page !== "about") return;
    let cancelled = false;
    setAboutLoading(true);
    setAboutError(null);
    fetch(`${import.meta.env.BASE_URL}about.md`, { cache: "no-store" })
      .then((response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.text();
      })
      .then((text) => {
        if (cancelled) return;
        setAboutSource(text);
        setAboutLoading(false);
      })
      .catch((error) => {
        if (cancelled) return;
        setAboutError(error instanceof Error ? error.message : String(error));
        setAboutLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [page]);

  // 支持在 about.md 中使用 {{version}} 占位符显示当前应用版本号。
  const aboutHtml = useMemo(() => {
    if (!aboutSource) return "";
    const source = aboutSource.replace(/\{\{\s*version\s*\}\}/g, appVersion);
    return renderMarkdown(source, { renderId: "about", theme: config.theme });
  }, [aboutSource, appVersion, config.theme]);

  const aboutContext = useMemo<MarkdownRenderContext>(
    () => ({ renderId: "about", theme: config.theme }),
    [config.theme],
  );

  const aboutActions = useMemo<MarkdownActions>(
    () => ({
      openUrl: (href) => {
        void openUrl(href).catch((error) => {
          console.error("打开链接失败", error);
        });
      },
    }),
    [],
  );

  return (
    <div
      className="modal-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="modal-panel settings-panel" role="dialog" aria-modal="true" aria-label="设置">
        <div className="settings-header">
          <div className="modal-title">设置</div>
          <button type="button" className="icon-button" aria-label="关闭设置" onClick={onClose}>
            <CloseIcon size={16} />
          </button>
        </div>

        <div className="settings-layout">
          {/* 左侧页面导航 */}
          <nav className="settings-nav" role="tablist" aria-label="设置页面">
            {PAGES.map((item) => (
              <button
                key={item.value}
                type="button"
                role="tab"
                aria-selected={page === item.value}
                className={`settings-nav-item ${page === item.value ? "active" : ""}`}
                onClick={() => setPage(item.value)}
              >
                {item.label}
              </button>
            ))}
          </nav>

          <div className="settings-content">
            {page === "general" && (
              <div className="settings-body" role="tabpanel" aria-label="常规">
                {/* 外观主题选择 */}
                <div className="settings-row">
                  <div className="settings-label">
                    <div>外观主题</div>
                    <div className="settings-hint">选择浅色、深色或跟随系统</div>
                  </div>
                  <div className="segmented-control">
                    {THEMES.map((theme) => (
                      <button
                        key={theme.value}
                        type="button"
                        className={`segment ${config.theme === theme.value ? "active" : ""}`}
                        onClick={() => onChange({ theme: theme.value })}
                      >
                        {theme.label}
                      </button>
                    ))}
                  </div>
                </div>

                {/* 中间栏编辑模式选择 */}
                <div className="settings-row">
                  <div className="settings-label">
                    <div>编辑模式</div>
                    <div className="settings-hint">新打开文件的默认视图模式（每个文件可独立切换并记住）</div>
                  </div>
                  <div className="segmented-control">
                    {MODES.map((mode) => (
                      <button
                        key={mode.value}
                        type="button"
                        className={`segment ${config.editorMode === mode.value ? "active" : ""}`}
                        onClick={() => onChange({ editorMode: mode.value })}
                      >
                        {mode.label}
                      </button>
                    ))}
                  </div>
                </div>

                {/* 编辑器字号调节 */}
                <div className="settings-row">
                  <div className="settings-label">
                    <div>编辑器字号</div>
                    <div className="settings-hint">当前 {config.fontSize}px</div>
                  </div>
                  <div className="range-control">
                    <input
                      type="range"
                      min={12}
                      max={24}
                      step={1}
                      value={config.fontSize}
                      onChange={(event) => onChange({ fontSize: Number(event.target.value) })}
                    />
                    <span className="range-value">{config.fontSize}px</span>
                  </div>
                </div>

                {/* 自动保存开关 */}
                <div className="settings-row">
                  <div className="settings-label">
                    <div>自动保存</div>
                    <div className="settings-hint">停止输入约 0.5 秒后自动写入文件</div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={config.autoSave}
                    className={`toggle ${config.autoSave ? "on" : ""}`}
                    onClick={() => onChange({ autoSave: !config.autoSave })}
                  >
                    <span className="toggle-thumb" />
                  </button>
                </div>

                {/* 行号显示开关 */}
                <div className="settings-row">
                  <div className="settings-label">
                    <div>显示行号</div>
                    <div className="settings-hint">在编辑区和实时模式中显示行号</div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={config.showLineNumbers}
                    className={`toggle ${config.showLineNumbers ? "on" : ""}`}
                    onClick={() => onChange({ showLineNumbers: !config.showLineNumbers })}
                  >
                    <span className="toggle-thumb" />
                  </button>
                </div>

                {/* 当前工作区展示与切换入口 */}
                <div className="settings-row workspace-row">
                  <div className="settings-label workspace-label">
                    <div>当前工作区</div>
                    <div className="settings-hint workspace-path" title={workspace ?? ""}>
                      {workspace ?? "未选择"}
                    </div>
                  </div>
                  <button type="button" className="btn btn-ghost" onClick={onChooseWorkspace}>
                    切换工作区…
                  </button>
                </div>
              </div>
            )}

            {page === "about" && (
              <div className="settings-about" role="tabpanel" aria-label="关于">
                {aboutLoading ? (
                  <div className="settings-about-status">正在加载关于信息…</div>
                ) : aboutError ? (
                  <div className="settings-about-status settings-about-error">
                    无法加载关于页内容：{aboutError}
                  </div>
                ) : (
                  <MarkdownPreview
                    className="markdown-body settings-about-body"
                    html={aboutHtml}
                    context={aboutContext}
                    actions={aboutActions}
                  />
                )}
              </div>
            )}
          </div>
        </div>

        <div className="settings-footer">
          <span className="settings-version">Sinote {appVersion}</span>
          <button type="button" className="btn btn-primary" onClick={onClose}>
            完成
          </button>
        </div>
      </div>
    </div>
  );
}
