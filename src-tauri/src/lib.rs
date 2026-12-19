//! Sinote 的 Tauri 后端。
//!
//! 负责应用配置持久化、工作区目录扫描、Markdown 文件读写、
//! 文件树管理与全文搜索。所有文件操作都会校验目标路径必须位于当前工作区内。
//! 

use notify::{EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use tauri::{Emitter, Manager};
use uuid::Uuid;

/// 单次搜索最多返回的结果数量，避免大工作区一次返回过多数据。
const MAX_SEARCH_HITS: usize = 200;

/// 以下为配置字段缺失时使用的默认值，需与前端 `DEFAULT_CONFIG` 保持一致。
fn default_theme() -> String {
    "system".to_string()
}
fn default_font_size() -> u32 {
    15
}
fn default_editor_mode() -> String {
    "live".to_string()
}
fn default_auto_save() -> bool {
    true
}
fn default_left_width() -> f64 {
    240.0
}
fn default_right_width() -> f64 {
    220.0
}

/// 主程序配置文件（程序数据目录下的 `config.toml`）。
/// 只保存与具体工作区无关的应用设置和上次打开的工作区路径。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppConfig {
    #[serde(default)]
    pub workspace_path: Option<String>,
    #[serde(default = "default_theme")]
    pub theme: String,
    #[serde(default = "default_font_size")]
    pub font_size: u32,
    #[serde(default = "default_editor_mode")]
    pub editor_mode: String,
    #[serde(default = "default_auto_save")]
    pub auto_save: bool,
    #[serde(default = "default_left_width")]
    pub left_width: f64,
    #[serde(default = "default_right_width")]
    pub right_width: f64,
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            workspace_path: None,
            theme: default_theme(),
            font_size: default_font_size(),
            editor_mode: default_editor_mode(),
            auto_save: default_auto_save(),
            left_width: default_left_width(),
            right_width: default_right_width(),
        }
    }
}

/// 工作区配置文件（工作区根目录下的 `.sinote.toml`）。
/// 保存仅与当前工作区相关的状态：上次打开文件、展开目录和阅读进度。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConfig {
    #[serde(default)]
    pub last_file: Option<String>,
    #[serde(default)]
    pub expanded_dirs: Vec<String>,
    /// 每个 Markdown 文件的浏览进度：键为文件绝对路径，值为 1 起始的行号。
    #[serde(default)]
    pub reading_progress: BTreeMap<String, usize>,
}

/// 旧版 settings.json 配置结构，仅用于首次升级时迁移到新的 TOML 配置。
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LegacyConfig {
    #[serde(default)]
    workspace_path: Option<String>,
    #[serde(default = "default_theme")]
    theme: String,
    #[serde(default = "default_font_size")]
    font_size: u32,
    #[serde(default = "default_editor_mode")]
    editor_mode: String,
    #[serde(default = "default_auto_save")]
    auto_save: bool,
    #[serde(default)]
    last_file: Option<String>,
    #[serde(default)]
    expanded_dirs: Vec<String>,
    #[serde(default = "default_left_width")]
    left_width: f64,
    #[serde(default = "default_right_width")]
    right_width: f64,
    #[serde(default)]
    reading_progress: BTreeMap<String, usize>,
}

/// 工作区文件系统事件通知负载，发送给前端用于刷新文件树和检查外部修改。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct FsEventPayload {
    kind: String,
    paths: Vec<String>,
}

/// 后台目录监听器状态：保存当前工作区的 watcher，替换或退出时自动释放。
#[derive(Default)]
struct WorkspaceWatcherState {
    watcher: Mutex<Option<RecommendedWatcher>>,
}

/// 判断事件路径是否位于需要忽略的目录内（隐藏目录、node_modules、target）。
fn is_relevant_event_path(path: &Path, root: &Path) -> bool {
    let Ok(rel) = path.strip_prefix(root) else {
        // 路径表示形式不一致时保守放行，由前端按实际路径过滤。
        return true;
    };
    for component in rel.components() {
        if let Component::Normal(name) = component {
            let name = name.to_string_lossy();
            if name.starts_with('.') || name == "node_modules" || name == "target" {
                return false;
            }
        }
    }
    true
}

/// 前端可调用的命令：启动或替换对指定工作区的递归目录监听。
/// 目录变化会通过 `workspace-fs-event` 事件发送给前端。
#[tauri::command]
fn watch_workspace(
    app: tauri::AppHandle,
    state: tauri::State<'_, WorkspaceWatcherState>,
    workspace: String,
) -> Result<(), String> {
    canonical_workspace(&workspace)?;
    let root = PathBuf::from(&workspace);
    let callback_root = root.clone();
    let app_handle = app.clone();

    let mut watcher = notify::recommended_watcher(
        move |result: Result<notify::Event, notify::Error>| {
            let Ok(event) = result else {
                return;
            };
            // 忽略读取文件产生的访问事件，避免自读触发无效刷新。
            if matches!(event.kind, EventKind::Access(_)) {
                return;
            }
            let paths: Vec<String> = event
                .paths
                .into_iter()
                .filter(|path| is_relevant_event_path(path, &callback_root))
                .map(|path| path.to_string_lossy().to_string())
                .collect();
            if paths.is_empty() {
                return;
            }
            let kind = match event.kind {
                EventKind::Create(_) => "create",
                EventKind::Modify(_) => "modify",
                EventKind::Remove(_) => "remove",
                EventKind::Any => "any",
                _ => "other",
            };
            let _ = app_handle.emit(
                "workspace-fs-event",
                FsEventPayload {
                    kind: kind.to_string(),
                    paths,
                },
            );
        },
    )
    .map_err(|e| format!("无法创建目录监听器：{e}"))?;

    watcher
        .watch(&root, RecursiveMode::Recursive)
        .map_err(|e| format!("无法监听工作区目录：{e}"))?;

    let mut guard = state
        .watcher
        .lock()
        .map_err(|_| "目录监听状态不可用".to_string())?;
    // 替换旧工作区的 watcher，旧 watcher 被丢弃后自动停止监听。
    *guard = Some(watcher);
    Ok(())
}

