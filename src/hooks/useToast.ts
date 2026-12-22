/**
 * 全局轻提示（Toast）状态管理。
 * 提示显示后 5 秒自动消失，点击提示本身可立即关闭。
 */
import { useCallback, useEffect, useState } from "react";

export interface ToastState {
  message: string;
  kind: "error" | "info";
}

export function useToast() {
  const [toast, setToast] = useState<ToastState | null>(null);

  /** 显示一条轻提示，默认作为错误提示展示。 */
  const showToast = useCallback(
    (message: string, kind: "error" | "info" = "error") => {
      setToast({ message, kind });
    },
    [],
  );

  /** 手动关闭当前轻提示。 */
  const dismissToast = useCallback(() => setToast(null), []);

  // 每次出现新提示后重新计时 5 秒自动关闭。
  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 5000);
    return () => window.clearTimeout(timer);
  }, [toast]);

  return { toast, showToast, dismissToast };
}
