/**
 * 通用弹窗组件，统一处理三种交互：
 * - prompt：输入名称（新建、重命名）
 * - confirm：危险操作二次确认（删除）
 * - alert：错误提示
 */
import { useEffect, useState, type FormEvent } from "react";
import { formatError } from "../lib/errors";

/** 弹窗状态定义，由 App 通过 setDialog 控制打开与关闭。 */
export type DialogState =
  | {
      kind: "prompt";
      title: string;
      label?: string;
      placeholder?: string;
      initialValue?: string;
      confirmText?: string;
      onSubmit: (value: string) => Promise<void>;
    }
  | {
      kind: "confirm";
      title: string;
      message: string;
      confirmText?: string;
      danger?: boolean;
      onConfirm: () => Promise<void>;
    }
  | {
      kind: "alert";
      title: string;
      message: string;
    };

interface DialogProps {
  dialog: DialogState;
  onClose: () => void;
}

export function Dialog({ dialog, onClose }: DialogProps) {
  // 输入框内容、提交中状态与表单错误提示。
  const [value, setValue] = useState(dialog.kind === "prompt" ? (dialog.initialValue ?? "") : "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 支持按 Esc 关闭弹窗；提交过程中禁用关闭。
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [busy, onClose]);

  // 提交输入内容：成功后关闭弹窗，失败则在弹窗内展示后端返回的错误。
  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (dialog.kind !== "prompt") return;
    if (value.trim() === "") {
      setError("名称不能为空");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await dialog.onSubmit(value.trim());
      onClose();
    } catch (err) {
      setError(formatError(err));
      setBusy(false);
    }
  };

  // 执行确认操作（如删除），异常时保留弹窗并提示原因。
  const handleConfirm = async () => {
    if (dialog.kind !== "confirm") return;
    setBusy(true);
    setError(null);
    try {
      await dialog.onConfirm();
      onClose();
    } catch (err) {
      setError(formatError(err));
      setBusy(false);
    }
  };

  return (
    // 点击遮罩空白处关闭弹窗。
    <div
      className="modal-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <div className="modal-panel dialog-panel" role="dialog" aria-modal="true" aria-label={dialog.title}>
        <div className="modal-title">{dialog.title}</div>

        {dialog.kind === "prompt" && (
          <form onSubmit={handleSubmit}>
            {dialog.label && <label className="form-label">{dialog.label}</label>}
            <input
              className="text-input"
              type="text"
              autoFocus
              value={value}
              placeholder={dialog.placeholder}
              onChange={(event) => {
                setValue(event.target.value);
                if (error) setError(null);
              }}
              disabled={busy}
              spellCheck={false}
            />
            {error && <div className="form-error">{error}</div>}
            <div className="modal-actions">
              <button type="button" className="btn btn-ghost" onClick={onClose} disabled={busy}>
                取消
              </button>
              <button type="submit" className="btn btn-primary" disabled={busy}>
                {busy ? "处理中…" : (dialog.confirmText ?? "确定")}
              </button>
            </div>
          </form>
        )}

        {dialog.kind === "confirm" && (
          <>
            <p className="dialog-message">{dialog.message}</p>
            {error && <div className="form-error">{error}</div>}
            <div className="modal-actions">
              <button type="button" className="btn btn-ghost" onClick={onClose} disabled={busy}>
                取消
              </button>
              <button
                type="button"
                className={`btn ${dialog.danger ? "btn-danger" : "btn-primary"}`}
                onClick={handleConfirm}
                disabled={busy}
              >
                {busy ? "处理中…" : (dialog.confirmText ?? "确定")}
              </button>
            </div>
          </>
        )}

        {dialog.kind === "alert" && (
          <>
            <p className="dialog-message">{dialog.message}</p>
            <div className="modal-actions">
              <button type="button" className="btn btn-primary" autoFocus onClick={onClose}>
                知道了
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
