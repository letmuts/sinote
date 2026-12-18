// 发布构建时在 Windows 上隐藏额外的控制台窗口，请勿删除此行。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

/// 程序入口：调用 lib 中定义的 Tauri 应用启动逻辑。
fn main() {
    sinote_lib::run()
}
