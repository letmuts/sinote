/**
 * 路径处理工具。
 *
 * 前端所有跨平台路径比较与展示统一使用本模块，避免各组件各自处理
 * Windows 反斜杠、末尾斜杠和目录包含关系时出现不一致。
 */

/** 将路径中的反斜杠统一为正斜杠，便于跨平台比较。 */
export function normalizeSlashes(path: string): string {
  return path.replace(/\\/g, "/");
}

/** 去除路径末尾的斜杠。 */
export function trimTrailingSlashes(path: string): string {
  return path.replace(/[\\/]+$/, "");
}

/**
 * 判断 child 是否等于 parent 或位于 parent 目录内部。
 * 用于匹配“变更路径是否影响当前文件”以及文件重命名后的路径迁移。
 */
export function isSameOrInside(parent: string, child: string): boolean {
  const p = trimTrailingSlashes(normalizeSlashes(parent));
  const c = normalizeSlashes(child);
  return c === p || c.startsWith(`${p}/`);
}

/** 获取路径最后一段（文件或文件夹名称）。 */
export function basename(path: string): string {
  const normalized = trimTrailingSlashes(normalizeSlashes(path));
  const index = normalized.lastIndexOf("/");
  return index >= 0 ? normalized.slice(index + 1) : normalized;
}

/** 获取路径所在的父目录；保留原始分隔符。 */
export function dirname(path: string): string {
  const index = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/"));
  return index > 0 ? path.slice(0, index) : path;
}

/** 将绝对路径转换为相对工作区的展示路径。 */
export function relativeDisplay(workspace: string, path: string): string {
  const ws = trimTrailingSlashes(normalizeSlashes(workspace));
  const target = normalizeSlashes(path);
  return target.startsWith(`${ws}/`) ? target.slice(ws.length + 1) : basename(path);
}

/** 判断路径使用的分隔符风格：包含反斜杠时按 Windows 风格拼接。 */
export function pathSeparator(path: string): string {
  return path.includes("\\") ? "\\" : "/";
}

/** 按父路径的分隔符风格拼接子路径，并避免出现重复分隔符。 */
export function joinPath(parent: string, child: string): string {
  const trimmedParent = trimTrailingSlashes(parent);
  const trimmedChild = child.replace(/^[\\/]+/, "");
  return `${trimmedParent}${pathSeparator(parent)}${trimmedChild}`;
}