/// 前端可调用的命令：停止当前工作区目录监听。
#[tauri::command]
fn unwatch_workspace(state: tauri::State<'_, WorkspaceWatcherState>) -> Result<(), String> {
    let mut guard = state
        .watcher
        .lock()
        .map_err(|_| "目录监听状态不可用".to_string())?;
    *guard = None;
    Ok(())
}

/// 文件树节点，文件夹在前、文件在后。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeNode {
    /// 显示名称（不含路径）。
    pub name: String,
    /// 绝对路径。
    pub path: String,
    /// 相对工作区的路径，统一使用 `/` 分隔。
    pub rel_path: String,
    /// 是否为文件夹。
    pub is_dir: bool,
    /// 子节点；普通文件为空数组。
    pub children: Vec<TreeNode>,
}

/// 搜索结果条目，可能是文件名命中或正文某一行命中。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub path: String,
    pub rel_path: String,
    /// 正文命中时为 1 起始的行号；文件名命中时为 `None`。
    pub line: Option<usize>,
    /// 命中摘要。
    pub snippet: String,
    /// `"file"` 表示文件名命中，`"content"` 表示正文命中。
    pub kind: String,
}

/// 工作区配置文件名，存放在工作区根目录；以点开头可被目录监听与文件树自动忽略。
const WORKSPACE_CONFIG_FILE: &str = ".sinote.toml";
/// 主程序配置文件名，存放在程序数据目录。
const APP_CONFIG_FILE: &str = "config.toml";

/// 将字符串转义为合法的 TOML 基本字符串（双引号包裹）。
fn toml_quote(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for ch in value.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if c.is_control() => {
                if (c as u32) <= 0xFFFF {
                    out.push_str(&format!("\\u{:04X}", c as u32));
                } else {
                    out.push_str(&format!("\\U{:08X}", c as u32));
                }
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// 格式化 TOML 浮点数，保证整数形式的值也带有小数点（如 `240.0`）。
fn format_toml_float(value: f64) -> String {
    if !value.is_finite() {
        return "0.0".to_string();
    }
    let text = value.to_string();
    if text.contains('.') || text.contains('e') || text.contains('E') {
        text
    } else {
        format!("{text}.0")
    }
}

/// 生成带中文注释的主程序配置 TOML 文本。
fn serialize_app_config_toml(config: &AppConfig) -> String {
    let mut out = String::new();
    out.push_str("# Sinote 主程序配置文件\n");
    out.push_str("# 保存在程序数据目录中，包含与具体工作区无关的应用设置。\n\n");

    out.push_str("# 上次打开的工作区文件夹路径（留空表示尚未选择工作区）\n");
    match &config.workspace_path {
        Some(path) if !path.is_empty() => {
            out.push_str(&format!("workspacePath = {}\n\n", toml_quote(path)));
        }
        _ => out.push_str("# workspacePath = \"\"\n\n"),
    }

    out.push_str("# 外观主题：light（浅色）/ dark（深色）/ system（跟随系统）\n");
    out.push_str(&format!("theme = {}\n\n", toml_quote(&config.theme)));

    out.push_str("# 编辑器字号（单位：像素）\n");
    out.push_str(&format!("fontSize = {}\n\n", config.font_size));

    out.push_str("# 默认编辑模式：edit（编辑）/ live（实时）/ split（分栏）/ preview（预览）\n");
    out.push_str(&format!("editorMode = {}\n\n", toml_quote(&config.editor_mode)));

    out.push_str("# 是否开启自动保存：true（开启）/ false（关闭）\n");
    out.push_str(&format!("autoSave = {}\n\n", config.auto_save));

    out.push_str("# 左侧文件树宽度（单位：像素）\n");
    out.push_str(&format!(
        "leftWidth = {}\n\n",
        format_toml_float(config.left_width)
    ));

    out.push_str("# 右侧大纲宽度（单位：像素）\n");
    out.push_str(&format!(
        "rightWidth = {}\n",
        format_toml_float(config.right_width)
    ));

    out
}

/// 生成带中文注释的工作区配置 TOML 文本。
fn serialize_workspace_config_toml(config: &WorkspaceConfig) -> String {
    let mut out = String::new();
    out.push_str("# Sinote 工作区配置文件\n");
    out.push_str("# 保存在当前工作区根目录，记录仅与该工作区相关的状态。\n\n");

    out.push_str("# 上次打开的笔记路径（留空表示未记录）\n");
    match &config.last_file {
        Some(path) if !path.is_empty() => {
            out.push_str(&format!("lastFile = {}\n\n", toml_quote(path)));
        }
        _ => out.push_str("# lastFile = \"\"\n\n"),
    }

    out.push_str("# 文件树中已展开的文件夹路径列表\n");
    if config.expanded_dirs.is_empty() {
        out.push_str("expandedDirs = []\n\n");
    } else {
        out.push_str("expandedDirs = [\n");
        for dir in &config.expanded_dirs {
            out.push_str(&format!("  {},\n", toml_quote(dir)));
        }
        out.push_str("]\n\n");
    }

    out.push_str("# 每个 Markdown 文件的浏览进度（键为文件路径，值为 1 起始的行号）\n");
    out.push_str("[readingProgress]\n");
    for (path, line) in &config.reading_progress {
        out.push_str(&format!(
            "{} = {}\n",
            toml_quote(path),
            line
        ));
    }

    out
}

/// 解析 AppConfig TOML；解析失败时返回 None。
fn parse_app_config_toml(raw: &str) -> Option<AppConfig> {
    toml::from_str::<AppConfig>(raw).ok()
}

/// 解析 WorkspaceConfig TOML；解析失败时返回 None。
fn parse_workspace_config_toml(raw: &str) -> Option<WorkspaceConfig> {
    toml::from_str::<WorkspaceConfig>(raw).ok()
}

/// 主程序配置目录：程序数据目录（由 Tauri 按应用标识符提供）。
fn app_data_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map_err(|e| format!("无法获取程序数据目录：{e}"))
}

/// 主程序配置文件路径：`<程序数据目录>/config.toml`。
fn app_config_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app_data_dir(app)?.join(APP_CONFIG_FILE))
}

