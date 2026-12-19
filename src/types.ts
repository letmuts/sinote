/** 工作区文件树节点（与 Rust 后端 `TreeNode` 对应）。 */
export interface TreeNode {
  /** 显示名称（不含路径）。 */
  name: string;
  /** 绝对路径。 */
  path: string;
  /** 相对工作区的路径，统一使用 `/` 分隔。 */
  relPath: string;
  /** 是否为文件夹。 */
  isDir: boolean;
  /** 子节点；普通文件为空数组。 */
  children: TreeNode[];
}

/** 搜索结果条目（与 Rust 后端 `SearchHit` 对应）。 */
export interface SearchHit {
  path: string;
  relPath: string;
  /** 正文命中时的 1 起始行号；文件名命中时为 null。 */
  line: number | null;
  /** 命中摘要。 */
  snippet: string;
  /** 命中类型：文件名或正文。 */
  kind: "file" | "content";
}

/** 外观主题：浅色、深色或跟随系统。 */
export type Theme = "light" | "dark" | "system";

/**
 * 中间栏显示模式：
 * - edit：仅显示 Markdown 源码编辑器
 * - live：实时模式，单栏直接在 Markdown 上编辑并即时渲染排版
 * - split：左右分栏，同时显示编辑与预览
 * - preview：仅显示渲染后的预览
 */
export type EditorMode = "edit" | "live" | "split" | "preview";

/**
 * 主程序配置（程序数据目录 `config.toml`，字段与 Rust 后端 `AppConfig` 一一对应）。
 * 只包含与具体工作区无关的应用设置与上次打开的工作区路径。
 */
export interface AppConfig {
  /** 上次打开的工作区绝对路径。 */
  workspacePath: string | null;
  theme: Theme;
  /** 编辑器字号（px）。 */
  fontSize: number;
  editorMode: EditorMode;
  /** 是否开启自动保存。 */
  autoSave: boolean;
  /** 左栏宽度（px）。 */
  leftWidth: number;
  /** 右栏宽度（px）。 */
  rightWidth: number;
}

/** 主程序配置默认值，需与 Rust 后端默认值保持一致。 */
export const DEFAULT_CONFIG: AppConfig = {
  workspacePath: null,
  theme: "system",
  fontSize: 15,
  editorMode: "live",
  autoSave: true,
  leftWidth: 240,
  rightWidth: 220,
};

/**
 * 工作区配置（工作区根目录 `.sinote.toml`，与 Rust 后端 `WorkspaceConfig` 对应）。
 * 保存仅与该工作区相关的状态。
 */
export interface WorkspaceConfig {
  /** 上次打开的笔记路径。 */
  lastFile: string | null;
  /** 左栏文件树中已展开的文件夹路径列表。 */
  expandedDirs: string[];
  /** 各 Markdown 文件的浏览进度：键为文件绝对路径，值为 1 起始的行号。 */
  readingProgress: Record<string, number>;
}

/** 工作区配置默认值。 */
export const DEFAULT_WORKSPACE_CONFIG: WorkspaceConfig = {
  lastFile: null,
  expandedDirs: [],
  readingProgress: {},
};

/** 大纲条目：由 Markdown 标题解析得到。 */
export interface OutlineItem {
  /** 预览区对应标题的 DOM id。 */
  id: string;
  /** 标题级别（1-6）。 */
  level: number;
  /** 去除 Markdown 行内标记后的标题文本。 */
  text: string;
  /** 标题在源文档中的 0 起始行号。 */
  line: number;
}

/** 当前文档的保存状态。 */
export type SaveStatus = "saved" | "dirty" | "saving" | "error";
