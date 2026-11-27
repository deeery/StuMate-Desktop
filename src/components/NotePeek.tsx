/**
 * 关联便签的悬停预览（v1.7.30）。
 *
 * 课表块右下角那几个色点（`.block-note-dots`）原来是 `title` 属性兜底 ——
 * 原生 tooltip 只有一行纯文本、两秒才弹出来，而且把所有便签标题用「、」
 * 串成一句话，看不出哪条是哪条。这里换成一张小卡：每条便签一行，左侧
 * 色条取自它自己的 `--note-N`（和便签页表格里的圆点同色号），右边标题 +
 * 正文前几十字。
 *
 * 为什么用 portal + fixed，而不是给点写一个 `:hover` 子元素：
 * 课程块 `.week-block` 是 `overflow: hidden`（课名要省略号截断），任何
 * 绝对定位的子元素都会被块边界裁掉；浮层又必须能超出块外、甚至超出
 * 右侧详情栏。所以挂到 `document.body` 上、按点的 `getBoundingClientRect()`
 * 定位。
 *
 * 为什么高度不测量：浮层贴着点的**上/下空间大的一侧**展开，`maxHeight`
 * 直接取那一侧剩余空间，超出的部分内部滚动。这样不需要等渲染完再量一次
 * 高度、也不会在靠近视口边缘时露一半出去。
 */

import { useCallback, useState } from "react";
import type { CSSProperties } from "react";
import { createPortal } from "react-dom";
import type { NoteEntity } from "../model/types";

/** 浮层宽度。和右列详情栏（268px）接近但不相等 —— 它是「瞟一眼」的，别做得比详情栏还宽 */
const PEEK_W = 248;
/** 与色点之间的缝 */
const GAP = 8;
/** 离视口边缘最少留多少 */
const EDGE = 8;

interface PeekState {
  notes: NoteEntity[];
  /** 已经算好的 fixed 定位（left/right 二选一，top/bottom 二选一） */
  pos: CSSProperties;
  maxHeight: number;
}

/**
 * 便签正文压成一行摘要。只做最小处理：去掉围栏代码块、去掉标题/强调记号、
 * 折叠所有空白。目的是「认出是哪条」，不是渲染 markdown。
 */
function summaryOf(content: string): string {
  const flat = content
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/[*_`>~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!flat) return "（没有正文）";
  return flat.length > 96 ? `${flat.slice(0, 96)}…` : flat;
}

export function useNotePeek() {
  const [state, setState] = useState<PeekState | null>(null);

  /** 已经空了就别再 set：同一块上 mouseleave 会连发，白渲染一次整个课表页 */
  const hide = useCallback(() => {
    setState((prev) => (prev ? null : prev));
  }, []);

  const show = useCallback((notes: NoteEntity[], el: HTMLElement) => {
    if (notes.length === 0) return;
    const r = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    const spaceUp = r.bottom - GAP - EDGE;
    const spaceDown = vh - r.top - GAP - EDGE;
    // 上下空间大的一侧展开；相等时向上（课表下半屏的块更多，翻上来更常见）
    const up = spaceUp >= spaceDown;

    // 水平：默认贴点的左侧（课表最右一列贴着详情栏，往右展会被栏挡住）
    const pos: CSSProperties = {};
    if (r.left - GAP - PEEK_W >= EDGE) {
      pos.right = vw - r.left + GAP;
    } else {
      pos.left = Math.max(EDGE, Math.min(r.right + GAP, vw - PEEK_W - EDGE));
    }
    if (up) {
      pos.bottom = vh - r.bottom;
    } else {
      pos.top = r.top;
    }
    pos.width = PEEK_W;

    setState({
      notes,
      pos,
      // 空间不足 120 时允许压过边界一点，总比只剩一条半的浮层好读
      maxHeight: Math.max(120, up ? spaceUp : spaceDown),
    });
  }, []);

  const node = state
    ? createPortal(
        <div className="note-peek" style={{ ...state.pos, maxHeight: state.maxHeight }}>
          {state.notes.map((n) => (
            <div key={n.id} className="note-peek-row">
              <span
                className="note-peek-bar"
                style={{ background: `var(--note-${n.colorIndex % 8})` }}
              />
              <div className="note-peek-text">
                <div className="note-peek-title">{n.title || "无标题便签"}</div>
                <div className="note-peek-body">{summaryOf(n.content)}</div>
              </div>
            </div>
          ))}
          <div className="note-peek-foot">共 {state.notes.length} 条关联便签</div>
        </div>,
        document.body,
      )
    : null;

  return { show, hide, node };
}
