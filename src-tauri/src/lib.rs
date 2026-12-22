//! Sinote 的 Tauri 后端。
//!
//! 负责应用配置持久化、工作区目录扫描、Markdown 文件读写、
//! 文件树管理与全文搜索。所有文件操作都会校验目标路径必须位于当前工作区内。
//! 

use notify::event::ModifyKind;
use notify::{EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use tauri::Emitter;
use uuid::Uuid;

/// 单次搜索最多返回的结果数量，避免大工作区一次返回过多数据。
const MAX_SEARCH_HITS: usize = 200;

mod config_manager;

pub use config_manager::{AppConfig, WorkspaceConfig};
#[cfg(test)]
use config_manager::{
    parse_app_config_toml, parse_workspace_config_toml, serialize_app_config_toml,
    serialize_workspace_config_toml,
};

/// 工作区文件系统事件通知负载，发送给前端用于刷新文件树和检查外部修改。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct FsEventPayload {
    /// 事件类型：create / modify / remove / rename / any / other。
    kind: String,
    /// 发生变化的绝对路径列表（已按忽略规则过滤）。
    paths: Vec<String>,
    /// 是否影响文件树结构（新建、删除、重命名等）。
    /// 前端仅在为 true 时重新扫描文件树，普通内容修改只检查当前打开文件。
    tree_changed: bool,
}

/// 后台目录监听器状态：保存当前工作区的 watcher，替换或退出时自动释放。
#[derive(Default)]
struct WorkspaceWatcherState {
    watcher: Mutex<Option<RecommendedWatcher>>,
}

/// 判断目录名称是否属于工作区中需要忽略的目录：隐藏目录、`node_modules` 与 `target`。
///
/// 文件树扫描、Markdown 文件收集与目录监听共用这一规则；
/// 隐藏 Markdown 文件（如 `.draft.md`）仍作为普通笔记保留。
pub(crate) fn is_ignored_dir_name(name: &str) -> bool {
    name.starts_with('.') || name == "node_modules" || name == "target"
}

/// 判断文件系统事件路径是否位于需要关注的工作区范围内。
///
/// 与文件树、搜索共用同一套忽略目录规则：
/// - 位于被忽略目录（隐藏目录、`node_modules`、`target`）下的路径全部忽略；
/// - 隐藏目录本身的事件忽略；
/// - 隐藏文件只关注 Markdown 笔记（如 `.draft.md`），
///   其余隐藏文件（如 `.sinote.toml`、系统元数据文件）忽略。
fn is_relevant_event_path(path: &Path, root: &Path) -> bool {
    let Ok(rel) = path.strip_prefix(root) else {
        // 路径表示形式不一致时保守放行，由前端按实际路径过滤。
        return true;
    };
    let mut components = rel.components().peekable();
    while let Some(component) = components.next() {
        let Component::Normal(name) = component else {
            continue;
        };
        let name = name.to_string_lossy();
        if components.peek().is_none() {
            // 最后一段需要区分隐藏目录、隐藏 Markdown 文件与其他隐藏文件。
            if is_ignored_dir_name(&name) {
                return name.starts_with('.') && has_md_extension(path) && !path.is_dir();
            }
            return true;
        }
        if is_ignored_dir_name(&name) {
            return false;
        }
    }
    false
}

/// 将 notify 事件类型映射为前端使用的 `kind` 与 `tree_changed`。
///
/// 只有结构性变化（新建、删除、重命名，以及语义不明确的 Any/Other）才需要前端重扫文件树；
/// 普通内容/元数据修改只需检查当前打开文件。
fn classify_event(kind: EventKind) -> (&'static str, bool) {
    match kind {
        EventKind::Create(_) => ("create", true),
        EventKind::Modify(ModifyKind::Name(_)) => ("rename", true),
        EventKind::Modify(ModifyKind::Data(_)) | EventKind::Modify(ModifyKind::Metadata(_)) => {
            ("modify", false)
        }
        // 平台或文件系统无法区分具体修改类型时保守按结构性变化处理，避免漏刷文件树。
        EventKind::Modify(ModifyKind::Any) | EventKind::Modify(ModifyKind::Other) => {
            ("other", true)
        }
        EventKind::Remove(_) => ("remove", true),
        EventKind::Any => ("any", true),
        _ => ("other", true),
    }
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
            // 细化事件语义：只有新建、删除、重命名（以及语义不明确的修改/未知事件）
            // 会改变文件树结构；普通内容修改不需要前端重扫整棵文件树。
            let (kind, tree_changed) = classify_event(event.kind);
            let _ = app_handle.emit(
                "workspace-fs-event",
                FsEventPayload {
                    kind: kind.to_string(),
                    paths,
                    tree_changed,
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
            // 隐藏目录与构建/依赖目录在扫描阶段统一忽略（与目录监听规则一致）。
            if is_ignored_dir_name(&name) {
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

/// 递归收集工作区内所有 Markdown 文件，跳过隐藏目录、构建/依赖目录与符号链接。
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
        if file_type.is_dir() {
            let name = entry.file_name().to_string_lossy().to_string();
            // 与文件树扫描、目录监听共用同一忽略目录规则。
            if is_ignored_dir_name(&name) {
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

#[cfg(test)]
mod test;

/// 应用入口：注册打开链接/文件对话框插件，并暴露所有后端命令。
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(WorkspaceWatcherState::default())
        .invoke_handler(tauri::generate_handler![
            config_manager::load_app_config,
            config_manager::save_app_config,
            config_manager::load_workspace_config,
            config_manager::save_workspace_config,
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
