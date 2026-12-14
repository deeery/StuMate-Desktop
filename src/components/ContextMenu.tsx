/**
 * 通用右键菜单（分场景自定义菜单的基建）。
 *
 * 场景分工（v1.7.31）：
 *   · 知识库树 —— KnowledgePage 自带的 .kb-menu（先于本组件存在，行为不变）
 *   · 课表格子 —— WeekPage 右键直接进编辑（场景行为，无需菜单）
 *   · 便签行   —— 本组件（编辑 / 复制内容 / 删除）
 *   · 其它区域 —— main.tsx 兜底 preventDefault（可编辑控件除外，见那里的注释）
 *
 * 实现约定：
 *   · fixed 定位，位置做视口钳制（右/下边缘贴边时不翻转出屏）；
 *   · 蒙层捕获 mousedown / contextmenu / Escape 关闭——蒙层本身透明，
 *     只为拦截「点别处关菜单」这一件事；
 *   · 复用 .ctx-menu 样式（app.css，与 .kb-menu 同源），不另起一套；
 *   · 不做淡入淡出：菜单是即时反馈 UI，与 .kb-menu 同为秒开秒关。
 */

import { useEffect, useLayoutEffect, useRef } from "react";

export interface MenuItem {
  label: string;
  danger?: boolean;
  onClick: () => void;
}

export function ContextMenu({
  x,
  y,
  items,
  onClose,
}: {
  x: number;
  y: number;
  items: MenuItem[];
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);

  // 视口钳制：按实际尺寸把左上角往回挪，贴右/下边缘时不翻出屏幕。
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const nx = Math.max(4, Math.min(x, window.innerWidth - rect.width - 4));
    const ny = Math.max(4, Math.min(y, window.innerHeight - rect.height - 4));
    if (nx !== x || ny !== y) {
      el.style.left = `${nx}px`;
      el.style.top = `${ny}px`;
    }
  }, [x, y]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  return (
    <>
      <div
        style={{ position: "fixed", inset: 0, zIndex: 59 }}
        onMouseDown={onClose}
        onContextMenu={(e) => {
          e.preventDefault();
          onClose();
        }}
      />
      <div
        ref={ref}
        className="ctx-menu"
        style={{ left: x, top: y }}
        onMouseDown={(e) => e.stopPropagation()}
        onContextMenu={(e) => e.preventDefault()}
      >
        {items.map((item) => (
          <button
            key={item.label}
            className={item.danger ? "danger" : undefined}
            onClick={() => {
              onClose();
              item.onClick();
            }}
          >
            {item.label}
          </button>
        ))}
      </div>
    </>
  );
}
