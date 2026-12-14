/**
 * AI 修改计划的纯模型层（v1.8.1-a）。
 *
 * AI 吐回来的 JSON **永远不直接落库**：这里先把它的意图归一化成
 * 「改前 → 改后」的可渲染动作，界面据此出预览卡，用户点了「应用」
 * 才由 chat.ts 逐条走真正的 api。
 *
 * 全文件无副作用、无 api 依赖 —— vitest 直接测。
 */

import { EMPTY_CLASS, type ClassEntity, type Prefs } from "../model/types";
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
  | { kind: "prefs.set"; key: string; label: string; before: unknown; after: unknown };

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

/** 课程的一行摘要：「高数 · 周一 08:00–09:40 · A101」 */
export function classSummary(c: ClassEntity): string {
  const place = c.room ? ` · ${c.room}` : "";
  return `${c.title || "(未命名)"} · ${DAY_CN[c.dayOfWeek] ?? c.dayOfWeek} ${c.startTime}–${c.endTime}${place}`;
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
 */
export function buildPlan(rawActions: unknown[], classes: ClassEntity[], prefs: Prefs): AiPlan {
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
      const day = normDay(c.dayOfWeek);
      const start = normTime(c.startTime);
      const end = normTime(c.endTime);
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
    const plan = buildPlan(rawObj.actions as unknown[], classes, prefs);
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
