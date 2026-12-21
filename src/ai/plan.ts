/**
 * AI 修改计划的纯模型层（v1.8.1-a）。
 *
 * AI 吐回来的 JSON **永远不直接落库**：这里先把它的意图归一化成
 * 「改前 → 改后」的可渲染动作，界面据此出预览卡，用户点了「应用」
 * 才由 chat.ts 逐条走真正的 api。
 *
 * 全文件无副作用、无 api 依赖 —— vitest 直接测。
 */

import {
  EMPTY_CLASS,
  EMPTY_NOTE,
  type ClassEntity,
  type NoteEntity,
  type Prefs,
} from "../model/types";
import { DAY_NAMES } from "../model/today";

export const DAY_CN: Record<string, string> = {
  Monday: "周一",
  Tuesday: "周二",
  Wednesday: "周三",
  Thursday: "周四",
  Friday: "周五",
  Saturday: "周六",
  Sunday: "周日",
};

const DAY_ALIASES: Record<string, string> = (() => {
  const map: Record<string, string> = {};
  DAY_NAMES.forEach((en, i) => {
    map[en.toLowerCase()] = en;
    map[`周${"一二三四五六日"[i]}`] = en;
    map[`星期${"一二三四五六日"[i]}`] = en;
    map[String(i + 1)] = en;
  });
  return map;
})();

/** 设置键白名单：AI 只能碰这些，且键值要过形状校验 */
interface PrefSpec {
  key: string;
  label: string;
  kind: "number" | "boolean" | "accent";
  /** number 档的合法取值；缺省 = 任意数字 */
  range?: number[];
  format: (v: unknown) => string;
}

const THEME_CN = ["跟随系统", "浅色", "深色", "主题色(亮)", "主题色(暗)"];
const REMINDER_CN = ["全局提醒", "窗口内提醒", "不提醒"];
const CLOSE_CN = ["每次询问", "最小化到托盘", "直接退出"];
const ACCENT_IDS = ["blue", "teal", "green", "purple", "pink", "orange"];
const ACCENT_CN: Record<string, string> = {
  blue: "蓝",
  teal: "青",
  green: "绿",
  purple: "紫",
  pink: "洋红",
  orange: "橙",
};

const ACCENT_IDS_CONST = ACCENT_IDS;

export const PREF_SPECS: PrefSpec[] = [
  { key: "themeMode", label: "主题", kind: "number", range: [0, 1, 2, 3, 4], format: (v) => THEME_CN[Number(v)] ?? String(v) },
  { key: "accent", label: "主题色", kind: "accent", format: (v) => ACCENT_CN[String(v)] ?? String(v) },
  { key: "advanceMinutes", label: "提前提醒", kind: "number", format: (v) => `${v} 分钟` },
  { key: "reminderMode", label: "提醒方式", kind: "number", range: [0, 1, 2], format: (v) => REMINDER_CN[Number(v)] ?? String(v) },
  { key: "notifyEnabled", label: "系统通知", kind: "boolean", format: (v) => (v ? "开" : "关") },
  { key: "weekGrid", label: "课表网格", kind: "boolean", format: (v) => (v ? "显示" : "隐藏") },
  { key: "plainColors", label: "色彩简化", kind: "boolean", format: (v) => (v ? "开" : "关") },
  { key: "sidebarCollapsed", label: "收起侧栏", kind: "boolean", format: (v) => (v ? "收起" : "展开") },
  { key: "closeAction", label: "关闭行为", kind: "number", range: [0, 1, 2], format: (v) => CLOSE_CN[Number(v)] ?? String(v) },
  { key: "autoStart", label: "开机自启", kind: "boolean", format: (v) => (v ? "开" : "关") },
  { key: "experimentalKnowledge", label: "知识库(实验性)", kind: "boolean", format: (v) => (v ? "启用" : "停用") },
];

export type AiPlanAction =
  | { kind: "class.save"; before: ClassEntity | null; after: ClassEntity }
  | { kind: "class.delete"; before: ClassEntity }
  | { kind: "prefs.set"; key: string; label: string; before: unknown; after: unknown }
  | { kind: "note.save"; before: NoteEntity | null; after: NoteEntity }
  | { kind: "note.delete"; before: NoteEntity }
  /** 整篇写入一个知识库文件；`before` 为 null = 新建 */
  | { kind: "knowledge.write"; path: string; before: { chars: number } | null; content: string }
  | { kind: "knowledge.trash"; path: string };

