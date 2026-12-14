/**
 * 右侧 AI 贴合面板（v1.8.1-b）。
 *
 * 布局上它是 `.app-body` 的第三个孩子（侧栏 · 页面 · 本面板），通高、
 * 贴着右边缘 —— 「共享高度」就是靠 flex 拉伸天然成立的。展开时把页面
 * 压窄，收起时宽度回 0，尺寸过渡沿用 `.week-detail` 那套三硬点：
 * 外层只管宽度并裁切，内容包固定宽的 inner 不重排。
 *
 * v1.8.1-b：左缘可拖拽调宽（向外扩张，320–760px，双击复位 420），
 * 宽度记在 localStorage，下次打开保持。拖拽改的是面板上的
 * `--ai-dock-w` 行内变量 —— keyframes 与 inner 的固定宽都引用它，
 * 一处改、处处跟着走。
 *
 * 退场走 `usePresence`（120ms CSS + 40ms 兜底 = 160ms），与面板那一套同源。
 */

import { useRef, useState, type CSSProperties, type PointerEvent } from "react";
import { IconClose, IconAI } from "./Icons";
import { AiChat } from "./AiChat";
import { usePresence } from "./Presence";
import { closeAiPanel, useAiPanelOpen } from "../ai/panel";

const DEFAULT_W = 420;
const MIN_W = 320;
const MAX_W = 760;
const WIDTH_KEY = "stumate.aiDockW";

function loadWidth(): number {
  const n = Number(localStorage.getItem(WIDTH_KEY));
  return Number.isFinite(n) && n >= MIN_W && n <= MAX_W ? Math.floor(n) : DEFAULT_W;
}

const clampW = (w: number) => Math.min(MAX_W, Math.max(MIN_W, Math.round(w)));

export function AiDock() {
  const open = useAiPanelOpen();
  const presence = usePresence(open, 160);
  const [width, setWidth] = useState(loadWidth);
  const [dragging, setDragging] = useState(false);
  const drag = useRef<{ startX: number; startW: number; cur: number } | null>(null);

  if (!presence.mounted) return null;

  const onDown = (e: PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    drag.current = { startX: e.clientX, startW: width, cur: width };
    setDragging(true);
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    const w = clampW(d.startW + (d.startX - e.clientX));
    d.cur = w;
    setWidth(w);
  };
  const onUp = () => {
    const d = drag.current;
    if (!d) return;
    drag.current = null;
    setDragging(false);
    try {
      localStorage.setItem(WIDTH_KEY, String(d.cur));
    } catch {
      /* 存不进就算了，下次回默认宽 */
    }
  };

  const resetWidth = () => {
    setWidth(DEFAULT_W);
    try {
      localStorage.setItem(WIDTH_KEY, String(DEFAULT_W));
    } catch {
      /* 同上 */
    }
  };

  return (
    <aside
      className={`ai-dock${presence.leaving ? " leaving" : ""}${dragging ? " dragging" : ""}`}
      style={{ "--ai-dock-w": `${width}px` } as CSSProperties}
    >
      <div
        className="ai-dock-resizer"
        title="拖拽调整宽度 · 双击复位"
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onDoubleClick={resetWidth}
      />
      <div className="ai-dock-inner">
        <header className="ai-dock-head">
          <IconAI size={15} />
          <span className="ai-dock-title">AI 助手</span>
          <button
            className="icon-btn"
            title="收起 AI 面板"
            onClick={closeAiPanel}
          >
            <IconClose size={13} />
          </button>
        </header>
        <AiChat />
      </div>
    </aside>
  );
}
