<h1 align="center">Sinote</h1>

<p align="center">思念，思考，思记。</p>

<p align="center">
  Sinote是一款开源的轻量Markdown笔记软件，基于Rust Tauri 2 + React + TypeScript 构建。
</p>

<p align="center">
  <a href="https://github.com/the-shop/mitnc/blob/main/LICENSE">
    <img src="https://img.shields.io/badge/License-MITNC--1.0-red.svg" alt="License: MITNC-1.0" />
  </a>
</p>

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