export interface AiPlan {
  actions: AiPlanAction[];
  /** 被丢弃的意图 + 原因（界面上以弱化文字列出） */
  skipped: string[];
}

const TIME_RE = /^(\d{1,2}):(\d{2})$/;

function normTime(raw: unknown): string | null {
  const s = String(raw ?? "").trim();
  const m = TIME_RE.exec(s);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
}

function normDay(raw: unknown): string | null {
  const s = String(raw ?? "").trim().toLowerCase();
  return DAY_ALIASES[s] ?? null;
}

const DATE_RE = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/;

/**
 * 便签截止时刻归一化：null / 空串 / "清除" → 0（取消截止）；
 * "yyyy-MM-dd HH:mm" 精确到分；"yyyy-MM-dd" 记当天 08:00。
 * 返回 undefined = 模型没提这个字段；null = 提了但格式非法。
 */
export function normDeadline(raw: unknown): number | undefined | null {
  if (raw === undefined) return undefined;
  if (raw === null || raw === "" || raw === 0) return 0;
  const s = String(raw).trim();
  if (/^(无|清除|取消|不设)$/.test(s)) return 0;
  const m = DATE_RE.exec(s);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]) - 1;
  const d = Number(m[3]);
  const h = m[4] !== undefined ? Number(m[4]) : 8;
  const mi = m[5] !== undefined ? Number(m[5]) : 0;
  const t = new Date(y, mo, d, h, mi, m[6] !== undefined ? Number(m[6]) : 0).getTime();
  return Number.isFinite(t) ? t : null;
}

