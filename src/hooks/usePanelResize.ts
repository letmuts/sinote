/**
 * 左右栏宽度拖拽调整 Hook。
 *
 * 拖拽分隔条时直接更新主程序配置中的 leftWidth / rightWidth，
 * 宽度变化会由配置 Hook 自动防抖持久化到 config.toml。
 */
import { useCallback, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import type { AppConfig } from "../types";

interface ResizeOptions {
  configRef: RefObject<AppConfig | null>;
  updateConfig: (patch: Partial<AppConfig>) => void;
}

export function usePanelResize({ configRef, updateConfig }: ResizeOptions) {
  return useCallback(
    (side: "left" | "right", event: ReactPointerEvent<HTMLDivElement>) => {
      const config = configRef.current;
      if (!config) return;
      event.preventDefault();
      const startX = event.clientX;
      const startWidth = side === "left" ? config.leftWidth : config.rightWidth;

      // 拖拽过程中通过全局 pointermove 更新宽度，并限制最小/最大宽度。
      // 宽度未变化（如拖到边界后继续移动）时，updateConfig 会保持原配置对象，避免多余渲染。
      const onMove = (moveEvent: PointerEvent) => {
        const delta = moveEvent.clientX - startX;
        if (side === "left") {
          const width = Math.min(440, Math.max(160, startWidth + delta));
          updateConfig({ leftWidth: width });
        } else {
          const width = Math.min(380, Math.max(140, startWidth - delta));
          updateConfig({ rightWidth: width });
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
    [configRef, updateConfig],
  );
}
