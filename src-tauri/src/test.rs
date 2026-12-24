//! 后端单元测试：覆盖文件生命周期、路径安全和扫描/搜索过滤规则。

use super::*;
use notify::event::{CreateKind, DataChange, MetadataKind, RenameMode, RemoveKind};
use std::collections::BTreeMap;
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
    fs::create_dir_all(dir.join("node_modules")).unwrap();
    fs::write(dir.join("a.md"), "# Alpha\nsome needle here\n").unwrap();
    fs::write(dir.join("sub/needle.md"), "body\n").unwrap();
    fs::write(dir.join("ignore.txt"), "needle\n").unwrap();
    fs::write(dir.join(".hidden/secret.md"), "needle\n").unwrap();
    fs::write(dir.join(".hidden.md"), "needle\n").unwrap();
    fs::write(dir.join("node_modules/dep.md"), "needle\n").unwrap();

    // 文件树包含可见文件夹与 Markdown 文件；隐藏 Markdown 文件保留，隐藏目录被忽略。
    let tree = scan_workspace_impl(&ws).unwrap();
    assert_eq!(tree.len(), 3);
    assert!(tree[0].is_dir);
    assert_eq!(tree[0].name, "sub");
    assert_eq!(tree[1].name, ".hidden.md");
    assert_eq!(tree[2].name, "a.md");

    // 扫描会为缺少 uuid 的 Markdown 文件（包括隐藏文件）补充 Frontmatter，正文命中行号相应后移。
    let hidden_content = fs::read_to_string(dir.join(".hidden.md")).unwrap();
    assert!(hidden_content.starts_with("---\n"));
    assert!(hidden_content.contains("uuid: "));
    let search_state = SearchState::default();
    let hits = search_workspace_impl(&ws, "needle", &search_state, 0).unwrap();
    assert!(hits.iter().any(|h| h.rel_path == "sub/needle.md" && h.kind == "file"));
    assert!(hits.iter().any(|h| h.rel_path == ".hidden.md" && h.kind == "content"));
    assert!(hits.iter().any(|h| h.rel_path == "a.md" && h.line == Some(6)));
    assert!(!hits.iter().any(|h| {
        h.rel_path.contains("ignore")
            || h.rel_path.starts_with(".hidden/")
            || h.rel_path.contains("node_modules")
    }));

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn search_cache_updates_and_per_file_limit() {
    let dir = setup_workspace();
    let ws = dir.to_string_lossy().to_string();
    let root = dir.clone();

    // 单文件最多返回 10 条命中。
    let mut many = String::new();
    for i in 1..=15 {
        many.push_str(&format!("needle line {i}\n"));
    }
    let many_path = dir.join("many.md");
    fs::write(&many_path, &many).unwrap();
    let state = SearchState::default();
    let hits = search_workspace_impl(&ws, "needle", &state, 0).unwrap();
    assert_eq!(hits.len(), MAX_HITS_PER_FILE);
    assert!(hits.iter().all(|hit| hit.line.is_some()));

    // 模拟 watcher 的 modify 事件：缓存条目增量更新后应反映新内容。
    fs::write(&many_path, "needle changed\nneedle second\n").unwrap();
    update_search_cache_entries(
        &state.cache,
        &root,
        &[many_path.to_string_lossy().to_string()],
    );
    let hits = search_workspace_impl(&ws, "needle", &state, 0).unwrap();
    assert_eq!(hits.len(), 2);
    assert_eq!(hits[0].line, Some(1));
    assert!(hits[0].snippet.contains("changed"));

    // 模拟 watcher 的 remove 事件：条目被移除。
    fs::remove_file(&many_path).unwrap();
    update_search_cache_entries(
        &state.cache,
        &root,
        &[many_path.to_string_lossy().to_string()],
    );
    let hits = search_workspace_impl(&ws, "needle", &state, 0).unwrap();
    assert!(hits.is_empty());

    // 超过 5MB 的 Markdown 文件不参与搜索。
    let big_path = dir.join("big.md");
    fs::write(&big_path, vec![b'a'; (MAX_SEARCHABLE_FILE_BYTES + 1) as usize]).unwrap();
    update_search_cache_entries(
        &state.cache,
        &root,
        &[big_path.to_string_lossy().to_string()],
    );
    let hits = search_workspace_impl(&ws, "aaa", &state, 0).unwrap();
    assert!(hits.is_empty());

    // 过期请求 ID 应立即提前结束并返回空结果。
    fs::write(dir.join("note.md"), "fresh needle\n").unwrap();
    let cancelled_state = SearchState::default();
    cancelled_state.latest_request_id.store(2, Ordering::Relaxed);
    let hits = search_workspace_impl(&ws, "needle", &cancelled_state, 1).unwrap();
    assert!(hits.is_empty());

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn watcher_event_classification_and_filter() {
    // 事件语义映射：内容/元数据修改不触发文件树重扫，结构性变化及不明确事件保守重扫。
    assert_eq!(
        classify_event(EventKind::Create(CreateKind::File)),
        ("create", true)
    );
    assert_eq!(
        classify_event(EventKind::Modify(ModifyKind::Data(DataChange::Content))),
        ("modify", false)
    );
    assert_eq!(
        classify_event(EventKind::Modify(ModifyKind::Metadata(MetadataKind::WriteTime))),
        ("modify", false)
    );
    assert_eq!(
        classify_event(EventKind::Modify(ModifyKind::Name(RenameMode::Both))),
        ("rename", true)
    );
    assert_eq!(
        classify_event(EventKind::Modify(ModifyKind::Any)),
        ("other", true)
    );
    assert_eq!(
        classify_event(EventKind::Modify(ModifyKind::Other)),
        ("other", true)
    );
    assert_eq!(classify_event(EventKind::Any), ("any", true));
    assert_eq!(
        classify_event(EventKind::Remove(RemoveKind::File)),
        ("remove", true)
    );

    // 路径过滤：隐藏目录、依赖目录与非 Markdown 隐藏文件忽略；隐藏 Markdown 文件保留。
    let dir = setup_workspace();
    fs::create_dir_all(dir.join(".hidden")).unwrap();
    fs::create_dir_all(dir.join(".git")).unwrap();
    fs::create_dir_all(dir.join("node_modules")).unwrap();
    fs::write(dir.join(".draft.md"), "draft\n").unwrap();
    let relevant = |relative: &str| is_relevant_event_path(&dir.join(relative), &dir);
    assert!(relevant("note.md"));
    assert!(relevant(".draft.md"));
    assert!(relevant("sub/note.md"));
    assert!(!relevant(".sinote.toml"));
    assert!(!relevant(".hidden/secret.md"));
    assert!(!relevant(".hidden"));
    assert!(!relevant(".git"));
    assert!(!relevant("node_modules/pkg/readme.md"));
    assert!(!relevant("target/doc.md"));

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn config_defaults_are_owned_by_backend() {
    // 默认值集中在 config_manager，前端不再维护副本。
    let default_app = AppConfig::default().normalized();
    assert_eq!(default_app.theme, "system");
    assert_eq!(default_app.font_size, 15);
    assert_eq!(default_app.editor_mode, "live");
    assert!(default_app.auto_save);
    assert!(default_app.show_line_numbers);
    assert_eq!(default_app.left_width, 240.0);
    assert_eq!(default_app.right_width, 220.0);

    // 非法字段会被后端规范化回默认值。
    let invalid = AppConfig {
        workspace_path: Some(String::new()),
        theme: "unknown".to_string(),
        font_size: 0,
        editor_mode: "unknown".to_string(),
        auto_save: false,
        show_line_numbers: false,
        left_width: -10.0,
        right_width: f64::NAN,
    }
    .normalized();
    assert!(invalid.workspace_path.is_none());
    assert_eq!(invalid.theme, "system");
    assert_eq!(invalid.font_size, 15);
    assert_eq!(invalid.editor_mode, "live");
    assert_eq!(invalid.left_width, 240.0);
    assert_eq!(invalid.right_width, 220.0);

    // 工作区配置同样由后端规范化：空路径清除、阅读进度至少为第 1 行。
    let workspace = WorkspaceConfig {
        last_file: Some(String::new()),
        expanded_dirs: Vec::new(),
        reading_progress: BTreeMap::from([("a.md".to_string(), 0)]),
        file_view_modes: BTreeMap::from([
            ("a.md".to_string(), "invalid".to_string()),
            ("b.md".to_string(), "split".to_string()),
        ]),
    }
    .normalized();
    assert!(workspace.last_file.is_none());
    assert_eq!(workspace.reading_progress.get("a.md"), Some(&1));
    assert!(!workspace.file_view_modes.contains_key("a.md"));
    assert_eq!(workspace.file_view_modes.get("b.md").map(String::as_str), Some("split"));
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
        show_line_numbers: false,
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
    assert_eq!(parsed_app.show_line_numbers, app.show_line_numbers);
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
        file_view_modes: BTreeMap::from([
            ("D:\\笔记\\工作区\\a.md".to_string(), "split".to_string()),
            ("D:\\笔记\\工作区\\b.md".to_string(), "preview".to_string()),
        ]),
    };
    let workspace_text = serialize_workspace_config_toml(&workspace);
    assert!(workspace_text.contains("# 文件树中已展开的文件夹路径列表"));
    assert!(workspace_text.contains("# 每个 Markdown 文件的浏览进度"));
    assert!(workspace_text.contains("# 每个 Markdown 文件绑定的视图模式"));
    let parsed_workspace = parse_workspace_config_toml(&workspace_text).unwrap();
    assert_eq!(parsed_workspace.last_file, workspace.last_file);
    assert_eq!(parsed_workspace.expanded_dirs, workspace.expanded_dirs);
    assert_eq!(parsed_workspace.reading_progress, workspace.reading_progress);
    assert_eq!(parsed_workspace.file_view_modes, workspace.file_view_modes);

    // 空工作区配置中注释掉的 lastFile 同样解析为 None。
    let default_workspace_text = serialize_workspace_config_toml(&WorkspaceConfig::default());
    assert!(parse_workspace_config_toml(&default_workspace_text)
        .unwrap()
        .last_file
        .is_none());
}
