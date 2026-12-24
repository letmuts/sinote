// 前端入口：挂载 React 应用到 #root 节点。
import React from "react";
import ReactDOM from "react-dom/client";
import "katex/dist/katex.min.css";
// 内置字体（离线可用）：英文 Roboto，中文思源黑体（Noto Sans SC，与思源黑体同源）
import "@fontsource-variable/roboto";
import "@fontsource-variable/noto-sans-sc";
import App from "./App";

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
