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
 *
 * 所有默认值与非法值兜底均由 Rust 后端 `config_manager` 负责，
 * 前端只使用 `load_app_config` 返回的完整配置，不再维护默认值副本。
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
  /** 是否显示编辑器行号。 */
  showLineNumbers: boolean;
  /** 左栏宽度（px）。 */
  leftWidth: number;
  /** 右栏宽度（px）。 */
  rightWidth: number;
}

/**
 * 工作区配置（工作区根目录 `.sinote.toml`，与 Rust 后端 `WorkspaceConfig` 对应）。
 * 保存仅与该工作区相关的状态；默认值同样由 Rust 后端统一提供。
 */
export interface WorkspaceConfig {
  /** 上次打开的笔记路径。 */
  lastFile: string | null;
  /** 左栏文件树中已展开的文件夹路径列表。 */
  expandedDirs: string[];
  /** 各 Markdown 文件的浏览进度：键为文件绝对路径，值为 1 起始的行号。 */
  readingProgress: Record<string, number>;
  /** 各 Markdown 文件绑定的视图模式：键为文件绝对路径，值为编辑模式。 */
  fileViewModes: Record<string, EditorMode>;
}

/** 编辑器多标签页：path 为 null 表示尚未打开文件的空白标签页。 */
export interface EditorTab {
  /** 标签页唯一标识。 */
  id: string;
  /** 标签页对应的 Markdown 文件绝对路径；空白标签页为 null。 */
  path: string | null;
}

/**
 * 后端目录监听事件负载（对应 Rust `FsEventPayload`）。
 * `treeChanged` 为 false 时表示只是文件内容修改，无需重新扫描整棵文件树。
 */
export interface FsEventPayload {
  kind: string;
  paths: string[];
  treeChanged: boolean;
}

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
