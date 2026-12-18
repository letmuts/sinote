/**
 * 将 Tauri 命令抛出的未知错误统一转换为可展示的字符串。
 * Tauri 后端返回的错误通常是字符串，前端异常则可能是 Error 对象。
 */
export function formatError(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object" && "message" in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string") return message;
  }
  return String(error);
}