/// 工作区配置文件路径：`<工作区根目录>/.sinote.toml`。
fn workspace_config_path(workspace: &str) -> Result<PathBuf, String> {
    canonical_workspace(workspace)?;
    Ok(Path::new(workspace).join(WORKSPACE_CONFIG_FILE))
}

/// 写入主程序 TOML 配置文件（自动创建程序数据目录）。
fn write_app_config_file(app: &tauri::AppHandle, config: &AppConfig) -> Result<(), String> {
    let dir = app_data_dir(app)?;
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建程序数据目录：{e}"))?;
    let path = dir.join(APP_CONFIG_FILE);
    fs::write(&path, serialize_app_config_toml(config))
        .map_err(|e| format!("无法保存主程序配置：{e}"))
}

/// 写入工作区 TOML 配置文件。
fn write_workspace_config_file(workspace: &str, config: &WorkspaceConfig) -> Result<(), String> {
    let path = workspace_config_path(workspace)?;
    fs::write(&path, serialize_workspace_config_toml(config))
        .map_err(|e| format!("无法保存工作区配置：{e}"))
}

/// 读取单个旧版 JSON 配置及其修改时间；不存在或损坏时返回 None。
fn read_legacy_config_file(path: &Path) -> Option<(LegacyConfig, std::time::SystemTime)> {
    let modified = fs::metadata(path)
        .ok()
        .and_then(|meta| meta.modified().ok())
        .unwrap_or(std::time::SystemTime::UNIX_EPOCH);
    let raw = fs::read_to_string(path).ok()?;
    let config = serde_json::from_str::<LegacyConfig>(&raw).ok()?;
    Some((config, modified))
}

/// 查找旧版 settings.json（主程序同目录或旧用户配置目录），取修改时间最新者。
fn find_legacy_config(app: &tauri::AppHandle) -> Option<LegacyConfig> {
    let mut candidates: Vec<(LegacyConfig, std::time::SystemTime)> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            if let Some(found) = read_legacy_config_file(&dir.join("settings.json")) {
                candidates.push(found);
            }
        }
    }
    if let Ok(dir) = app.path().app_config_dir() {
        if let Some(found) = read_legacy_config_file(&dir.join("settings.json")) {
            candidates.push(found);
        }
    }
    candidates
        .into_iter()
        .max_by_key(|(_, modified)| *modified)
        .map(|(config, _)| config)
}

/// 前端可调用的命令：读取主程序配置（程序数据目录 `config.toml`）。
/// 若新的 TOML 配置不存在，会尝试从旧版 settings.json 迁移并生成新的配置文件。
#[tauri::command]
fn load_app_config(app: tauri::AppHandle) -> AppConfig {
    let path = match app_config_path(&app) {
        Ok(path) => path,
        Err(_) => return AppConfig::default(),
    };

    if let Ok(raw) = fs::read_to_string(&path) {
        if let Some(config) = parse_app_config_toml(&raw) {
            return config;
        }
    }

    // 新配置不存在或无法解析：尝试兼容迁移旧版 settings.json。
    if let Some(legacy) = find_legacy_config(&app) {
        let app_config = AppConfig {
            workspace_path: legacy
                .workspace_path
                .filter(|path| !path.is_empty()),
            theme: legacy.theme,
            font_size: legacy.font_size,
            editor_mode: legacy.editor_mode,
            auto_save: legacy.auto_save,
            left_width: legacy.left_width,
            right_width: legacy.right_width,
        };
        let workspace_config = WorkspaceConfig {
            last_file: legacy.last_file.filter(|path| !path.is_empty()),
            expanded_dirs: legacy.expanded_dirs,
            reading_progress: legacy.reading_progress,
        };
        let _ = write_app_config_file(&app, &app_config);
        if let Some(workspace) = app_config.workspace_path.as_deref() {
            // 仅在工作区目录存在时写入工作区配置；失败不影响启动。
            let _ = write_workspace_config_file(workspace, &workspace_config);
        }
        return app_config;
    }

    let default_config = AppConfig::default();
    // 首次启动时创建带注释的默认主程序配置文件。
    let _ = write_app_config_file(&app, &default_config);
    default_config
}

/// 前端可调用的命令：保存主程序配置到程序数据目录 `config.toml`。
#[tauri::command]
fn save_app_config(app: tauri::AppHandle, config: AppConfig) -> Result<(), String> {
    write_app_config_file(&app, &config)
}