/** 截止时刻的人话格式（预览卡用） */
export function fmtDeadline(ms: number): string {
  if (!ms) return "（无截止）";
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const NOTE_COLORS = 8;

/**
 * 知识库路径归一化：反斜杠→正斜杠、剥掉首尾斜杠与空白、拒绝 `..` 与
 * 隐藏段（`.` 开头，含 `.trash/`）、拒绝空段。只允许落在库子树内，
 * 与 Rust `safe_join` 的语义对齐 —— 但这里先挡一道，别让坏路径进预览卡。
 */
export function normVaultPath(raw: unknown): string | null {
  const s = String(raw ?? "").trim().replaceAll("\\", "/");
  if (!s) return null;
  const segs = s.split("/").filter((seg) => seg !== "" && seg !== ".");
  if (segs.length === 0) return null;
  if (segs.some((seg) => seg === ".." || seg.startsWith("."))) return null;
  let p = segs.join("/");
  // 知识库一知识一 .md：模型忘写后缀时补上，别因此丢一条意图
  if (!p.toLowerCase().endsWith(".md")) p = `${p}.md`;
  return p;
}

/** 课程的一行摘要：「高数 · 周一 08:00–09:40 · A101」 */
export function classSummary(c: ClassEntity): string {
  const place = c.room ? ` · ${c.room}` : "";
  return `${c.title || "(未命名)"} · ${DAY_CN[c.dayOfWeek] ?? c.dayOfWeek} ${c.startTime}–${c.endTime}${place}`;
}

/** 便签的一行摘要：「背单词 · 128 字 · 截止 12-20 08:00」 */
export function noteSummary(n: NoteEntity): string {
  const parts = [n.title || "(无标题)"];
  if (n.content) parts.push(`${n.content.length} 字`);
  if (n.deadlineAt) parts.push(`截止 ${fmtDeadline(n.deadlineAt)}`);
  return parts.join(" · ");
}

/** 预览卡里的一段内容预览：掐头去尾压到一行 */
function firstLine(text: string, max = 48): string {
  const s = text.replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function fieldLine(name: string, from: string, to: string): string {
  return `${name}：${from} → ${to}`;
}

/** 一条动作在预览卡里的呈现 */
export function describeAction(a: AiPlanAction): { title: string; danger?: boolean; detail: string[] } {
  if (a.kind === "class.delete") {
    return { title: "删除课程", danger: true, detail: [classSummary(a.before)] };
  }
  if (a.kind === "prefs.set") {
    const spec = PREF_SPECS.find((s) => s.key === a.key)!;
    return {
      title: "修改设置",
      detail: [fieldLine(spec.label, spec.format(a.before), spec.format(a.after))],
    };
  }
  if (a.kind === "note.delete") {
    return { title: "删除便签", danger: true, detail: [noteSummary(a.before)] };
  }
  if (a.kind === "knowledge.trash") {
    return { title: "知识文件移入回收站", danger: true, detail: [a.path] };
  }
  if (a.kind === "knowledge.write") {
    const preview = firstLine(a.content);
    const detail = [`文件：${a.path}`, `内容 ${a.content.length} 字`, preview ? `开头：${preview}` : "（空内容）"];
    if (a.before) {
      detail.unshift(fieldLine("原文", `${a.before.chars} 字`, `${a.content.length} 字（整篇替换）`));
      return { title: "替换知识文件", danger: true, detail };
    }
    return { title: "新建知识文件", detail };
  }
  if (a.kind === "note.save") {
    const before = a.before;
    if (!before) {
      const n = a.after;
      const detail = [`标题：${n.title || "(无标题)"}`];
      if (n.content) detail.push(`内容：${firstLine(n.content)}${n.content.length > 60 ? `…（共 ${n.content.length} 字）` : ""}`);
      if (n.deadlineAt) detail.push(`截止：${fmtDeadline(n.deadlineAt)}`);
      detail.push(`颜色：色卡 ${(n.colorIndex % NOTE_COLORS) + 1}/${NOTE_COLORS}`);
      return { title: "新增便签", detail };
    }
    const detail: string[] = [];
    if (before.title !== a.after.title) detail.push(fieldLine("标题", before.title || "(无标题)", a.after.title || "(无标题)"));
    if (before.content !== a.after.content) {
      const from = before.content ? `${before.content.length} 字` : "（空）";
      const to = a.after.content ? `${a.after.content.length} 字` : "（空）";
      detail.push(fieldLine("内容", from, to));
      detail.push(`新内容开头：${firstLine(a.after.content) || "（空）"}`);
    }
    if (before.colorIndex !== a.after.colorIndex) {
      detail.push(fieldLine("颜色", `色卡 ${(before.colorIndex % NOTE_COLORS) + 1}`, `色卡 ${(a.after.colorIndex % NOTE_COLORS) + 1}`));
    }
    if (before.deadlineAt !== a.after.deadlineAt) {
      detail.push(fieldLine("截止", fmtDeadline(before.deadlineAt), fmtDeadline(a.after.deadlineAt)));
    }
    if (detail.length === 0) detail.push("内容没有实际变化");
    return { title: "修改便签", detail };
  }
  const before = a.before;
  if (!before) {
    const c = a.after;
    const detail = [`课程：${c.title}`, `时间：${DAY_CN[c.dayOfWeek]} ${c.startTime}–${c.endTime}`];
    if (c.room) detail.push(`教室：${c.room}`);
    if (c.teacher) detail.push(`教师：${c.teacher}`);
    if (c.weeks) detail.push(`周次：${c.weeks}`);
    if (c.date) detail.push(`日期：${c.date}`);
    return { title: "新增课程", detail };
  }
  const detail: string[] = [];
  if (before.title !== a.after.title) detail.push(fieldLine("课程名", before.title, a.after.title));
  if (
    before.dayOfWeek !== a.after.dayOfWeek ||
    before.startTime !== a.after.startTime ||
    before.endTime !== a.after.endTime
  ) {
    detail.push(
      fieldLine(
        "时间",
        `${DAY_CN[before.dayOfWeek]} ${before.startTime}–${before.endTime}`,
        `${DAY_CN[a.after.dayOfWeek]} ${a.after.startTime}–${a.after.endTime}`,
      ),
    );
  }
  if (before.room !== a.after.room) detail.push(fieldLine("教室", before.room || "（空）", a.after.room || "（空）"));
  if (before.teacher !== a.after.teacher) detail.push(fieldLine("教师", before.teacher || "（空）", a.after.teacher || "（空）"));
  if (before.weeks !== a.after.weeks) detail.push(fieldLine("周次", before.weeks || "（不限）", a.after.weeks || "（不限）"));
  if (before.date !== a.after.date) detail.push(fieldLine("日期", before.date || "（长期）", a.after.date || "（长期）"));
  if (detail.length === 0) detail.push("内容没有实际变化");
  return { title: "修改课程", detail };
}

/**
 * 把 AI 吐回的原始 actions 数组归一化。
 * 不认识的、形状不对的、值非法的一律**丢弃并记原因**，绝不猜。
 *
 * `notes` 是当前便签全量；`vaultPaths` 是知识库文件库的路径清单
 * （null = 知识库不可用，通常是没配库根 —— 知识类意图一律丢弃并说明）。
 */
export function buildPlan(
  rawActions: unknown[],
  classes: ClassEntity[],
  prefs: Prefs,
  notes: NoteEntity[] = [],
  vaultPaths: string[] | null = null,
  vaultChars: Map<string, number> = new Map(),
): AiPlan {
  const actions: AiPlanAction[] = [];
  const skipped: string[] = [];

  for (const item of rawActions) {
    if (!item || typeof item !== "object") {
      skipped.push("一条无法理解的指令已丢弃");
      continue;
    }
    const raw = item as Record<string, unknown>;
    const type = String(raw.type ?? "");

    if (type === "class.save") {
      const c = (raw.class ?? raw.entity) as Record<string, unknown> | undefined;
      if (!c || typeof c !== "object") {
        skipped.push("一条课程修改缺少内容，已丢弃");
        continue;
      }

      // 定位改前：优先 id；id 没命中且带了课程名、名字恰好唯一命中时按名字匹配。
      // 提示词要求「只给需要设置的字段」，所以模型改课时**经常不带 title** ——
      // 定位到改前后用改前的课程名补上，不能因为缺 title 就把整条意图丢掉。
      const id = Math.floor(Number(c.id) || 0);
      let before = id > 0 ? (classes.find((x) => x.id === id) ?? null) : null;
      let title = String(c.title ?? "").trim();
      let matched = "";
      if (!before && title) {
        const byName = classes.filter((x) => x.title === title);
        if (byName.length === 1) {
          before = byName[0];
          matched = "按课程名匹配（AI 给的 id 不存在）";
        }
      }
      if (!title && before) title = before.title;

      if (!title) {
        skipped.push("一条课程修改没有课程名，也没法按 id 定位到已有课程，已丢弃");
        continue;
      }
      // 实验修复：改「已有课程」的某个字段时，模型按提示词只带需要改的字段，
      // dayOfWeek/startTime/endTime 经常缺省 —— 和 title 一样从改前课程补齐，
      // 不能当非法输入丢弃（否则改教室、改老师这类意图永远出不了预览卡）。
      // 只有「新建课程」或改前也不存在时才要求模型给全。
      const day = normDay(c.dayOfWeek) ?? (before ? before.dayOfWeek : null);
      const start = normTime(c.startTime) ?? (before ? before.startTime : null);
      const end = normTime(c.endTime) ?? (before ? before.endTime : null);
      if (!day) {
        skipped.push(`「${title}」的星期不认识（${String(c.dayOfWeek)}），已丢弃`);
        continue;
      }
      if (!start || !end) {
        skipped.push(`「${title}」的时间格式不对（${String(c.startTime)}–${String(c.endTime)}），已丢弃`);
        continue;
      }
      if (start >= end) {
        skipped.push(`「${title}」的结束时间不晚于开始时间，已丢弃`);
        continue;
      }
      const picked: Partial<ClassEntity> = {
        title,
        dayOfWeek: day,
        startTime: start,
        endTime: end,
      };
      if (c.room !== undefined) picked.room = String(c.room ?? "").trim();
      if (c.teacher !== undefined) picked.teacher = String(c.teacher ?? "").trim();
      if (c.weeks !== undefined) picked.weeks = String(c.weeks ?? "").trim();
      if (c.date !== undefined) picked.date = String(c.date ?? "").trim();

      if (before) {
        actions.push({
          kind: "class.save",
          before,
          after: {
            ...before,
            ...picked,
            id: before.id,
            uid: before.uid,
            updatedAt: Date.now(),
            deletedAt: 0,
          },
        });
        if (matched) skipped.push(`「${title}」${matched}`);
      } else {
        actions.push({
          kind: "class.save",
          before: null,
          after: { ...EMPTY_CLASS, ...picked, id: 0, uid: "", updatedAt: Date.now(), deletedAt: 0 },
        });
      }
      continue;
    }

    if (type === "class.delete") {
      const id = Math.floor(Number(raw.id) || 0);
      const before = id > 0 ? (classes.find((x) => x.id === id) ?? null) : null;
      if (!before) {
        skipped.push(`要删除的课程 id ${raw.id ?? "(空)"} 不存在，已丢弃`);
        continue;
      }
      actions.push({ kind: "class.delete", before });
      continue;
    }

    if (type === "prefs.set") {
      const p = raw.prefs as Record<string, unknown> | undefined;
      if (!p || typeof p !== "object") {
        skipped.push("一条设置修改缺少内容，已丢弃");
        continue;
      }
      for (const [key, value] of Object.entries(p)) {
        const spec = PREF_SPECS.find((s) => s.key === key);
        if (!spec) {
          skipped.push(`不支持修改「${key}」，已丢弃`);
          continue;
        }
        let next: unknown = value;
        if (spec.kind === "boolean") next = value === true || value === "true";
        if (spec.kind === "accent") {
          const id = String(value).toLowerCase();
          if (!ACCENT_IDS_CONST.includes(id)) {
            skipped.push(`主题色「${String(value)}」不在可选列表里，已丢弃`);
            continue;
          }
          next = id;
        }
        if (spec.kind === "number") {
          next = Math.floor(Number(value));
          if (!Number.isFinite(next as number)) {
            skipped.push(`「${spec.label}」的值不是数字，已丢弃`);
            continue;
          }
          if (spec.range && !spec.range.includes(next as number)) {
            skipped.push(`「${spec.label}」的值 ${String(value)} 超出范围，已丢弃`);
            continue;
          }
        }
        if (prefs[key] === next) continue; // 没变化，不进计划
        actions.push({ kind: "prefs.set", key, label: spec.label, before: prefs[key], after: next });
      }
      continue;
    }

    if (type === "note.save") {
      const n = (raw.note ?? raw.entity) as Record<string, unknown> | undefined;
      if (!n || typeof n !== "object") {
        skipped.push("一条便签修改缺少内容，已丢弃");
        continue;
      }
      const id = Math.floor(Number(n.id) || 0);
      let before = id > 0 ? (notes.find((x) => x.id === id) ?? null) : null;
      let title = String(n.title ?? "").trim();
      let matched = "";
      if (!before && title) {
        const byName = notes.filter((x) => x.title === title);
        if (byName.length === 1) {
          before = byName[0];
          matched = "按便签标题匹配（AI 给的 id 不存在）";
        }
      }
      if (!title && before) title = before.title;
      if (!title) {
        skipped.push("一条便签修改没有标题，也没法按 id 定位到已有便签，已丢弃");
        continue;
      }

      const picked: Partial<NoteEntity> = { title };
      if (n.content !== undefined) picked.content = String(n.content ?? "");
      if (n.colorIndex !== undefined) {
        const ci = Math.floor(Number(n.colorIndex));
        if (!Number.isFinite(ci) || ci < 0 || ci >= NOTE_COLORS) {
          skipped.push(`便签「${title}」的颜色编号越界（${String(n.colorIndex)}，0–${NOTE_COLORS - 1}），已丢弃`);
          continue;
        }
        picked.colorIndex = ci;
      }
      const deadline = normDeadline(n.deadlineAt ?? n.deadline);
      if (deadline === null) {
        skipped.push(`便签「${title}」的截止时间格式不对（${String(n.deadlineAt ?? n.deadline)}，要 yyyy-MM-dd [HH:mm]），已丢弃`);
        continue;
      }
      if (deadline !== undefined) picked.deadlineAt = deadline;

      if (before) {
        actions.push({
          kind: "note.save",
          before,
          after: { ...before, ...picked, id: before.id, uid: before.uid, updatedAt: Date.now(), deletedAt: 0 },
        });
        if (matched) skipped.push(`「${title}」${matched}`);
      } else {
        // 新便签排最上面：与 NotesPage 的「取当前最小 position - 1」同一手法
        const minPos = notes.length ? Math.min(...notes.map((x) => x.position)) : 0;
        actions.push({
          kind: "note.save",
          before: null,
          after: {
            ...EMPTY_NOTE,
            ...picked,
            id: 0,
            uid: "",
            position: minPos - 1,
            createdAt: Date.now(),
            updatedAt: Date.now(),
            deletedAt: 0,
          },
        });
      }
      continue;
    }

    if (type === "note.delete") {
      const id = Math.floor(Number(raw.id) || 0);
      const before = id > 0 ? (notes.find((x) => x.id === id) ?? null) : null;
      if (!before) {
        skipped.push(`要删除的便签 id ${raw.id ?? "(空)"} 不存在，已丢弃`);
        continue;
      }
      actions.push({ kind: "note.delete", before });
      continue;
    }

    if (type === "knowledge.write" || type === "knowledge.trash") {
      if (vaultPaths === null) {
        skipped.push("知识库还没配置库根，AI 动不了文件库，该意图已丢弃");
        continue;
      }
      const path = normVaultPath(raw.path ?? (raw.file as Record<string, unknown> | undefined)?.path);
      if (!path) {
        skipped.push(`一条知识库指令的路径不合法（${String(raw.path ?? "(空)")}），已丢弃`);
        continue;
      }
      const exists = vaultPaths.includes(path);
      if (type === "knowledge.trash") {
        if (!exists) {
          skipped.push(`要移入回收站的文件「${path}」在库清单里不存在，已丢弃`);
          continue;
        }
        actions.push({ kind: "knowledge.trash", path });
        continue;
      }
      if (raw.content === undefined || typeof raw.content !== "string") {
        skipped.push(`写入「${path}」缺 content 字符串，已丢弃`);
        continue;
      }
      actions.push({
        kind: "knowledge.write",
        path,
        before: exists ? { chars: vaultChars.get(path) ?? 0 } : null,
        content: raw.content,
      });
      continue;
    }

    skipped.push(`不认识的指令类型「${type || "(空)"}」，已丢弃`);
  }

  return { actions, skipped };
}

/**
 * 从 AI 的回复正文里拆出（回复文本 + 意图 JSON）。
 * 约定：意图放在最后一个 ```stumate / ```json 围栏块里；没有围栏但整段
 * 看起来就是一个 JSON 对象时也试着解析。解析失败 → 全文当普通回复。
 */
export function parseAssistantReply(
  content: string,
  classes: ClassEntity[],
  prefs: Prefs,
  notes: NoteEntity[] = [],
  vaultPaths: string[] | null = null,
  vaultChars: Map<string, number> = new Map(),
): { text: string; plan: AiPlan } {
  const empty: AiPlan = { actions: [], skipped: [] };
  const fence = /```(?:stumate|json)\s*([\s\S]*?)```/gi;
  let last: RegExpExecArray | null = null;
  for (let m = fence.exec(content); m; m = fence.exec(content)) last = m;

  let outside = content;
  let rawObj: { reply?: unknown; actions?: unknown } | null = null;

  if (last) {
    outside = (content.slice(0, last.index) + content.slice(last.index + last[0].length)).trim();
    rawObj = tryParseObject(last[1]);
  } else if (content.trimStart().startsWith("{")) {
    rawObj = tryParseObject(content);
    if (rawObj) outside = "";
  }

  if (rawObj && Array.isArray(rawObj.actions)) {
    const plan = buildPlan(rawObj.actions as unknown[], classes, prefs, notes, vaultPaths, vaultChars);
    const blockReply = typeof rawObj.reply === "string" ? rawObj.reply.trim() : "";
    const parts = [outside.trim(), blockReply].filter(Boolean);
    return { text: parts.join("\n"), plan };
  }
  return { text: content.trim(), plan: empty };
}

function tryParseObject(text: string): { reply?: unknown; actions?: unknown } | null {
  const trimmed = text.trim();
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(trimmed.slice(start, end + 1));
    return parsed && typeof parsed === "object" ? (parsed as { reply?: unknown; actions?: unknown }) : null;
  } catch {
    return null;
  }
}
