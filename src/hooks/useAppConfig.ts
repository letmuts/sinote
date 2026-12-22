/**
 * 主程序配置 Hook。
 *
 * 默认配置值以及非法值兜底全部由 Rust 后端 `config_manager` 负责：
 * 前端启动时调用 `load_app_config` 获取完整配置，之后仅负责更新状态、
 * 防抖持久化到 `config.toml`，以及根据主题设置应用 `html[data-theme]`。
 */
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { invoke } from "@tauri-apps/api/core";
import { formatError } from "../lib/errors";
import type { AppConfig } from "../types";

type ShowToast = (message: string, kind?: "error" | "info") => void;

export interface AppConfigController {
  /** 已加载的配置；加载完成前或加载失败时为 null。 */
  config: AppConfig | null;
  /** 最新配置引用，供异步回调读取，避免闭包陈旧。 */
  configRef: RefObject<AppConfig | null>;
  /** 是否已完成首次配置加载（成功或失败都会置为 true）。 */
  configLoaded: boolean;
  /** 首次加载配置失败时的错误信息。 */
  configLoadError: string | null;
  /** 配置加载失败后重新向后端读取配置。 */
  reloadConfig: () => void;
  /** 局部更新配置状态，持久化由 Hook 内 effect 统一处理。 */
  updateConfig: (patch: Partial<AppConfig>) => void;
}

export function useAppConfig(showToast: ShowToast): AppConfigController {
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [configLoaded, setConfigLoaded] = useState(false);
  const [configLoadError, setConfigLoadError] = useState<string | null>(null);
  const configRef = useRef<AppConfig | null>(null);
  configRef.current = config;
  /** 配置加载请求序号，用于丢弃重复加载或组件卸载后的过期结果。 */
  const loadSeqRef = useRef(0);

  /**
   * 向后端读取主程序配置（后端会补齐默认值并执行校验）。
   * @param showLoading 是否在重试时先回到未加载状态以显示加载页。
   */
  const loadConfig = useCallback(async (showLoading: boolean) => {
    const seq = ++loadSeqRef.current;
    if (showLoading) {
      // 重试时清除旧错误并回到加载中状态，App 会据此显示加载页。
      setConfigLoadError(null);
      setConfigLoaded(false);
    }
    try {
      const loaded = await invoke<AppConfig>("load_app_config");
      if (seq !== loadSeqRef.current) return;
      configRef.current = loaded;
      setConfig(loaded);
      setConfigLoadError(null);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      console.error("加载主程序配置失败", err);
      setConfigLoadError(formatError(err));
    } finally {
      if (seq === loadSeqRef.current) setConfigLoaded(true);
    }
  }, []);

  // 启动时向后端读取主程序配置；清理时让在途请求失效（兼容 StrictMode 重复挂载）。
  useEffect(() => {
    void loadConfig(false);
    return () => {
      loadSeqRef.current += 1;
    };
  }, [loadConfig]);

  /** 重新加载配置（用于加载失败后的重试）。 */
  const reloadConfig = useCallback(() => {
    void loadConfig(true);
  }, [loadConfig]);

  /**
   * 局部更新配置；加载完成前忽略更新。
   * 所有字段均未变化时返回原对象，避免拖拽到边界或重复设置时无意义的重渲染与持久化防抖重置。
   */
  const updateConfig = useCallback((patch: Partial<AppConfig>) => {
    setConfig((prev) => {
      if (!prev) return prev;
      const keys = Object.keys(patch) as Array<keyof AppConfig>;
      if (keys.every((key) => prev[key] === patch[key])) return prev;
      return { ...prev, ...patch };
    });
  }, []);

  // 配置变化后防抖 300ms 写入程序数据目录 config.toml。
  useEffect(() => {
    if (!configLoaded || !config) return;
    const timer = window.setTimeout(() => {
      invoke("save_app_config", { config }).catch((err) => {
        const message = formatError(err);
        console.error("保存主程序配置失败", err);
        showToast(`保存主程序配置失败：${message}`);
      });
    }, 300);
    return () => window.clearTimeout(timer);
  }, [config, configLoaded, showToast]);

  // 根据主题设置解析实际明暗主题，并写入 html[data-theme] 驱动 CSS 变量。
  const theme = config?.theme;
  useEffect(() => {
    if (!theme) return;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const applyTheme = () => {
      const resolved = theme === "system" ? (media.matches ? "dark" : "light") : theme;
      document.documentElement.dataset.theme = resolved;
    };
    applyTheme();
    if (theme === "system") {
      media.addEventListener("change", applyTheme);
      return () => media.removeEventListener("change", applyTheme);
    }
    return undefined;
  }, [theme]);

  return { config, configRef, configLoaded, configLoadError, reloadConfig, updateConfig };
}
