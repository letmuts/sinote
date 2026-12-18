//! Sinote 的 Tauri 后端。
//!
//! 负责应用配置持久化、工作区目录扫描、Markdown 文件读写、
//! 文件树管理与全文搜索。所有文件操作都会校验目标路径必须位于当前工作区内。

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use tauri::Manager;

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

/// 应用配置，最终序列化保存在系统应用配置目录的 `settings.json` 中。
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
    #[serde(default)]
    pub last_file: Option<String>,
    #[serde(default)]
    pub expanded_dirs: Vec<String>,
    #[serde(default = "default_left_width")]
    pub left_width: f64,
    #[serde(default = "default_right_width")]
    pub right_width: f64,
    /// 每个 Markdown 文件的浏览进度：键为文件绝对路径，值为 1 起始的行号。
    #[serde(default)]
    pub reading_progress: BTreeMap<String, usize>,
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            workspace_path: None,
            theme: default_theme(),
            font_size: default_font_size(),
            editor_mode: default_editor_mode(),
            auto_save: default_auto_save(),
            last_file: None,
            expanded_dirs: Vec::new(),
            left_width: default_left_width(),
            right_width: default_right_width(),
            reading_progress: BTreeMap::new(),
        }
    }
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

/// 主配置路径：与主程序可执行文件位于同一目录（便携式配置优先）。
fn primary_settings_path() -> Result<PathBuf, String> {
    let exe = std::env::current_exe().map_err(|e| format!("无法获取程序路径：{e}"))?;
    let dir = exe
        .parent()
        .ok_or_else(|| "无法获取主程序所在目录".to_string())?;
    Ok(dir.join("settings.json"))
}

/// 后备配置路径：当前用户的系统应用配置目录。
/// 当主程序安装在只读目录（如 Program Files）时，改用该目录保存配置。
fn fallback_settings_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("无法获取用户配置目录：{e}"))?;
    Ok(dir.join("settings.json"))
}

/// 读取单个配置文件及其修改时间；文件不存在、无法读取或格式损坏时返回 None。
fn read_config_file(path: &Path) -> Option<(AppConfig, std::time::SystemTime)> {
    let modified = fs::metadata(path)
        .ok()
        .and_then(|meta| meta.modified().ok())
        .unwrap_or(std::time::SystemTime::UNIX_EPOCH);
    let raw = fs::read_to_string(path).ok()?;
    let config = serde_json::from_str::<AppConfig>(&raw).ok()?;
    Some((config, modified))
}

/// 读取应用配置：
/// 同时检查主程序同目录与用户配置目录两个候选文件，优先采用修改时间较新的有效配置。
/// 这样便携模式优先使用同目录配置，安装到只读目录时则使用用户目录中的后备配置。
#[tauri::command]
fn load_config(app: tauri::AppHandle) -> AppConfig {
    let primary = primary_settings_path()
        .ok()
        .and_then(|path| read_config_file(&path));
    let fallback = fallback_settings_path(&app)
        .ok()
        .and_then(|path| read_config_file(&path));
    match (primary, fallback) {
        (Some((primary_config, primary_time)), Some((fallback_config, fallback_time))) => {
            if fallback_time > primary_time {
                fallback_config
            } else {
                primary_config
            }
        }
        (Some((config, _)), None) | (None, Some((config, _))) => config,
        (None, None) => AppConfig::default(),
    }
}

/// 将应用配置（含工作区信息、界面设置与各文件浏览进度）写入磁盘。
/// 优先写入主程序同目录；若该目录不可写（权限不足），自动回退到当前用户配置目录。
#[tauri::command]
fn save_config(app: tauri::AppHandle, config: AppConfig) -> Result<(), String> {
    let raw = serde_json::to_string_pretty(&config)
        .map_err(|e| format!("无法序列化配置：{e}"))?;

    if let Ok(primary) = primary_settings_path() {
        if fs::write(&primary, &raw).is_ok() {
            return Ok(());
        }
    }

    let fallback = fallback_settings_path(&app)?;
    if let Some(parent) = fallback.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("无法创建用户配置目录：{e}"))?;
    }
    fs::write(&fallback, raw).map_err(|e| format!("无法保存配置：{e}"))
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

/// 扫描工作区目录树的内部实现，便于单元测试直接调用。
fn scan_workspace_impl(workspace: &str) -> Result<Vec<TreeNode>, String> {
    canonical_workspace(workspace)?;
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
    fs::write(&new_path, "").map_err(|e| format!("无法创建笔记：{e}"))?;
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

        // 搜索应命中文件名与正文，同时忽略非 Markdown 文件和隐藏目录。
        let hits = search_workspace_impl(&ws, "needle").unwrap();
        assert!(hits.iter().any(|h| h.rel_path == "sub/needle.md" && h.kind == "file"));
        assert!(hits.iter().any(|h| h.rel_path == "a.md" && h.line == Some(2)));
        assert!(!hits.iter().any(|h| h.rel_path.contains("ignore") || h.rel_path.contains(".hidden")));

        let _ = fs::remove_dir_all(&dir);
    }
}

/// 应用入口：注册打开链接/文件对话框插件，并暴露所有后端命令。
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            load_config,
            save_config,
            scan_workspace,
            read_file,
            write_file,
            create_note,
            create_folder,
            rename_entry,
            delete_entry,
            search_workspace
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