/// 前端可调用的命令：读取工作区配置 `<工作区>/.sinote.toml`。
/// 文件不存在时返回默认配置并生成带注释的默认文件。
#[tauri::command]
fn load_workspace_config(workspace: String) -> Result<WorkspaceConfig, String> {
    let path = workspace_config_path(&workspace)?;
    if let Ok(raw) = fs::read_to_string(&path) {
        if let Some(config) = parse_workspace_config_toml(&raw) {
            return Ok(config);
        }
    }
    let default_config = WorkspaceConfig::default();
    let _ = write_workspace_config_file(&workspace, &default_config);
    Ok(default_config)
}

/// 前端可调用的命令：保存工作区配置到 `<工作区>/.sinote.toml`。
#[tauri::command]
fn save_workspace_config(workspace: String, config: WorkspaceConfig) -> Result<(), String> {
    write_workspace_config_file(&workspace, &config)
}

/// 校验工作区存在且为文件夹，并返回规范化后的绝对路径。
fn canonical_workspace(workspace: &str) -> Result<PathBuf, String> {
    if workspace.trim().is_empty() {
        return Err("尚未选择工作区".to_string());
    }
    let path = PathBuf::from(workspace);
    let canonical = fs::canonicalize(&path).map_err(|_| "工作区目录不存在或无法访问".to_string())?;
    if !canonical.is_dir() {
        return Err("工作区路径不是文件夹".to_string());
    }
    Ok(canonical)
}

/// 校验 `target` 严格位于工作区内部，防止路径穿越访问外部文件。
///
/// 对于尚不存在的新建目标，会先规范化其父目录再拼接文件名。
/// 校验通过时返回规范化后的工作区根路径。
fn validate_target(workspace: &str, target: &str, allow_root: bool) -> Result<PathBuf, String> {
    let ws = canonical_workspace(workspace)?;
    let target_path = PathBuf::from(target);
    let canonical_target = if target_path.exists() {
        // 已存在的路径直接规范化，同时可解析符号链接。
        fs::canonicalize(&target_path).map_err(|e| format!("无法访问目标路径：{e}"))?
    } else {
        // 不存在的路径（例如新建文件）通过“规范化父目录 + 文件名”来判断。
        let parent = target_path
            .parent()
            .ok_or_else(|| "无效的目标路径".to_string())?;
        let file_name = target_path
            .file_name()
            .ok_or_else(|| "无效的目标路径".to_string())?;
        let parent_canonical =
            fs::canonicalize(parent).map_err(|_| "目标所在的文件夹不存在".to_string())?;
        parent_canonical.join(file_name)
    };
    if canonical_target == ws {
        if allow_root {
            return Ok(ws);
        }
        return Err("不能对工作区根目录执行该操作".to_string());
    }
    if !canonical_target.starts_with(&ws) {
        return Err("禁止访问工作区之外的路径".to_string());
    }
    Ok(ws)
}

/// 校验用户输入的文件/文件夹名称，并返回去除首尾空白后的名称。
fn validate_entry_name(name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("名称不能为空".to_string());
    }
    if trimmed == "." || trimmed == ".." {
        return Err("名称无效".to_string());
    }
    if trimmed.contains(['/', '\\']) {
        return Err("名称不能包含路径分隔符".to_string());
    }
    if trimmed
        .chars()
        .any(|c| c.is_control() || matches!(c, ':' | '*' | '?' | '"' | '<' | '>' | '|'))
    {
        return Err("名称包含非法字符".to_string());
    }
    Ok(trimmed.to_string())
}

/// 判断路径是否为 Markdown 文件（不区分大小写，支持 `.md` / `.markdown`）。
fn has_md_extension(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.eq_ignore_ascii_case("md") || ext.eq_ignore_ascii_case("markdown"))
        .unwrap_or(false)
}

/// 扫描时跳过的隐藏目录与常见构建/依赖目录。
fn should_skip_dir(name: &str) -> bool {
    name.starts_with('.') || name == "node_modules" || name == "target"
}

/// 递归扫描目录，生成工作区文件树。
///
/// 只保留文件夹和 Markdown 文件，同层目录按名称排序：文件夹在前、文件在后。
fn scan_dir(dir: &Path, root: &Path) -> Vec<TreeNode> {
    let mut dirs: Vec<TreeNode> = Vec::new();
    let mut files: Vec<TreeNode> = Vec::new();
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        // 跳过符号链接，避免越出工作区或循环递归。
        if file_type.is_symlink() {
            continue;
        }
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        let rel_path = path
            .strip_prefix(root)
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .unwrap_or_else(|_| name.clone());
        if file_type.is_dir() {
            if should_skip_dir(&name) {
                continue;
            }
            let children = scan_dir(&path, root);
            dirs.push(TreeNode {
                name,
                path: path.to_string_lossy().to_string(),
                rel_path,
                is_dir: true,
                children,
            });
        } else if file_type.is_file() && has_md_extension(&path) {
            files.push(TreeNode {
                name,
                path: path.to_string_lossy().to_string(),
                rel_path,
                is_dir: false,
                children: Vec::new(),
            });
        }
    }
    dirs.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    files.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    dirs.extend(files);
    dirs
}

/// 源码行片段：记录行（含换行符）在字符串中的起止位置与不含换行符的文本。
struct SourceLine<'a> {
    start: usize,
    end: usize,
    text: &'a str,
}

/// 按行切分字符串并保留每行的字节偏移；兼容 LF 与 CRLF。
fn split_lines_with_offsets(source: &str) -> Vec<SourceLine<'_>> {
    let mut lines = Vec::new();
    let mut start = 0usize;
    for (idx, _) in source.match_indices('\n') {
        let end = idx + 1;
        let raw = &source[start..idx];
        let text = raw.strip_suffix('\r').unwrap_or(raw);
        lines.push(SourceLine { start, end, text });
        start = end;
    }
    if start < source.len() {
        let raw = &source[start..];
        let text = raw.strip_suffix('\r').unwrap_or(raw);
        lines.push(SourceLine {
            start,
            end: source.len(),
            text,
        });
    }
    lines
}

