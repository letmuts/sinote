/**
 * 右栏大纲组件。
 * 根据标题级别缩进展示，点击条目可跳转到编辑区或预览区对应位置，
 * 当前阅读位置对应的条目会高亮显示。
 */
import type { OutlineItem } from "../types";

interface OutlineProps {
  items: OutlineItem[];
  /** 当前高亮的大纲条目 id。 */
  activeId: string | null;
  onSelect: (item: OutlineItem) => void;
}

export function Outline({ items, activeId, onSelect }: OutlineProps) {
  // 文档没有标题时显示空状态提示。
  if (items.length === 0) {
    return (
      <div className="outline-empty">
        <div>暂无大纲</div>
        <div className="outline-empty-hint">使用 # 标题即可在这里生成大纲</div>
      </div>
    );
  }

  return (
    <nav className="outline-list" aria-label="文档大纲">
      {items.map((item) => (
        // 按标题级别（1-6）逐级增加左侧缩进。
        <button
          key={item.id}
          type="button"
          className={`outline-item level-${item.level} ${activeId === item.id ? "active" : ""}`}
          style={{ paddingLeft: 14 + (item.level - 1) * 14 }}
          title={item.text}
          onClick={() => onSelect(item)}
        >
          <span className="outline-marker" />
          <span className="outline-text">{item.text}</span>
        </button>
      ))}
    </nav>
  );
}
