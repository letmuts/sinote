/**
 * 渲染后 DOM 增强层：KaTeX 公式、Mermaid 图表、Wiki / 脚注 / 任务列表事件委托。
 * 预览面板与实时模式块级 Widget 共用本模块，保证交互和输出一致。
 */
import { openUrl } from "@tauri-apps/plugin-opener";
import type { MarkdownActions, MarkdownRenderContext } from "./context";

const enhancedCleanup = new WeakMap<HTMLElement, () => void>();
const katexCache = new Map<string, string>();
const mermaidCache = new Map<string, string>();
let mermaidRenderCounter = 0;

function setCacheCapped(cache: Map<string, string>, key: string, value: string, limit: number) {
  if (cache.size >= limit) {
    const first = cache.keys().next().value;
    if (first !== undefined) cache.delete(first);
  }
  cache.set(key, value);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

async function renderMathPlaceholders(root: HTMLElement, isCancelled: () => boolean) {
  const placeholders = Array.from(
    root.querySelectorAll<HTMLElement>("[data-tex]:not([data-tex-rendered])"),
  );
  if (placeholders.length === 0) return;

  let katex: typeof import("katex").default;
  try {
    katex = (await import("katex")).default;
  } catch (error) {
    for (const el of placeholders) {
      el.classList.add("md-math-error");
      el.textContent = el.dataset.tex ?? "";
    }
    console.error("加载 KaTeX 失败", error);
    return;
  }
  if (isCancelled()) return;

  for (const el of placeholders) {
    if (isCancelled()) return;
    const tex = el.dataset.tex ?? "";
    const displayMode =
      el.dataset.display === "true" || el.classList.contains("md-math-block");
    const key = `${displayMode ? "block" : "inline"}\u0000${tex}`;
    try {
      let html = katexCache.get(key);
      if (html === undefined) {
        html = katex.renderToString(tex, {
          displayMode,
          throwOnError: false,
          strict: "ignore",
          trust: false,
          output: "html",
        });
        setCacheCapped(katexCache, key, html, 300);
      }
      el.innerHTML = html;
      el.dataset.texRendered = "true";
      el.classList.add("md-math-rendered");
    } catch (error) {
      el.classList.add("md-math-error");
      el.textContent = tex;
      console.error("KaTeX 渲染失败", error);
    }
  }
}

function currentMermaidTheme(ctx: MarkdownRenderContext): "dark" | "default" {
  let resolved = ctx.theme;
  if (!resolved || resolved === "system") {
    resolved =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-color-scheme: dark)").matches
        ? "dark"
        : document.documentElement.dataset.theme ?? "light";
  }
  return resolved === "dark" ? "dark" : "default";
}

async function renderMermaidBlocks(
  root: HTMLElement,
  ctx: MarkdownRenderContext,
  isCancelled: () => boolean,
) {
  const blocks = Array.from(root.querySelectorAll<HTMLElement>(".mermaid-block"));
  if (blocks.length === 0) return;

  const theme = currentMermaidTheme(ctx);
  let mermaid: typeof import("mermaid").default;
  try {
    mermaid = (await import("mermaid")).default;
  } catch (error) {
    for (const el of blocks) {
      el.classList.add("mermaid-error");
      el.textContent = `Mermaid 加载失败：${error instanceof Error ? error.message : String(error)}`;
    }
    return;
  }
  if (isCancelled()) return;

  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    theme,
  });

  for (const el of blocks) {
    if (isCancelled() || !el.isConnected) return;
    const source =
      el.dataset.mermaidSource ??
      el.querySelector(".mermaid-source")?.textContent ??
      "";
    if (!source.trim()) continue;
    if (el.dataset.mermaidRendered === theme) continue;
    const key = `${theme}\u0000${source}`;
    const cached = mermaidCache.get(key);
    if (cached !== undefined) {
      el.innerHTML = cached;
      el.dataset.mermaidRendered = theme;
      continue;
    }
    const id = `mermaid-${(ctx.renderId ?? "preview").replace(/[^a-zA-Z0-9_-]/g, "")}-${mermaidRenderCounter++}`;
    try {
      const result = await mermaid.render(id, source);
      if (isCancelled() || !el.isConnected) return;
      setCacheCapped(mermaidCache, key, result.svg, 100);
      el.innerHTML = result.svg;
      el.dataset.mermaidRendered = theme;
      el.classList.remove("mermaid-error");
      el.classList.add("mermaid-rendered");
    } catch (error) {
      if (isCancelled() || !el.isConnected) return;
      el.classList.add("mermaid-error");
      el.innerHTML =
        `<div class="mermaid-error-title">Mermaid 渲染失败</div>` +
        `<div class="mermaid-error-message">${escapeHtml(error instanceof Error ? error.message : String(error))}</div>` +
        `<pre class="mermaid-source">${escapeHtml(source)}</pre>`;
    }
  }
}

/**
 * 对渲染后的 Markdown 容器执行后处理，并绑定交互事件。
 * 返回清理函数，用于移除监听器并取消尚未完成的异步渲染。
 */
export function enhanceMarkdownDom(
  root: HTMLElement,
  ctx: MarkdownRenderContext,
  actions: MarkdownActions = {},
): () => void {
  enhancedCleanup.get(root)?.();
  let cancelled = false;
  const isCancelled = () => cancelled;

  const handleClick = (event: MouseEvent) => {
    const target = event.target as HTMLElement | null;
    if (!target) return;

    const checkbox = target.closest<HTMLInputElement>("input.task-list-checkbox");
    if (checkbox && root.contains(checkbox)) {
      event.preventDefault();
      const line = Number(checkbox.getAttribute("data-line"));
      if (Number.isFinite(line) && line > 0) {
        actions.toggleTask?.(line);
      }
      return;
    }

    const wiki = target.closest<HTMLAnchorElement>("a.wiki-link");
    if (wiki && root.contains(wiki)) {
      event.preventDefault();
      actions.openWiki?.(wiki.dataset.wikiTarget ?? "", wiki.dataset.wikiHeading || undefined);
      return;
    }

    const footnote = target.closest<HTMLAnchorElement>("a[data-footnote-label]");
    if (footnote && root.contains(footnote)) {
      event.preventDefault();
      actions.jumpToFootnote?.(footnote.dataset.footnoteLabel ?? "");
      return;
    }

    const anchor = target.closest<HTMLAnchorElement>("a");
    if (!anchor || !root.contains(anchor)) return;
    const href = anchor.getAttribute("href");
    if (!href) return;
    event.preventDefault();
    if (href.startsWith("#")) {
      const id = href.slice(1);
      if (!id) return;
      const localTarget =
        root.querySelector<HTMLElement>(`#${CSS.escape(id)}`) ??
        document.getElementById(id);
      localTarget?.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }
    if (actions.openUrl) {
      actions.openUrl(href);
    } else {
      void openUrl(href).catch((error) => {
        console.error("打开链接失败", error);
      });
    }
  };

  root.addEventListener("click", handleClick);
  void renderMathPlaceholders(root, isCancelled);
  void renderMermaidBlocks(root, ctx, isCancelled);

  const cleanup = () => {
    cancelled = true;
    root.removeEventListener("click", handleClick);
    if (enhancedCleanup.get(root) === cleanup) enhancedCleanup.delete(root);
  };
  enhancedCleanup.set(root, cleanup);
  return cleanup;
}

export function cleanupMarkdownDom(root: HTMLElement) {
  enhancedCleanup.get(root)?.();
}