/// 判断行是否为 Frontmatter 分隔线（允许行尾空白）。
fn is_frontmatter_delimiter(text: &str, allow_dots: bool) -> bool {
    let trimmed = text.trim_end_matches([' ', '\t']);
    trimmed == "---" || (allow_dots && trimmed == "...")
}

/// 获取某行在原文中使用的换行风格。
fn line_ending(source: &str, line: &SourceLine<'_>) -> &'static str {
    let slice = &source[line.start..line.end];
    if slice.ends_with("\r\n") {
        "\r\n"
    } else if slice.ends_with('\n') {
        "\n"
    } else {
        ""
    }
}

/// 新建 Markdown 笔记的默认内容：包含带 uuid 字段的 YAML Frontmatter。
fn new_note_content() -> String {
    format!("---\nuuid: {}\n---\n", Uuid::new_v4())
}

/**
 * 检查 Markdown 文本的 YAML Frontmatter 是否包含 uuid 字段：
 * - 已存在非空 uuid：返回 None（不修改）；
 * - 存在空 uuid：填充新生成的 UUID；
 * - 缺少 uuid：在 Frontmatter 起始分隔线后插入 uuid；
 * - 没有 Frontmatter：在文档顶部新增带 uuid 的 Frontmatter。
 * 修改时保留原有换行风格、BOM 与正文内容。
 */
fn ensure_uuid_in_content(content: &str) -> Option<String> {
    let (bom, rest) = match content.strip_prefix('\u{feff}') {
        Some(rest) => ("\u{feff}", rest),
        None => ("", content),
    };
    let lines = split_lines_with_offsets(rest);
    let has_frontmatter = lines
        .first()
        .map(|line| is_frontmatter_delimiter(line.text, false) && line.text.trim_end_matches([' ', '\t']) == "---")
        .unwrap_or(false);
    let close_index = if has_frontmatter {
        lines
            .iter()
            .enumerate()
            .skip(1)
            .find(|(_, line)| is_frontmatter_delimiter(line.text, true))
            .map(|(index, _)| index)
    } else {
        None
    };

    let Some(close_index) = close_index else {
        // 没有合法 Frontmatter（或分隔线未闭合）：在文档最顶部添加新的 Frontmatter。
        let eol = if rest.contains("\r\n") { "\r\n" } else { "\n" };
        let uuid = Uuid::new_v4();
        let mut out = format!("---{eol}uuid: {uuid}{eol}---{eol}");
        if !rest.is_empty() {
            out.push_str(eol);
            out.push_str(rest);
        }
        return Some(format!("{bom}{out}"));
    };

    // 已有 Frontmatter：先查找顶层 uuid 字段。
    for line in &lines[1..close_index] {
        // 忽略注释、空行与缩进的嵌套字段。
        let trimmed_start = line.text.trim_start();
        if trimmed_start.is_empty()
            || trimmed_start.starts_with('#')
            || line.text.starts_with([' ', '\t'])
        {
            continue;
        }
        let Some(colon_pos) = line.text.find(':') else {
            continue;
        };
        let key = line.text[..colon_pos]
            .trim()
            .trim_matches('"')
            .trim_matches('\'')
            .trim();
        if !key.eq_ignore_ascii_case("uuid") {
            continue;
        }
        let value = line.text[colon_pos + 1..].trim();
        let unquoted = value.trim_matches('"').trim_matches('\'').trim();
        if !unquoted.is_empty() {
            // 已存在有效 uuid，无需修改。
            return None;
        }
        // uuid 字段存在但值为空：填充新 UUID。
        let uuid = Uuid::new_v4();
        let eol = line_ending(rest, line);
        let replacement = format!("uuid: {uuid}{eol}");
        let updated = format!("{}{}{}", &rest[..line.start], replacement, &rest[line.end..]);
        return Some(format!("{bom}{updated}"));
    }

    // Frontmatter 中没有 uuid 字段：在起始分隔线后插入。
    let uuid = Uuid::new_v4();
    let eol = {
        let first_eol = line_ending(rest, &lines[0]);
        if first_eol.is_empty() {
            if rest.contains("\r\n") { "\r\n" } else { "\n" }
        } else {
            first_eol
        }
    };
    let insert_pos = lines[0].end;
    let inserted = format!("uuid: {uuid}{eol}");
    let updated = format!("{}{}{}", &rest[..insert_pos], inserted, &rest[insert_pos..]);
    Some(format!("{bom}{updated}"))
}

/// 扫描工作区中所有 Markdown 文件，为缺少 uuid 元数据的文件自动补充 uuid。
fn ensure_markdown_uuids(workspace: &str) {
    let root = Path::new(workspace);
    let mut files = Vec::new();
    collect_markdown_files(root, root, &mut files);
    for file in files {
        let Ok(content) = fs::read_to_string(&file) else {
            continue;
        };
        if let Some(updated) = ensure_uuid_in_content(&content) {
            let _ = fs::write(&file, updated);
        }
    }
}

/// 扫描工作区目录树的内部实现，便于单元测试直接调用。
/// 扫描前会先为缺少 uuid 元数据的 Markdown 文件补充 uuid。
fn scan_workspace_impl(workspace: &str) -> Result<Vec<TreeNode>, String> {
    canonical_workspace(workspace)?;
    ensure_markdown_uuids(workspace);
    let root = Path::new(workspace);
    Ok(scan_dir(root, root))
}

/// 前端可调用的命令：获取工作区文件树。
#[tauri::command]
async fn scan_workspace(workspace: String) -> Result<Vec<TreeNode>, String> {
    scan_workspace_impl(&workspace)
}

/// 前端可调用的命令：读取指定 Markdown 文件内容。
#[tauri::command]
fn read_file(workspace: String, path: String) -> Result<String, String> {
    validate_target(&workspace, &path, false)?;
    let target = Path::new(&path);
    if !target.is_file() {
        return Err("文件不存在或不是文件".to_string());
    }
    fs::read_to_string(target).map_err(|e| format!("无法读取文件：{e}"))
}

/// 前端可调用的命令：将编辑内容写回原文件。
#[tauri::command]
fn write_file(workspace: String, path: String, content: String) -> Result<(), String> {
    validate_target(&workspace, &path, false)?;
    let target = Path::new(&path);
    if target.exists() && !target.is_file() {
        return Err("目标路径不是文件".to_string());
    }
    if let Some(parent) = target.parent() {
        if !parent.is_dir() {
            return Err("目标文件夹不存在".to_string());
        }
    }
    fs::write(target, content).map_err(|e| format!("无法保存文件：{e}"))
}

/// 前端可调用的命令：在指定目录下新建 Markdown 笔记，返回新文件路径。
#[tauri::command]
fn create_note(workspace: String, parent_dir: String, name: String) -> Result<String, String> {
    validate_target(&workspace, &parent_dir, true)?;
    let parent = Path::new(&parent_dir);
    if !parent.is_dir() {
        return Err("父文件夹不存在".to_string());
    }
    let mut name = validate_entry_name(&name)?;
    // 未填写扩展名时自动补全 `.md`。
    if !has_md_extension(Path::new(&name)) {
        name.push_str(".md");
    }
    let new_path = parent.join(name);
    if new_path.exists() {
        return Err("同名文件已存在".to_string());
    }
    fs::write(&new_path, new_note_content()).map_err(|e| format!("无法创建笔记：{e}"))?;
    Ok(new_path.to_string_lossy().to_string())
}

/// 前端可调用的命令：在指定目录下新建文件夹，返回新文件夹路径。
#[tauri::command]
fn create_folder(workspace: String, parent_dir: String, name: String) -> Result<String, String> {
    validate_target(&workspace, &parent_dir, true)?;
    let parent = Path::new(&parent_dir);
    if !parent.is_dir() {
        return Err("父文件夹不存在".to_string());
    }
    let name = validate_entry_name(&name)?;
    let new_path = parent.join(name);
    if new_path.exists() {
        return Err("同名文件或文件夹已存在".to_string());
    }
    fs::create_dir(&new_path).map_err(|e| format!("无法创建文件夹：{e}"))?;
    Ok(new_path.to_string_lossy().to_string())
}

/// 前端可调用的命令：重命名文件或文件夹，返回新路径。
#[tauri::command]
fn rename_entry(workspace: String, path: String, new_name: String) -> Result<String, String> {
    validate_target(&workspace, &path, false)?;
    let old_path = Path::new(&path);
    if !old_path.exists() {
        return Err("目标不存在".to_string());
    }
    let mut name = validate_entry_name(&new_name)?;
    let is_dir = old_path.is_dir();
    // 重命名笔记时保留/补全 Markdown 扩展名。
    if !is_dir && !has_md_extension(Path::new(&name)) {
        name.push_str(".md");
    }
    let parent = old_path
        .parent()
        .ok_or_else(|| "无法确定父文件夹".to_string())?;
    let new_path = parent.join(name);
    if new_path.exists() && new_path != old_path {
        return Err("同名文件或文件夹已存在".to_string());
    }
    fs::rename(old_path, &new_path).map_err(|e| format!("无法重命名：{e}"))?;
    Ok(new_path.to_string_lossy().to_string())
}

/// 前端可调用的命令：删除文件或整个文件夹（不可恢复）。
#[tauri::command]
fn delete_entry(workspace: String, path: String) -> Result<(), String> {
    validate_target(&workspace, &path, false)?;
    let target = Path::new(&path);
    if !target.exists() {
        return Err("目标不存在".to_string());
    }
    if target.is_dir() {
        fs::remove_dir_all(target).map_err(|e| format!("无法删除文件夹：{e}"))
    } else {
        fs::remove_file(target).map_err(|e| format!("无法删除文件：{e}"))
    }
}

/// 递归收集工作区内所有 Markdown 文件，跳过隐藏目录与符号链接。
fn collect_markdown_files(dir: &Path, root: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_symlink() {
            continue;
        }
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        if file_type.is_dir() {
            if should_skip_dir(&name) {
                continue;
            }
            collect_markdown_files(&path, root, out);
        } else if file_type.is_file() && has_md_extension(&path) {
            out.push(path);
        }
    }
}

