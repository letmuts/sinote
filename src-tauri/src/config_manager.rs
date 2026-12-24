//! 应用配置与工作区配置管理。
//!
//! 本模块是配置默认值的唯一来源：
//! - 主程序配置保存在程序数据目录的 `config.toml`；
//! - 工作区配置保存在工作区根目录的 `.sinote.toml`；
//! - 首次启动时兼容迁移旧版 `settings.json`。
//!
//! 前端只负责展示与调用命令，不再维护任何默认配置值。

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use tauri::Manager;

use crate::canonical_workspace;

/// 主程序配置文件名，存放在程序数据目录。
const APP_CONFIG_FILE: &str = "config.toml";
/// 工作区配置文件名，存放在工作区根目录；以点开头可被目录监听与文件树自动忽略。
const WORKSPACE_CONFIG_FILE: &str = ".sinote.toml";

/// 以下为配置字段缺失或非法时使用的默认值，前端统一使用后端返回的结果。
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
fn default_show_line_numbers() -> bool {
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
    #[serde(default = "default_show_line_numbers")]
    pub show_line_numbers: bool,
    #[serde(default = "default_left_width")]
    pub left_width: f64,
    #[serde(default = "default_right_width")]
    pub right_width: f64,
}

impl AppConfig {
    /// 将各字段纠正到合法范围，避免损坏或手改后的配置传入前端。
    pub fn normalized(mut self) -> Self {
        if !matches!(self.theme.as_str(), "light" | "dark" | "system") {
            self.theme = default_theme();
        }
        if !matches!(self.editor_mode.as_str(), "edit" | "live" | "split" | "preview") {
            self.editor_mode = default_editor_mode();
        }
        if self.font_size == 0 {
            self.font_size = default_font_size();
        }
        if !self.left_width.is_finite() || self.left_width <= 0.0 {
            self.left_width = default_left_width();
        }
        if !self.right_width.is_finite() || self.right_width <= 0.0 {
            self.right_width = default_right_width();
        }
        self.workspace_path = self.workspace_path.filter(|path| !path.is_empty());
        self
    }
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            workspace_path: None,
            theme: default_theme(),
            font_size: default_font_size(),
            editor_mode: default_editor_mode(),
            auto_save: default_auto_save(),
            show_line_numbers: default_show_line_numbers(),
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
    /// 每个 Markdown 文件绑定的视图模式：键为文件绝对路径，值为 edit/live/split/preview。
    #[serde(default)]
    pub file_view_modes: BTreeMap<String, String>,
}

impl WorkspaceConfig {
    /// 规范化工作区配置：过滤空文件路径，并把阅读进度修正为合法的 1 起始行号，
    /// 同时丢弃非法的单文件视图模式记录。
    pub fn normalized(mut self) -> Self {
        self.last_file = self.last_file.filter(|path| !path.is_empty());
        self.reading_progress = self
            .reading_progress
            .into_iter()
            .map(|(path, line)| (path, line.max(1)))
            .collect();
        self.file_view_modes.retain(|path, mode| {
            !path.is_empty()
                && matches!(mode.as_str(), "edit" | "live" | "split" | "preview")
        });
        self
    }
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
    #[serde(default = "default_show_line_numbers")]
    show_line_numbers: bool,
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
pub(crate) fn serialize_app_config_toml(config: &AppConfig) -> String {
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

    out.push_str("# 是否显示编辑器行号：true（显示）/ false（隐藏）\n");
    out.push_str(&format!(
        "showLineNumbers = {}\n\n",
        config.show_line_numbers
    ));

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
pub(crate) fn serialize_workspace_config_toml(config: &WorkspaceConfig) -> String {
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
        out.push_str(&format!("{} = {}\n", toml_quote(path), line));
    }

    out.push_str("\n# 每个 Markdown 文件绑定的视图模式（edit / live / split / preview）\n");
    out.push_str("[fileViewModes]\n");
    for (path, mode) in &config.file_view_modes {
        out.push_str(&format!("{} = {}\n", toml_quote(path), toml_quote(mode)));
    }

    out
}

/// 解析 AppConfig TOML；解析失败时返回 None。
pub(crate) fn parse_app_config_toml(raw: &str) -> Option<AppConfig> {
    toml::from_str::<AppConfig>(raw).ok()
}

/// 解析 WorkspaceConfig TOML；解析失败时返回 None。
pub(crate) fn parse_workspace_config_toml(raw: &str) -> Option<WorkspaceConfig> {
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
/// 默认值由后端统一补齐与校验；若新的 TOML 配置不存在，会尝试从旧版 settings.json 迁移。
#[tauri::command]
pub fn load_app_config(app: tauri::AppHandle) -> AppConfig {
    let path = match app_config_path(&app) {
        Ok(path) => path,
        Err(_) => return AppConfig::default().normalized(),
    };

    if let Ok(raw) = fs::read_to_string(&path) {
        if let Some(config) = parse_app_config_toml(&raw) {
            return config.normalized();
        }
    }

    // 新配置不存在或无法解析：尝试兼容迁移旧版 settings.json。
    if let Some(legacy) = find_legacy_config(&app) {
        let app_config = AppConfig {
            workspace_path: legacy.workspace_path.filter(|path| !path.is_empty()),
            theme: legacy.theme,
            font_size: legacy.font_size,
            editor_mode: legacy.editor_mode,
            auto_save: legacy.auto_save,
            show_line_numbers: legacy.show_line_numbers,
            left_width: legacy.left_width,
            right_width: legacy.right_width,
        }
        .normalized();
        let workspace_config = WorkspaceConfig {
            last_file: legacy.last_file.filter(|path| !path.is_empty()),
            expanded_dirs: legacy.expanded_dirs,
            reading_progress: legacy.reading_progress,
            file_view_modes: BTreeMap::new(),
        }
        .normalized();
        let _ = write_app_config_file(&app, &app_config);
        if let Some(workspace) = app_config.workspace_path.as_deref() {
            // 仅在工作区目录存在时写入工作区配置；失败不影响启动。
            let _ = write_workspace_config_file(workspace, &workspace_config);
        }
        return app_config;
    }

    let default_config = AppConfig::default().normalized();
    // 首次启动时创建带注释的默认主程序配置文件。
    let _ = write_app_config_file(&app, &default_config);
    default_config
}

/// 前端可调用的命令：保存主程序配置到程序数据目录 `config.toml`。
#[tauri::command]
pub fn save_app_config(app: tauri::AppHandle, config: AppConfig) -> Result<(), String> {
    write_app_config_file(&app, &config.normalized())
}

/// 前端可调用的命令：读取工作区配置 `<工作区>/.sinote.toml`。
/// 文件不存在时返回默认配置并生成带注释的默认文件。
#[tauri::command]
pub fn load_workspace_config(workspace: String) -> Result<WorkspaceConfig, String> {
    let path = workspace_config_path(&workspace)?;
    if let Ok(raw) = fs::read_to_string(&path) {
        if let Some(config) = parse_workspace_config_toml(&raw) {
            return Ok(config.normalized());
        }
    }
    let default_config = WorkspaceConfig::default().normalized();
    let _ = write_workspace_config_file(&workspace, &default_config);
    Ok(default_config)
}

/// 前端可调用的命令：保存工作区配置到 `<工作区>/.sinote.toml`。
#[tauri::command]
pub fn save_workspace_config(workspace: String, config: WorkspaceConfig) -> Result<(), String> {
    write_workspace_config_file(&workspace, &config.normalized())
}
