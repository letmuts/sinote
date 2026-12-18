import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
// 未安装 @types/node 时导入 node:process 会产生类型错误，此处忽略。
// @ts-expect-error type error without @types/node package
import process from "node:process";

// Tauri 开发主机地址（由 tauri dev 注入），用于远程调试/局域网开发。
const host = process.env.TAURI_DEV_HOST;

// Vite 配置：https://vite.dev/config/
export default defineConfig(() => ({
  plugins: [react()],

  // 以下选项针对 Tauri 开发模式调整，仅在 `tauri dev` / `tauri build` 时生效：
  // 1. 清屏会遮挡 Rust 编译错误，因此关闭
  clearScreen: false,
  // 2. Tauri 期望前端使用固定端口，端口被占用时直接报错退出
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. 忽略对 Rust 后端目录的监听，由 Tauri CLI 自行处理
      ignored: ["**/src-tauri/**"],
    },
  },
}));