/// 生成搜索摘要：去除首尾空白，超过 120 个字符时截断并添加省略号。
fn make_snippet(line: &str) -> String {
    let trimmed = line.trim();
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= 120 {
        return trimmed.to_string();
    }
    let mut s: String = chars.iter().take(120).collect();
    s.push('…');
    s
}

/// 工作区搜索的内部实现。
///
/// 依次匹配相对路径（文件名）与正文内容，忽略大小写；
/// 每个文件最多返回 5 条正文命中，整体最多返回 `MAX_SEARCH_HITS` 条。
fn search_workspace_impl(workspace: &str, query: &str) -> Result<Vec<SearchHit>, String> {
    canonical_workspace(workspace)?;
    let needle = query.trim().to_lowercase();
    if needle.is_empty() {
        return Ok(Vec::new());
    }
    let root = Path::new(workspace);
    let mut files = Vec::new();
    collect_markdown_files(root, root, &mut files);
    files.sort_by(|a, b| a.to_string_lossy().cmp(&b.to_string_lossy()));

    let mut hits: Vec<SearchHit> = Vec::new();
    for file in files {
        if hits.len() >= MAX_SEARCH_HITS {
            break;
        }
        let path_str = file.to_string_lossy().to_string();
        let rel_path = file
            .strip_prefix(root)
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .unwrap_or_else(|_| path_str.clone());
        // 文件名或相对路径命中。
        if rel_path.to_lowercase().contains(&needle) {
            hits.push(SearchHit {
                path: path_str.clone(),
                rel_path: rel_path.clone(),
                line: None,
                snippet: rel_path.clone(),
                kind: "file".to_string(),
            });
        }
        let Ok(content) = fs::read_to_string(&file) else {
            continue;
        };
        // 正文按行匹配，记录 1 起始的行号与摘要。
        let mut file_hits = 0usize;
        for (idx, line) in content.lines().enumerate() {
            if hits.len() >= MAX_SEARCH_HITS {
                break;
            }
            if line.to_lowercase().contains(&needle) {
                hits.push(SearchHit {
                    path: path_str.clone(),
                    rel_path: rel_path.clone(),
                    line: Some(idx + 1),
                    snippet: make_snippet(line),
                    kind: "content".to_string(),
                });
                file_hits += 1;
                if file_hits >= 5 {
                    break;
                }
            }
        }
    }
    Ok(hits)
}

