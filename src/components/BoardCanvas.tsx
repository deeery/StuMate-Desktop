/**
 * 知识库白板画布（v1.7.31）。
 *
 * ## 坐标约定（与 MindCanvas 同一套，踩过的坑不再踩一遍）
 *
 * 平移/缩放只作用在**内容层**的 `transform` 上；命中测试一律先把
 * `clientX/Y` 换算成画布坐标（host 内偏移 → 减 pan → 除 zoom）。
 * 不要在 host 容器上再叠 transform，否则浏览器和我们会各折算一次，
 * 正是「按在卡片上却拖走了整个画布」那一类错误的根源。
 *
 * ## 手势
 *
 * 一条显式循环：按下时定类型（背景 = 平移、卡片 = 拖卡、连接点 = 拉线），
 * 整条手势锁死到 pointerup，拖多远都不换类型。所有手势统一在 host 上
 * `setPointerCapture`，鼠标在窗口外松开也会收到 pointerup，不会卡死。
 *
 * **代价**：capture 会把兼容鼠标事件（click/dblclick）也重定向到 host，
 * 卡片元素上绑 `onDoubleClick` 永远不会触发 —— 第一版就是这样，
 * 双击卡片结果在背景上「新建」了一张。所以双击一律由 host 的
 * `onDoubleClick` 用 `document.elementFromPoint` 反查落点属于哪张卡，
 * 再分派：文件卡 → 打开笔记；文件夹卡 → 进它的白板；文本卡 → 进编辑；
 * 空白 → 新建纯文本框。连线没有 capture（pointerdown 被 stopPropagation
 * 拦在 SVG 命中层），所以「双击删连线」仍由 path 自己处理。
 *
 * ## 三种卡片
 *
 * - **文件卡**（灰折角纸图标）：磁盘上的 `.md`，双击打开编辑；
 * - **文件夹卡**（灰文件夹图标）：子文件夹，双击进它的白板；
 * - **纯文本框**：白板本地内容（存 boards.json 的 `texts`），**不是文件**，
 *   双击进入编辑，悬停 × 删除 —— 对齐 Obsidian 的 text card。
 *
 * ## 持久化
 *
 * 组件本身不落盘：任何布局变更都整份 `BoardLayout` 交回父组件防抖写盘。
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  BOARD_CARD_W,
  BOARD_CARD_H,
  addEdge,
  addTextCard,
  moveCard,
  moveTextCard,
  removeEdge,
  removeTextCard,
  setTextCard,
  type BoardLayout,
} from "../model/boardMap";
import { IconClose, IconFile, IconFolder } from "./Icons";

const ZOOM_MIN = 0.25;
const ZOOM_MAX = 2.5;

const clampZoom = (z: number): number => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z));

/** 一条手势从 pointerdown 定型，锁死到 pointerup，中途绝不换类型 */
type GestureKind = "none" | "pan" | "card" | "text" | "connect";

interface Gesture {
  kind: GestureKind;
  /** card / connect 时是笔记（或文件夹）相对路径；text 时是文本卡 id */
  path: string | null;
  /** connect 时是从左还是右连接点拖出来的，决定临时线的起点锚 */
  side: "l" | "r" | null;
  /** pan 用：上一帧的 client 坐标（平移步长是父空间像素，1:1 跟手） */
  lastX: number;
  lastY: number;
  /** card / text 用：按下时指针相对卡片左上角的画布偏移，拖动中保持不变 */
  grabX: number;
  grabY: number;
}

const IDLE_GESTURE: Gesture = {
  kind: "none",
  path: null,
  side: null,
  lastX: 0,
  lastY: 0,
  grabX: 0,
  grabY: 0,
};

export interface BoardHandle {
  fit: () => void;
  zoomBy: (delta: number) => void;
}

interface Viewport {
  panX: number;
  panY: number;
  zoom: number;
}

