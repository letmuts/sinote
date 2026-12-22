/**
 * 图片地址解析与缓存。
 *
 * 支持：
 * - http(s) 远程图片；
 * - data:image 内嵌图片（带大小限制）；
 * - 工作区本地图片：使用 Tauri asset protocol（convertFileSrc）访问，不转 Base64，
 *   支持相对当前笔记的路径、以 `/` 开头的相对工作区根路径，以及工作区内的绝对路径。
 */
import { convertFileSrc, isTauri } from "@tauri-apps/api/core";
import {
  dirname,
  isSameOrInside,
  normalizeSlashes,
  pathSeparator,
  trimTrailingSlashes,
} from "./path";

export interface ImageContext {
  /** 当前工作区根目录。 */
  workspace?: string | null;
  /** 当前笔记的绝对路径，用于解析相对图片路径。 */
  documentPath?: string | null;
}

export type ImageSourceError =
  | "too-large"
  | "unsupported"
  | "unresolved"
  | "outside-workspace";

export type ImageSourceResult =
  | { status: "ok"; src: string; local: boolean }
  | { status: "error"; reason: ImageSourceError };

/** 内嵌 Base64 图片允许的最大字符数（约 2MB 文本），超过则回退占位提示。 */
export const MAX_EMBEDDED_IMAGE_CHARS = 2 * 1024 * 1024;

/** 本地图片解析结果缓存条目上限，防止频繁切换文档时无限增长。 */
const MAX_RESOLVED_CACHE_ENTRIES = 500;
const resolvedCache = new Map<string, ImageSourceResult>();

/** 图片加载失败提示文案。 */
export function imageErrorText(reason: ImageSourceError): string {
  switch (reason) {
    case "too-large":
      return "图片过大（Base64 超过限制）";
    case "unsupported":
      return "不支持的图片地址";
    case "outside-workspace":
      return "图片不在当前工作区内";
    case "unresolved":
    default:
      return "图片无法加载";
  }
}

/** 安全地解码 URL 中的百分号编码（解码失败时返回原字符串）。 */
function safeDecode(value: string): string {
  if (!value.includes("%")) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** 将相对路径按 base 目录解析为绝对路径并规范化 `.` / `..` 段。 */
function resolveRelativePath(base: string, relative: string): string {
  const sep = pathSeparator(base);
  const baseNorm = trimTrailingSlashes(normalizeSlashes(base));
  const relNorm = normalizeSlashes(relative);
  const combined = `${baseNorm}/${relNorm}`;

  let prefix = "";
  let rest = combined;
  if (/^[A-Za-z]:\//.test(combined)) {
    prefix = `${combined.slice(0, 2)}/`;
    rest = combined.slice(3);
  } else if (combined.startsWith("//")) {
    prefix = "//";
    rest = combined.slice(2);
  } else if (combined.startsWith("/")) {
    prefix = "/";
    rest = combined.slice(1);
  }

  const stack: string[] = [];
  for (const part of rest.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (stack.length > 0) stack.pop();
      continue;
    }
    stack.push(part);
  }
  const normalized = `${prefix}${stack.join("/")}`;
  return sep === "\\" ? normalized.replace(/\//g, "\\") : normalized;
}

/** 将路径分隔符转换为与工作区一致的风格，便于 Tauri asset 协议读取。 */
function toNativePath(path: string, workspace: string): string {
  return pathSeparator(workspace) === "\\"
    ? path.replace(/\//g, "\\")
    : path.replace(/\\/g, "/");
}

/** 解析 Markdown 图片目标为可加载的 src；失败时返回明确原因供 UI 回退。 */
export function resolveImageSource(raw: string, context: ImageContext): ImageSourceResult {
  const trimmed = raw.trim();
  if (!trimmed) return { status: "error", reason: "unresolved" };

  if (/^data:/i.test(trimmed)) {
    if (trimmed.length > MAX_EMBEDDED_IMAGE_CHARS) {
      return { status: "error", reason: "too-large" };
    }
    if (!/^data:image\/(?:png|jpe?g|gif|webp|bmp)[;,]/i.test(trimmed)) {
      return { status: "error", reason: "unsupported" };
    }
    return { status: "ok", src: trimmed, local: false };
  }

  if (/^https?:\/\//i.test(trimmed) || trimmed.startsWith("//")) {
    return { status: "ok", src: trimmed, local: false };
  }

  const workspace = context.workspace?.trim();
  if (!workspace) {
    return { status: "error", reason: "unresolved" };
  }

  const isWindowsAbsolute = /^[A-Za-z]:[\\/]/.test(trimmed);
  const isUnc = trimmed.startsWith("\\\\");
  if (!isWindowsAbsolute && !isUnc && /^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
    return { status: "error", reason: "unsupported" };
  }

  const cacheKey = `${workspace}\u0000${context.documentPath ?? ""}\u0000${trimmed}`;
  const cached = resolvedCache.get(cacheKey);
  if (cached) return cached;

  const result = resolveLocalSource(trimmed, {
    workspace,
    documentPath: context.documentPath,
    isWindowsAbsolute,
    isUnc,
  });

  if (resolvedCache.size >= MAX_RESOLVED_CACHE_ENTRIES) {
    const oldest = resolvedCache.keys().next().value;
    if (oldest !== undefined) resolvedCache.delete(oldest);
  }
  resolvedCache.set(cacheKey, result);
  return result;
}

function resolveLocalSource(
  raw: string,
  options: {
    workspace: string;
    documentPath?: string | null;
    isWindowsAbsolute: boolean;
    isUnc: boolean;
  },
): ImageSourceResult {
  const { workspace, documentPath, isWindowsAbsolute, isUnc } = options;
  const decoded = safeDecode(raw);
  const wsNorm = trimTrailingSlashes(normalizeSlashes(workspace));

  let absolutePath: string;
  if (isWindowsAbsolute || isUnc) {
    absolutePath = decoded;
  } else if (decoded.startsWith("/")) {
    // 以 `/` 开头：若本身就是工作区内的 POSIX 绝对路径则直接使用，否则视为相对工作区根目录。
    const decodedNorm = normalizeSlashes(decoded);
    if (
      wsNorm.startsWith("/") &&
      (decodedNorm === wsNorm || decodedNorm.startsWith(`${wsNorm}/`))
    ) {
      absolutePath = decoded;
    } else {
      absolutePath = resolveRelativePath(workspace, decoded.slice(1));
    }
  } else {
    const base = documentPath?.trim() ? dirname(documentPath) : workspace;
    absolutePath = resolveRelativePath(base, decoded);
  }

  if (!isSameOrInside(workspace, absolutePath)) {
    return { status: "error", reason: "outside-workspace" };
  }

  if (!isTauri()) {
    return { status: "error", reason: "unresolved" };
  }
  try {
    const src = convertFileSrc(toNativePath(absolutePath, workspace));
    return { status: "ok", src, local: true };
  } catch {
    return { status: "error", reason: "unresolved" };
  }
}
