/**
 * 首次启动 / 工作区失效时的欢迎页组件。
 * 负责展示加载中状态、工作区错误提示以及选择工作区入口。
 */
import type { ToastState } from "../hooks/useToast";

interface WelcomeScreenProps {
  /** 是否仍在加载主程序配置。 */
  loading: boolean;
  /** 工作区失效或配置加载失败时的提示信息。 */
  notice: string | null;
  /** 是否正在等待系统文件夹选择框返回。 */
  selecting: boolean;
  onChooseWorkspace: () => void;
  /** 主程序配置加载失败时的重试入口；传入后按钮改为“重试加载配置”。 */
  onRetry?: () => void;
  toast: ToastState | null;
  onDismissToast: () => void;
}

export function WelcomeScreen({
  loading,
  notice,
  selecting,
  onChooseWorkspace,
  onRetry,
  toast,
  onDismissToast,
}: WelcomeScreenProps) {
  if (loading) {
    return (
      <div className="welcome-screen">
        <div className="welcome-loading">正在加载 Sinote…</div>
      </div>
    );
  }

  return (
    <div className="welcome-screen">
      <div className="welcome-card">
        <div className="welcome-brand">Sinote</div>
        <p className="welcome-subtitle">轻量、纯净的本地 Markdown 笔记</p>
        {notice && <div className="welcome-notice">{notice}</div>}
        {onRetry ? (
          <button
            type="button"
            className="btn btn-primary btn-large"
            onClick={onRetry}
          >
            重试加载配置
          </button>
        ) : (
          <button
            type="button"
            className="btn btn-primary btn-large"
            onClick={onChooseWorkspace}
            disabled={selecting}
          >
            {selecting ? "正在打开…" : "选择工作区文件夹"}
          </button>
        )}
        <p className="welcome-hint">
          {onRetry
            ? "无法读取主程序配置，请重试加载。"
            : "选择一个本地文件夹作为工作区，所有笔记将以 .md 文件保存在其中。"}
        </p>
      </div>
      {toast && (
        <div className={`toast toast-${toast.kind}`} onClick={onDismissToast}>
          {toast.message}
        </div>
      )}
    </div>
  );
}