/// 前端可调用的命令：在工作区内搜索笔记。
#[tauri::command]
async fn search_workspace(workspace: String, query: String) -> Result<Vec<SearchHit>, String> {
    search_workspace_impl(&workspace, &query)
}

/// 后端单元测试：覆盖文件生命周期、路径安全和扫描/搜索过滤规则。
#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering};

    static COUNTER: AtomicU32 = AtomicU32::new(0);

    /// 创建独立的临时工作区目录，避免不同测试互相干扰。
    fn setup_workspace() -> PathBuf {
        let id = COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!(
            "sinote_test_{}_{}",
            std::process::id(),
            id
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::canonicalize(&dir).unwrap()
    }

    #[test]
    fn file_lifecycle_and_validation() {
        let dir = setup_workspace();
        let ws = dir.to_string_lossy().to_string();

        // 新建文件夹与笔记，写入并读取内容。
        let folder = create_folder(ws.clone(), ws.clone(), "notes".to_string()).unwrap();
        let note = create_note(ws.clone(), folder.clone(), "hello".to_string()).unwrap();
        assert!(note.ends_with(".md"));
        write_file(ws.clone(), note.clone(), "# 标题\n\n正文 hello".to_string()).unwrap();
        assert_eq!(read_file(ws.clone(), note.clone()).unwrap(), "# 标题\n\n正文 hello");

        // 重命名笔记时自动补全 `.md` 扩展名。
        let renamed = rename_entry(ws.clone(), note.clone(), "world".to_string()).unwrap();
        assert!(renamed.ends_with("world.md"));

        // 工作区之外的路径穿越必须被拒绝。
        let outside = dir.parent().unwrap().join("sinote_outside.md");
        assert!(validate_target(&ws, &outside.to_string_lossy(), false).is_err());
        assert!(read_file(ws.clone(), outside.to_string_lossy().to_string()).is_err());

        // 删除文件夹（含其中内容）。
        delete_entry(ws.clone(), folder.clone()).unwrap();
        assert!(!Path::new(&folder).exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn scan_and_search_only_markdown() {
        let dir = setup_workspace();
        let ws = dir.to_string_lossy().to_string();
        // 准备普通目录、隐藏目录和非 Markdown 文件作为过滤样本。
        fs::create_dir_all(dir.join("sub")).unwrap();
        fs::create_dir_all(dir.join(".hidden")).unwrap();
        fs::write(dir.join("a.md"), "# Alpha\nsome needle here\n").unwrap();
        fs::write(dir.join("sub/needle.md"), "body\n").unwrap();
        fs::write(dir.join("ignore.txt"), "needle\n").unwrap();
        fs::write(dir.join(".hidden/secret.md"), "needle\n").unwrap();

        // 文件树只应包含可见的文件夹与 Markdown 文件。
        let tree = scan_workspace_impl(&ws).unwrap();
        assert_eq!(tree.len(), 2);
        assert!(tree[0].is_dir);
        assert_eq!(tree[1].name, "a.md");

        // 扫描会为缺少 uuid 的文件补充 Frontmatter，正文命中行号相应后移。
        let hits = search_workspace_impl(&ws, "needle").unwrap();
        assert!(hits.iter().any(|h| h.rel_path == "sub/needle.md" && h.kind == "file"));
        assert!(hits.iter().any(|h| h.rel_path == "a.md" && h.line == Some(6)));
        assert!(!hits.iter().any(|h| h.rel_path.contains("ignore") || h.rel_path.contains(".hidden")));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn uuid_frontmatter_is_added_and_preserved() {
        // 无 Frontmatter：在文档顶部补充 uuid 元数据。
        let updated = ensure_uuid_in_content("# Hello\n").unwrap();
        assert!(updated.starts_with("---\n"));
        assert!(updated.contains("\nuuid: "));
        assert!(updated.ends_with("---\n\n# Hello\n"));
        // 已有 uuid 时不重复修改。
        assert!(ensure_uuid_in_content(&updated).is_none());

        // 已有 YAML Frontmatter 但缺少 uuid：插入到起始分隔线之后并保留原有字段。
        let original = "---\ntitle: Test\ntags: [a]\n---\n\nBody\n";
        let updated = ensure_uuid_in_content(original).unwrap();
        let lines: Vec<&str> = updated.lines().collect();
        assert_eq!(lines[0], "---");
        assert!(lines[1].starts_with("uuid: "));
        assert_eq!(lines[2], "title: Test");
        assert_eq!(lines[3], "tags: [a]");
        assert_eq!(lines[4], "---");
        assert!(ensure_uuid_in_content(&updated).is_none());

        // 空 uuid 字段会被填充。
        let empty_uuid = "---\ntitle: T\nuuid:\n---\nbody";
        let filled = ensure_uuid_in_content(empty_uuid).unwrap();
        assert!(filled.contains("title: T"));
        assert!(!filled.contains("uuid:\n"));
        assert!(filled.lines().any(|line| line.starts_with("uuid: ")));

        // CRLF 换行风格保持不变。
        let crlf = "---\r\ntitle: T\r\n---\r\nbody";
        let crlf_updated = ensure_uuid_in_content(crlf).unwrap();
        assert!(crlf_updated.contains("\r\nuuid: "));
        assert!(!crlf_updated.replace("\r\n", "").contains('\n'));

        // 新建笔记默认带 uuid，扫描工作区会为旧文件补齐 uuid。
        let dir = setup_workspace();
        let ws = dir.to_string_lossy().to_string();
        let note_path = create_note(ws.clone(), ws.clone(), "new".to_string()).unwrap();
        let note_content = fs::read_to_string(&note_path).unwrap();
        assert!(note_content.starts_with("---\n"));
        assert!(note_content.contains("uuid: "));
        assert!(ensure_uuid_in_content(&note_content).is_none());

        let legacy_path = dir.join("legacy.md");
        fs::write(&legacy_path, "旧笔记内容\n").unwrap();
        scan_workspace_impl(&ws).unwrap();
        let legacy_content = fs::read_to_string(&legacy_path).unwrap();
        assert!(legacy_content.starts_with("---\n"));
        assert!(legacy_content.contains("uuid: "));
        assert!(legacy_content.ends_with("\n旧笔记内容\n"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn config_toml_roundtrip_and_comments() {
        // 主程序配置：Windows 路径中的反斜杠需要正确转义并可往返解析。
        let app = AppConfig {
            workspace_path: Some("D:\\笔记\\工作区".to_string()),
            theme: "dark".to_string(),
            font_size: 17,
            editor_mode: "split".to_string(),
            auto_save: false,
            left_width: 300.0,
            right_width: 180.5,
        };
        let app_text = serialize_app_config_toml(&app);
        assert!(app_text.contains("# 外观主题"));
        assert!(app_text.contains("# 默认编辑模式"));
        assert!(app_text.contains("workspacePath = \"D:\\\\笔记\\\\工作区\""));
        let parsed_app = parse_app_config_toml(&app_text).unwrap();
        assert_eq!(parsed_app.workspace_path, app.workspace_path);
        assert_eq!(parsed_app.theme, app.theme);
        assert_eq!(parsed_app.font_size, app.font_size);
        assert_eq!(parsed_app.editor_mode, app.editor_mode);
        assert_eq!(parsed_app.auto_save, app.auto_save);
        assert_eq!(parsed_app.left_width, app.left_width);
        assert_eq!(parsed_app.right_width, app.right_width);

        // 默认配置中被注释掉的 workspacePath 应解析为 None。
        let default_text = serialize_app_config_toml(&AppConfig::default());
        assert!(parse_app_config_toml(&default_text)
            .unwrap()
            .workspace_path
            .is_none());

        // 工作区配置：数组、带反斜杠的路径键与阅读进度数字。
        let workspace = WorkspaceConfig {
            last_file: Some("D:\\笔记\\工作区\\a.md".to_string()),
            expanded_dirs: vec![
                "D:\\笔记\\工作区\\目录".to_string(),
                "D:\\笔记\\工作区\\目录2".to_string(),
            ],
            reading_progress: BTreeMap::from([
                ("D:\\笔记\\工作区\\a.md".to_string(), 40usize),
                ("D:\\笔记\\工作区\\b.md".to_string(), 1usize),
            ]),
        };
        let workspace_text = serialize_workspace_config_toml(&workspace);
        assert!(workspace_text.contains("# 文件树中已展开的文件夹路径列表"));
        assert!(workspace_text.contains("# 每个 Markdown 文件的浏览进度"));
        let parsed_workspace = parse_workspace_config_toml(&workspace_text).unwrap();
        assert_eq!(parsed_workspace.last_file, workspace.last_file);
        assert_eq!(parsed_workspace.expanded_dirs, workspace.expanded_dirs);
        assert_eq!(parsed_workspace.reading_progress, workspace.reading_progress);

        // 空工作区配置中注释掉的 lastFile 同样解析为 None。
        let default_workspace_text = serialize_workspace_config_toml(&WorkspaceConfig::default());
        assert!(parse_workspace_config_toml(&default_workspace_text)
            .unwrap()
            .last_file
            .is_none());
    }
}

/// 应用入口：注册打开链接/文件对话框插件，并暴露所有后端命令。
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(WorkspaceWatcherState::default())
        .invoke_handler(tauri::generate_handler![
            load_app_config,
            save_app_config,
            load_workspace_config,
            save_workspace_config,
            scan_workspace,
            read_file,
            write_file,
            create_note,
            create_folder,
            rename_entry,
            delete_entry,
            search_workspace,
            watch_workspace,
            unwatch_workspace
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