export function BoardCanvas({
  notes,
  folders,
  layout,
  onLayoutChange,
  onOpenNote,
  onOpenFolder,
  registerApi,
}: {
  /** 当前文件夹直接子笔记（灰折角纸卡） */
  notes: { path: string; name: string }[];
  /** 当前文件夹直接子文件夹（灰文件夹卡，双击进它的白板） */
  folders: { path: string; name: string }[];
  /** 该文件夹的布局（卡片坐标 + 连线 + 本地文本框） */
  layout: BoardLayout;
  /** 任何布局变更（拖卡、连线、删边、编辑文本）都整份交回，父组件防抖落盘 */
  onLayoutChange: (next: BoardLayout) => void;
  onOpenNote: (path: string) => void;
  onOpenFolder: (folderPath: string) => void;
  registerApi?: (api: BoardHandle) => void;
}): JSX.Element {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [viewport, setViewport] = useState<Viewport>({ panX: 0, panY: 0, zoom: 1 });
  const [selectedCard, setSelectedCard] = useState<string | null>(null);
  const [selectedEdge, setSelectedEdge] = useState<string | null>(null);
  /** 正在编辑的文本卡 id；null = 没有在编辑 */
  const [editingText, setEditingText] = useState<string | null>(null);
  /** 拉线时的临时线终点（画布坐标），null = 没在拉线 */
  const [connectTo, setConnectTo] = useState<{ x: number; y: number } | null>(null);

  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;

  const gesture = useRef<Gesture>({ ...IDLE_GESTURE });

  const toCanvas = useCallback((clientX: number, clientY: number) => {
    const rect = hostRef.current?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    const v = viewportRef.current;
    return {
      x: (clientX - rect.left - v.panX) / v.zoom,
      y: (clientY - rect.top - v.panY) / v.zoom,
    };
  }, []);

  /** 画布坐标 → 命中的文件/文件夹卡路径；矩形相交测试，卡片固定尺寸直接用常量 */
  const hitCard = useCallback((cx: number, cy: number): string | null => {
    for (const [path, pos] of Object.entries(layoutRef.current.cards)) {
      if (
        cx >= pos.x && cx <= pos.x + BOARD_CARD_W &&
        cy >= pos.y && cy <= pos.y + BOARD_CARD_H
      ) {
        return path;
      }
    }
    return null;
  }, []);

  const fit = useCallback(() => {
    const host = hostRef.current;
    if (!host) return;
    const rect = host.getBoundingClientRect();
    const points: { x: number; y: number }[] = [];
    for (const c of Object.values(layoutRef.current.cards)) {
      points.push({ x: c.x, y: c.y }, { x: c.x + BOARD_CARD_W, y: c.y + BOARD_CARD_H });
    }
    for (const t of Object.values(layoutRef.current.texts)) {
      points.push({ x: t.x, y: t.y }, { x: t.x + BOARD_CARD_W, y: t.y + BOARD_CARD_H });
    }
    if (points.length === 0) {
      // 空白板重置到原点，别留着一个不知所以的 pan
      setViewport({ panX: 0, panY: 0, zoom: 1 });
      return;
    }
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const p of points) {
      minX = Math.min(minX, p.x);
      minY = Math.min(minY, p.y);
      maxX = Math.max(maxX, p.x);
      maxY = Math.max(maxY, p.y);
    }
    const w = Math.max(maxX - minX, 1);
    const h = Math.max(maxY - minY, 1);
    // 只在装不下时缩小（下限 0.25），内容比视口小就停在 1 原尺寸居中 ——
    // 跟 MindCanvas 一样不为少量卡片硬放大，否则一两张卡会糊满整屏
    const zoom = clampZoom(Math.min((rect.width - 40) / w, (rect.height - 40) / h, 1));
    setViewport({
      panX: rect.width / 2 - (minX + w / 2) * zoom,
      panY: rect.height / 2 - (minY + h / 2) * zoom,
      zoom,
    });
  }, []);

  const zoomBy = useCallback((delta: number) => {
    setViewport((v) => {
      const next = clampZoom(v.zoom + delta);
      if (next === v.zoom) return v;
      // 以视口中心为锚点缩放，否则内容会往左上角跑
      const host = hostRef.current;
      if (!host) return { ...v, zoom: next };
      const rect = host.getBoundingClientRect();
      const cx = rect.width / 2;
      const cy = rect.height / 2;
      const k = next / v.zoom;
      return {
        panX: cx - (cx - v.panX) * k,
        panY: cy - (cy - v.panY) * k,
        zoom: next,
      };
    });
  }, []);

  // 工具条按钮通过 registerApi 拿到 fit / zoomBy
  useEffect(() => {
    registerApi?.({ fit, zoomBy });
  }, [fit, zoomBy, registerApi]);

  // 滚轮缩放：必须用非被动监听 + preventDefault，否则页面会跟着滚
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = host.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      setViewport((v) => {
        // deltaY<0 是「向上滚 = 放大」；固定步长 1.1，手感比逐像素平滑但可控
        const next = clampZoom(e.deltaY < 0 ? v.zoom * 1.1 : v.zoom / 1.1);
        if (next === v.zoom) return v;
        const k = next / v.zoom;
        return {
          panX: mx - (mx - v.panX) * k,
          panY: my - (my - v.panY) * k,
          zoom: next,
        };
      });
    };
    host.addEventListener("wheel", onWheel, { passive: false });
    return () => host.removeEventListener("wheel", onWheel);
  }, []);

  // 切换文件夹（items 的 path 集合变化）时适应一次；签名没变就不动用户的视口
  const fittedFor = useRef<string>("");
  const itemsSig = [...notes, ...folders].map((n) => n.path).join("\u0000");
  useEffect(() => {
    if (fittedFor.current === itemsSig) return;
    fittedFor.current = itemsSig;
    if (Object.keys(layoutRef.current.cards).length > 0) fit();
  }, [itemsSig, fit]);

  // 选中一条边后 Delete / Backspace 删除。**必须放过正在输入的文本框**：
  // 不判 activeElement，用户在文本框里删字会连选中连线一起删掉。
  useEffect(() => {
    if (!selectedEdge) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Delete" && e.key !== "Backspace") return;
      const tag = (document.activeElement?.tagName ?? "").toLowerCase();
      if (tag === "input" || tag === "textarea") return;
      onLayoutChange(removeEdge(layoutRef.current, selectedEdge));
      setSelectedEdge(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selectedEdge, onLayoutChange]);

  // ── 手势 ──────────────────────────────────────────────────────

  const onHostPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    // 空白处按下：取消所有选中，正在编辑的文本框也一并退出（内容已实时写回）
    setEditingText(null);
    setSelectedCard(null);
    setSelectedEdge(null);
    gesture.current = {
      ...IDLE_GESTURE,
      kind: "pan",
      lastX: e.clientX,
      lastY: e.clientY,
    };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };

  const onCardPointerDown = (e: React.PointerEvent, path: string) => {
    if (e.button !== 0) return;
    e.stopPropagation(); // 别让背景把手势当成平移
    setSelectedCard(path);
    setSelectedEdge(null);
    setEditingText(null);
    const { x, y } = toCanvas(e.clientX, e.clientY);
    const pos = layoutRef.current.cards[path] ?? { x: 0, y: 0 };
    gesture.current = {
      ...IDLE_GESTURE,
      kind: "card",
      path,
      grabX: x - pos.x,
      grabY: y - pos.y,
    };
    // capture 统一打在 host 上：窗口外松开也能收到 pointerup
    hostRef.current?.setPointerCapture(e.pointerId);
  };

  const onTextPointerDown = (e: React.PointerEvent, id: string) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    setSelectedCard(null);
    setSelectedEdge(null);
    setEditingText(null); // 单击 = 拖拽态；进编辑走双击（见 onHostDoubleClick）
    const { x, y } = toCanvas(e.clientX, e.clientY);
    const pos = layoutRef.current.texts[id] ?? { x: 0, y: 0, text: "" };
    gesture.current = {
      ...IDLE_GESTURE,
      kind: "text",
      path: id,
      grabX: x - pos.x,
      grabY: y - pos.y,
    };
    hostRef.current?.setPointerCapture(e.pointerId);
  };

  const onHandlePointerDown = (e: React.PointerEvent, path: string, side: "l" | "r") => {
    if (e.button !== 0) return;
    e.stopPropagation(); // 连接点优先级最高，既不是拖卡也不是平移
    gesture.current = { ...IDLE_GESTURE, kind: "connect", path, side };
    setConnectTo(toCanvas(e.clientX, e.clientY));
    hostRef.current?.setPointerCapture(e.pointerId);
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const g = gesture.current;
    if (g.kind === "none") return;
    if (g.kind === "pan") {
      // 平移步长是父空间像素，直接累加就是 1:1 跟手
      const dx = e.clientX - g.lastX;
      const dy = e.clientY - g.lastY;
      g.lastX = e.clientX;
      g.lastY = e.clientY;
      setViewport((v) => ({ ...v, panX: v.panX + dx, panY: v.panY + dy }));
      return;
    }
    if (g.kind === "card" && g.path) {
      // 拖动位移除以 zoom 才是画布位移；每次都交整份布局，父组件防抖落盘
      const { x, y } = toCanvas(e.clientX, e.clientY);
      onLayoutChange(moveCard(layoutRef.current, g.path, x - g.grabX, y - g.grabY));
      return;
    }
    if (g.kind === "text" && g.path) {
      const { x, y } = toCanvas(e.clientX, e.clientY);
      onLayoutChange(moveTextCard(layoutRef.current, g.path, x - g.grabX, y - g.grabY));
      return;
    }
    if (g.kind === "connect") {
      setConnectTo(toCanvas(e.clientX, e.clientY));
    }
  };

  const finish = (e: React.PointerEvent, cancelled: boolean) => {
    const g = gesture.current;
    gesture.current = { ...IDLE_GESTURE };
    setConnectTo(null);
    if (g.kind === "connect" && g.path && !cancelled) {
      // 落点按 pointerup 的画布坐标做矩形命中；命中自己不算
      const { x, y } = toCanvas(e.clientX, e.clientY);
      const target = hitCard(x, y);
      if (target && target !== g.path) {
        onLayoutChange(addEdge(layoutRef.current, g.path, target).layout);
      }
      // 落空则什么都不做 —— 等价于取消
    }
  };

  // ── 双击分派（capture 会把 dblclick 重定向到 host，见文件头）────

  const onHostDoubleClick = (e: React.MouseEvent) => {
    const el = document.elementFromPoint(e.clientX, e.clientY);
    const cardEl = (el as HTMLElement | null)?.closest<HTMLElement>(
      ".kb-board-card, .kb-board-text",
    );
    if (cardEl) {
      const path = cardEl.dataset.path;
      if (path) {
        // 文件夹卡进它的白板，文件卡打开笔记 —— 都轮不到「新建」
        if (cardEl.dataset.kind === "folder") onOpenFolder(path);
        else onOpenNote(path);
        return;
      }
      const tid = cardEl.dataset.textId;
      if (tid) {
        setEditingText(tid);
        return;
      }
      return;
    }
    // 空白处双击 = 放一个白板本地的纯文本框（不是 .md 文件）
    const { x, y } = toCanvas(e.clientX, e.clientY);
    const created = addTextCard(layoutRef.current, {
      x: x - BOARD_CARD_W / 2,
      y: y - BOARD_CARD_H / 2,
    });
    onLayoutChange(created.layout);
    setEditingText(created.id);
    setSelectedCard(null);
    setSelectedEdge(null);
  };

  // ── 连线几何 ─────────────────────────────────────────────────

  /** 源/目标锚点：目标在源右侧 → 源右中、目标左中；反之镜像 */
  const anchorOf = (
    pos: { x: number; y: number },
    side: "l" | "r",
  ): { x: number; y: number } => ({
    x: side === "r" ? pos.x + BOARD_CARD_W : pos.x,
    y: pos.y + BOARD_CARD_H / 2,
  });

  const edgeGeometry = (from: { x: number; y: number }, to: { x: number; y: number }) => {
    const rightward = to.x >= from.x;
    const s = anchorOf(from, rightward ? "r" : "l");
    const t = anchorOf(to, rightward ? "l" : "r");
    const midX = (s.x + t.x) / 2;
    return {
      d: `M ${s.x} ${s.y} C ${midX} ${s.y}, ${midX} ${t.y}, ${t.x} ${t.y}`,
      tip: t,
    };
  };

  const scale = viewport.zoom;
  const connecting =
    gesture.current.kind === "connect" && gesture.current.path && connectTo !== null;

  return (
    <div
      ref={hostRef}
      className="kb-board-wrap"
      onPointerDown={onHostPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(e) => finish(e, false)}
      onPointerCancel={(e) => finish(e, true)}
      onDoubleClick={onHostDoubleClick}
      style={{
        cursor: connecting ? "crosshair" : gesture.current.kind === "none" ? "default" : "grabbing",
        touchAction: "none",
      }}
    >
      <div
        style={{
          position: "absolute",
          left: 0,
          top: 0,
          transformOrigin: "0 0",
          transform: `translate(${viewport.panX}px, ${viewport.panY}px) scale(${scale})`,
        }}
      >
        {/*
         * SVG 只负责连线：本体 pointerEvents:none，逐条边用「透明命中层 +
         * 可见层」两条 path 分层控制 —— 命中层接鼠标，可见层纯装饰。
         */}
        <svg
          width={1}
          height={1}
          style={{ position: "absolute", left: 0, top: 0, overflow: "visible", pointerEvents: "none" }}
        >
          <defs>
            <marker
              id="kb-board-arrow"
              markerWidth={8}
              markerHeight={8}
              refX={7}
              refY={4}
              orient="auto"
              markerUnits="userSpaceOnUse"
            >
              <path d="M 0 0 L 8 4 L 0 8 Z" fill="var(--on-surface-faint)" />
            </marker>
            <marker
              id="kb-board-arrow-on"
              markerWidth={8}
              markerHeight={8}
              refX={7}
              refY={4}
              orient="auto"
              markerUnits="userSpaceOnUse"
            >
              <path d="M 0 0 L 8 4 L 0 8 Z" fill="var(--accent)" />
            </marker>
          </defs>

          {layout.edges.map((edge) => {
            const from = layout.cards[edge.from];
            const to = layout.cards[edge.to];
            if (!from || !to) return null; // 悬空边不画（reconcile 理论上已拦）
            const { d } = edgeGeometry(from, to);
            const on = selectedEdge === edge.id;
            return (
              <g key={edge.id}>
                {/* 宽 10 的透明命中层：好点中 1.6px 的细线 */}
                <path
                  d={d}
                  fill="none"
                  stroke="transparent"
                  strokeWidth={10}
                  style={{ pointerEvents: "stroke", cursor: "pointer" }}
                  onPointerDown={(e) => {
                    if (e.button !== 0) return;
                    e.stopPropagation(); // 选中边，不触发背景平移
                    setSelectedEdge(edge.id);
                    setSelectedCard(null);
                  }}
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                    onLayoutChange(removeEdge(layoutRef.current, edge.id));
                    setSelectedEdge(null);
                  }}
                />
                {/* 可见层：不接鼠标，事件全交给上面的命中层 */}
                <path
                  d={d}
                  fill="none"
                  stroke={on ? "var(--accent)" : "var(--on-surface-faint)"}
                  strokeWidth={on ? 2 : 1.6}
                  markerEnd={on ? "url(#kb-board-arrow-on)" : "url(#kb-board-arrow)"}
                  style={{ pointerEvents: "none" }}
                />
              </g>
            );
          })}

          {/* 拉线中的临时线：虚线 + 不带箭头，落点未定所以终点就是指针 */}
          {connecting && gesture.current.path ? (
            (() => {
              const from = layout.cards[gesture.current.path as string];
              if (!from || !connectTo) return null;
              const s = anchorOf(from, gesture.current.side ?? "r");
              const midX = (s.x + connectTo.x) / 2;
              return (
                <path
                  d={`M ${s.x} ${s.y} C ${midX} ${s.y}, ${midX} ${connectTo.y}, ${connectTo.x} ${connectTo.y}`}
                  fill="none"
                  stroke="var(--accent)"
                  strokeWidth={1.6}
                  strokeDasharray="5 4"
                />
              );
            })()
          ) : null}
        </svg>

        {folders.map((folder) => {
          const pos = layout.cards[folder.path] ?? { x: 0, y: 0 };
          const on = selectedCard === folder.path;
          return (
            <div
              key={folder.path}
              className={`kb-board-card is-folder${on ? " on" : ""}`}
              data-path={folder.path}
              data-kind="folder"
              style={{ left: pos.x, top: pos.y, width: BOARD_CARD_W, minHeight: BOARD_CARD_H }}
              onPointerDown={(e) => onCardPointerDown(e, folder.path)}
            >
              <span className="kb-board-icon">
                <IconFolder size={44} />
              </span>
              <span className="kb-board-card-title">{folder.name}</span>
              <span
                className="kb-board-handle"
                data-side="l"
                onPointerDown={(e) => onHandlePointerDown(e, folder.path, "l")}
              />
              <span
                className="kb-board-handle"
                data-side="r"
                onPointerDown={(e) => onHandlePointerDown(e, folder.path, "r")}
              />
            </div>
          );
        })}

        {notes.map((note) => {
          const pos = layout.cards[note.path] ?? { x: 0, y: 0 };
          const on = selectedCard === note.path;
          return (
            <div
              key={note.path}
              className={`kb-board-card${on ? " on" : ""}`}
              data-path={note.path}
              data-kind="note"
              style={{ left: pos.x, top: pos.y, width: BOARD_CARD_W, minHeight: BOARD_CARD_H }}
              onPointerDown={(e) => onCardPointerDown(e, note.path)}
            >
              <span className="kb-board-icon">
                <IconFile size={40} />
              </span>
              <span className="kb-board-card-title">{note.name}</span>
              <span
                className="kb-board-handle"
                data-side="l"
                onPointerDown={(e) => onHandlePointerDown(e, note.path, "l")}
              />
              <span
                className="kb-board-handle"
                data-side="r"
                onPointerDown={(e) => onHandlePointerDown(e, note.path, "r")}
              />
            </div>
          );
        })}

        {Object.entries(layout.texts).map(([id, t]) => {
          const editing = editingText === id;
          return (
            <div
              key={id}
              className={`kb-board-text${editing ? " editing" : ""}`}
              data-text-id={id}
              style={{ left: t.x, top: t.y, width: BOARD_CARD_W }}
            >
              {/* × 只在悬停 / 编辑时出现；点了就删 —— 文本框本来就是随手记的 */}
              <button
                className="kb-board-text-del"
                title="删除这个文本框"
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  if (editingText === id) setEditingText(null);
                  onLayoutChange(removeTextCard(layoutRef.current, id));
                }}
              >
                <IconClose size={9} />
              </button>
              {editing ? (
                <TextCardTextarea
                  value={t.text}
                  onChange={(next) => onLayoutChange(setTextCard(layoutRef.current, id, next))}
                  onDone={() => setEditingText(null)}
                />
              ) : (
                <div
                  className={`kb-board-text-body${t.text ? "" : " empty"}`}
                  onPointerDown={(e) => onTextPointerDown(e, id)}
                >
                  {t.text || "双击输入…"}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {notes.length === 0 && folders.length === 0 && Object.keys(layout.texts).length === 0 ? (
        // 空态提示浮在画布上但不接鼠标，双击新建照常可用
        <div className="kb-board-empty" style={{ pointerEvents: "none" }}>
          这个文件夹还没有笔记，双击空白处放一个纯文本框，或在库里放几个 .md 文件
        </div>
      ) : null}
    </div>
  );
}

/**
 * 文本框的编辑态：textarea 高度跟内容走（不出现内滚），blur / Escape 退出。
 * 每次输入都整份写回父组件 —— 落盘由父组件防抖，这里不用管。
 */
function TextCardTextarea({
  value,
  onChange,
  onDone,
}: {
  value: string;
  onChange: (next: string) => void;
  onDone: () => void;
}) {
  const ref = useRef<HTMLTextAreaElement | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [value]);
  return (
    <textarea
      ref={ref}
      className="kb-board-text-input"
      autoFocus
      value={value}
      placeholder="随手记两句…"
      onPointerDown={(e) => e.stopPropagation()} // 光标、选区归 textarea，别拖卡
      onDoubleClick={(e) => e.stopPropagation()} // 双击选词，别冒去 host 重新分派
      onChange={(e) => onChange(e.target.value)}
      onBlur={onDone}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.currentTarget.blur();
        }
      }}
    />
  );
}
