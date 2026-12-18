/**
 * 设置弹窗组件。
 * 修改设置项时直接回调父组件更新配置，配置会自动持久化到本地。
 */
import { useEffect, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import type { AppConfig, EditorMode, Theme } from "../types";
import { CloseIcon } from "./Icons";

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

/** 读取 Tauri 应用版本号，失败时回退到当前发布版本。 */
function useAppVersion(): string {
  const [version, setVersion] = useState("0.1.3");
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

export function SettingsModal({
  config,
  workspace,
  onChange,
  onClose,
  onChooseWorkspace,
}: SettingsModalProps) {
  const appVersion = useAppVersion();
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

        <div className="settings-body">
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
              <div className="settings-hint">中间栏默认的显示方式</div>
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
