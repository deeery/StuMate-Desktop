/**
 * 知识库白板的数据模型（v1.7.31）。
 *
 * ## 形状
 *
 * 一个文件夹 = 一块白板。`boards.json` 的 `boards` 键是「文件夹相对路径 → 布局」，
 * 布局里 `cards` 是「笔记相对路径 → 坐标」，`edges` 是卡片间的连线。
 * 笔记的真相永远是磁盘上的 `.md`：白板只记「放哪儿、连到谁」，不记内容 ——
 * 所以文件被改名 / 移动 / 删除时，对应卡片与连线直接消失，下次 reconcile 再补。
 *
 * ## 为什么边缘用 `from → to` 拼 id
 *
 * 天然去重、天然可查（`edges.findIndex(e => e.id === key)`），
 * 而且改坐标不会让 id 失效。反向连线是另一条边（Obsidian 也是有向的）。
 */

/** 卡片固定尺寸。布局与命中测试都用它，别在组件里另写一份 */
/**
 * 卡片尺寸：Windows 桌面图标式 —— 上图标、下文字。
 * 宽高是网格落点和连线锚点的公共常数，改这里三处（落点间距、命中矩形、渲染）同步生效。
 */
export const BOARD_CARD_W = 112;
export const BOARD_CARD_H = 104;

/** 坐标上限：够大放得开任意排布，又不会把 JSON 写出离谱数字 */
const COORD_MIN = -4000;
const COORD_MAX = 12000;

export interface BoardEdge {
  /** `${from}→${to}`，见文件头注释 */
  id: string;
  /** 源笔记相对路径 */
  from: string;
  /** 目标笔记相对路径 */
  to: string;
}

export interface BoardCardPos {
  x: number;
  y: number;
}

/**
 * 白板本地的纯文本卡（v1.7.31）：双击空白处创建的那一种。
 *
 * 刻意**不是文件** —— 对齐 Obsidian 的 text card：随手记两句的东西不配
 * 占一个 .md 名额，它只属于这块白板，存 boards.json。要变成正式笔记，
 * 回树里新建再把内容搬过去。
 */
export interface BoardTextCard {
  x: number;
  y: number;
  text: string;
}

export interface BoardLayout {
  /** 笔记与子文件夹的卡片（键是相对路径；笔记带 .md，文件夹不带，天然不撞） */
  cards: Record<string, BoardCardPos>;
  edges: BoardEdge[];
  /** 纯文本卡。reconcile 不碰它们：文件库管不到白板本地的东西 */
  texts: Record<string, BoardTextCard>;
}

/** `boards.json` 里 `boards` 键的形状：文件夹路径 → 布局 */
export type BoardStore = Record<string, BoardLayout>;

export const edgeId = (from: string, to: string): string => `${from}→${to}`;

export function emptyLayout(): BoardLayout {
  return { cards: {}, edges: [], texts: {} };
}

const clampCoord = (v: number): number =>
  Math.min(COORD_MAX, Math.max(COORD_MIN, Math.round(v)));

function isFinitePair(v: unknown): v is BoardCardPos {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.x === "number" && Number.isFinite(o.x) &&
    typeof o.y === "number" && Number.isFinite(o.y)
  );
}

/** 白板本地文本卡的 id 前缀，与文件路径键拉开距离 */
export const TEXT_CARD_PREFIX = "t-";

export function newTextCardId(): string {
  const c = globalThis.crypto;
  const rand =
    c && typeof c.randomUUID === "function"
      ? c.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  return `${TEXT_CARD_PREFIX}${Date.now().toString(36)}-${rand}`;
}

/**
 * 从磁盘读出来的整份 store 规整一遍。
 *
 * 坏键、非数字坐标、悬空连线全部丢弃而不是抛错 —— 存档损坏时用户要的是
 * 「白板还能用」，不是一条报错弹窗。返回全新对象，不改动输入。
 */
export function normalizeStore(raw: unknown): BoardStore {
  const out: BoardStore = {};
  if (typeof raw !== "object" || raw === null) return out;
  const source = raw as Record<string, unknown>;
  for (const [dir, value] of Object.entries(source)) {
    if (typeof value !== "object" || value === null) continue;
    const v = value as Record<string, unknown>;
    const cards: Record<string, BoardCardPos> = {};
    if (typeof v.cards === "object" && v.cards !== null) {
      for (const [p, pos] of Object.entries(v.cards as Record<string, unknown>)) {
        if (isFinitePair(pos)) {
          cards[p] = { x: clampCoord(pos.x), y: clampCoord(pos.y) };
        }
      }
    }
    const edges: BoardEdge[] = [];
    if (Array.isArray(v.edges)) {
      for (const e of v.edges) {
        if (typeof e !== "object" || e === null) continue;
        const o = e as Record<string, unknown>;
        if (typeof o.from !== "string" || typeof o.to !== "string") continue;
        if (!(o.from in cards) || !(o.to in cards)) continue; // 悬空边不收
        if (o.from === o.to) continue;
        edges.push({ id: edgeId(o.from, o.to), from: o.from, to: o.to });
      }
    }
    const texts: Record<string, BoardTextCard> = {};
    if (typeof v.texts === "object" && v.texts !== null) {
      for (const [id, t] of Object.entries(v.texts as Record<string, unknown>)) {
        if (!id.startsWith(TEXT_CARD_PREFIX)) continue;
        if (!isFinitePair(t)) continue;
        const text = (t as unknown as Record<string, unknown>).text;
        if (typeof text !== "string") continue;
        texts[id] = { x: clampCoord(t.x), y: clampCoord(t.y), text };
      }
    }
    out[dir] = { cards, edges, texts };
  }
  return out;
}

