<h1 align="center">
  <img src="./public/sinote.svg" alt="" width="128" height="128" /><br />
  Sinote
</h1>

<p align="center">
  <strong>思念，思考，思记。</strong><br />
  一款轻量、开源的 Markdown 笔记应用
</p>

<p align="center">
  基于 Rust、Tauri 2、React 与 TypeScript 构建
</p>

<p align="center">
  <a href="https://github.com/the-shop/mitnc/blob/main/LICENSE">
    <img src="https://img.shields.io/badge/License-MITNC--1.0-red.svg" alt="License: MITNC-1.0" />
  </a>
  <img src="https://img.shields.io/badge/Rust-stable-000000?logo=rust&logoColor=white" alt="Rust stable" />
  <img src="https://img.shields.io/badge/Tauri-2-24C8D8?logo=tauri&logoColor=white" alt="Tauri 2" />
  <img src="https://img.shields.io/badge/React-TypeScript-3178C6?logo=typescript&logoColor=white" alt="React and TypeScript" />
</p>

- **当前项目处于beta阶段，功能尚未完善**
## [下载安装](https://github.com/letmuts/sinote/releases)

## 开发与构建
需要安装以下依赖：

- Git
- Node.js LTS（建议 Node 22，至少满足 Vite 8 的要求）
- pnpm（项目使用 pnpm 和 pnpm-lock.yaml）
- Rust 稳定版工具链
```
# 安装或更新 Rust
rustup default stable

# 启用 pnpm
corepack enable
# 或使用 npm 安装
npm install -g pnpm
```


构建：

```bash
pnpm install
pnpm tauri build
```
## 特性
- 支持阅读进度保存
- 标题目录
- 三种模式：源码模式、双栏、实时编辑模式
- 


## 快捷键

| 快捷键 | 功能 |
| --- | --- |
| `Ctrl/Cmd + S` | 保存当前笔记 |
| `Ctrl/Cmd + N` | 新建笔记 |
| `Ctrl/Cmd + K` | 聚焦搜索栏 |
| `Esc` | 关闭菜单 / 弹窗 / 搜索面板 |

## 开发计划
见[version.md](doc/version.md)


## License
[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](https://github.com/the-shop/mitnc/blob/main/LICENSE)