export interface ReconcileResult {
  layout: BoardLayout;
  changed: boolean;
  /** 本次补进来的笔记路径（新建笔记想放到指定落点时用） */
  added: string[];
}

/**
 * 白板 ↔ 文件夹现状对账：只补缺失、只删不存在的，**绝不动用户拖好的坐标**。
 *
 * - 文件夹里多出来的笔记 → 新卡片，落在网格的下一个空位；
 * - 已经不在文件夹里的卡片 / 连线 → 删掉（改名、移动、删除都会走到这）。
 * 与导图的 `reconcileMind` 同一哲学：文件库是真相，布局只是投影。
 */
export function reconcileBoard(
  layout: BoardLayout | undefined,
  notePaths: string[],
): ReconcileResult {
  const base: BoardLayout = layout
    ? { cards: { ...layout.cards }, edges: [...layout.edges], texts: { ...layout.texts } }
    : emptyLayout();
  const present = new Set(notePaths);
  let changed = false;
  const added: string[] = [];

  for (const p of Object.keys(base.cards)) {
    if (!present.has(p)) {
      delete base.cards[p];
      changed = true;
    }
  }

  // 新卡片进网格：按现有卡片数决定落点，保证同一批新增互不重叠
  let slot = Object.keys(base.cards).length;
  for (const p of notePaths) {
    if (p in base.cards) continue;
    base.cards[p] = {
      x: clampCoord(40 + (slot % 4) * (BOARD_CARD_W + 48)),
      y: clampCoord(40 + Math.floor(slot / 4) * (BOARD_CARD_H + 44)),
    };
    slot += 1;
    added.push(p);
    changed = true;
  }

  const before = base.edges.length;
  base.edges = base.edges.filter(
    (e, i, arr) =>
      present.has(e.from) && present.has(e.to) &&
      arr.findIndex((o) => o.id === e.id) === i,
  );
  if (base.edges.length !== before) changed = true;

  // 没变化时把原对象还回去：调用方（reconcile effect）靠 changed 短路，
  // 但返回同一引用能让 setState 直接跳过，省掉一轮多余的渲染。
  return { layout: changed || !layout ? base : layout, changed, added };
}

export function moveCard(
  layout: BoardLayout,
  path: string,
  x: number,
  y: number,
): BoardLayout {
  const card = layout.cards[path];
  const next = {
    x: clampCoord(x ?? card?.x ?? 0),
    y: clampCoord(y ?? card?.y ?? 0),
  };
  if (card && card.x === next.x && card.y === next.y) return layout;
  return {
    cards: { ...layout.cards, [path]: next },
    edges: layout.edges,
    texts: layout.texts,
  };
}

/** ── 白板本地文本卡 ─────────────────────────────────────────── */

export function addTextCard(
  layout: BoardLayout,
  pos: { x: number; y: number },
): { layout: BoardLayout; id: string } {
  const id = newTextCardId();
  return {
    layout: {
      cards: layout.cards,
      edges: layout.edges,
      texts: {
        ...layout.texts,
        [id]: { x: clampCoord(pos.x), y: clampCoord(pos.y), text: "" },
      },
    },
    id,
  };
}

export function setTextCard(layout: BoardLayout, id: string, text: string): BoardLayout {
  const t = layout.texts[id];
  if (!t || t.text === text) return layout;
  return {
    cards: layout.cards,
    edges: layout.edges,
    texts: { ...layout.texts, [id]: { ...t, text } },
  };
}

export function moveTextCard(
  layout: BoardLayout,
  id: string,
  x: number,
  y: number,
): BoardLayout {
  const t = layout.texts[id];
  if (!t) return layout;
  const next = { x: clampCoord(x), y: clampCoord(y) };
  if (t.x === next.x && t.y === next.y) return layout;
  return {
    cards: layout.cards,
    edges: layout.edges,
    texts: { ...layout.texts, [id]: { ...t, ...next } },
  };
}

export function removeTextCard(layout: BoardLayout, id: string): BoardLayout {
  if (!(id in layout.texts)) return layout;
  const texts = { ...layout.texts };
  delete texts[id];
  return { cards: layout.cards, edges: layout.edges, texts };
}

export function addEdge(
  layout: BoardLayout,
  from: string,
  to: string,
): { layout: BoardLayout; changed: boolean } {
  if (from === to) return { layout, changed: false };
  const id = edgeId(from, to);
  if (layout.edges.some((e) => e.id === id)) return { layout, changed: false };
  return {
    layout: { cards: layout.cards, edges: [...layout.edges, { id, from, to }], texts: layout.texts },
    changed: true,
  };
}

export function removeEdge(layout: BoardLayout, id: string): BoardLayout {
  if (!layout.edges.some((e) => e.id === id)) return layout;
  return { cards: layout.cards, edges: layout.edges.filter((e) => e.id !== id), texts: layout.texts };
}
