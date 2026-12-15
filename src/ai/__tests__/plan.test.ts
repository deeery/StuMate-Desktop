/**
 * AI 修改计划的归一化测试（v1.8.1-a）。
 *
 * buildPlan 是「AI 的话能不能安全落库」的唯一闸门 —— 模型吐什么都有可能，
 * 这里把每条归一化规则都钉住：能进的进（改前→改后配齐），不能进的带原因
 * 丢进 skipped，绝不猜。
 */

import { describe, expect, it } from "vitest";
import { buildPlan, normVaultPath, parseAssistantReply, PREF_SPECS } from "../plan";
import { EMPTY_CLASS, EMPTY_NOTE, type ClassEntity, type NoteEntity, type Prefs } from "../../model/types";

function makePrefs(over: Partial<Prefs> = {}): Prefs {
  return {
    advanceMinutes: 5,
    autoStart: false,
    showPopup: true,
    reminderMode: 1,
    firstRun: false,
    themeMode: 1,
    accent: "blue",
    week1Monday: 0,
    weekGrid: true,
    plainColors: false,
    sidebarCollapsed: false,
    closeAction: 0,
    notifyEnabled: true,
    autoCheckUpdate: true,
    notifyUpdate: true,
    vaultRoot: "",
    vaultMigrated: false,
    experimentalKnowledge: false,
    ...over,
  };
}

const existing: ClassEntity = {
  ...EMPTY_CLASS,
  id: 3,
  title: "高数",
  dayOfWeek: "Monday",
  startTime: "08:00",
  endTime: "09:40",
  room: "A101",
  uid: "u-3",
  updatedAt: 1000,
};

const CLASSES = [existing];

describe("buildPlan · class.save", () => {
  it("新建课程：中文星期归一化、id/uid 留空", () => {
    const plan = buildPlan(
      [
        {
          type: "class.save",
          class: { title: "英语", dayOfWeek: "周三", startTime: "10:00", endTime: "11:40" },
        },
      ],
      CLASSES,
      makePrefs(),
    );
    expect(plan.skipped).toEqual([]);
    expect(plan.actions).toHaveLength(1);
    const a = plan.actions[0];
    if (a.kind !== "class.save") return expect.unreachable();
    expect(a.before).toBeNull();
    expect(a.after.id).toBe(0);
    expect(a.after.uid).toBe("");
    expect(a.after.dayOfWeek).toBe("Wednesday");
    expect(a.after.startTime).toBe("10:00");
    expect(a.after.endTime).toBe("11:40");
    expect(a.after.updatedAt).toBeGreaterThan(0);
  });

  it("修改已有课程：保住 uid 与未提及的字段", () => {
    const plan = buildPlan(
      [
        {
          type: "class.save",
          class: { id: 3, title: "高数", dayOfWeek: "Monday", startTime: "09:00", endTime: "10:40" },
        },
      ],
      CLASSES,
      makePrefs(),
    );
    const a = plan.actions[0];
    if (a.kind !== "class.save") return expect.unreachable();
    expect(a.before!.id).toBe(3);
    expect(a.after.uid).toBe("u-3");
    expect(a.after.room).toBe("A101"); // AI 没提 → 沿用改前
    expect(a.after.startTime).toBe("09:00");
  });

  it("只带 id 不带 title（模型省略未变字段）→ 用改前的课程名补齐，不丢弃", () => {
    const plan = buildPlan(
      [
        {
          type: "class.save",
          class: { id: 3, dayOfWeek: "Wednesday", startTime: "14:00", endTime: "15:30", room: "B203" },
        },
      ],
      CLASSES,
      makePrefs(),
    );
    expect(plan.actions).toHaveLength(1);
    const a = plan.actions[0];
    if (a.kind !== "class.save") return expect.unreachable();
    expect(a.before!.id).toBe(3);
    expect(a.after.title).toBe("高数");
    expect(a.after.uid).toBe("u-3");
    expect(a.after.room).toBe("B203");
    expect(plan.skipped).toEqual([]);
  });

  it("id 不存在但课程名唯一命中时按名字匹配，并留说明", () => {
    const plan = buildPlan(
      [
        {
          type: "class.save",
          class: { id: 999, title: "高数", dayOfWeek: "Friday", startTime: "09:00", endTime: "10:40" },
        },
      ],
      CLASSES,
      makePrefs(),
    );
    const a = plan.actions[0];
    if (a.kind !== "class.save") return expect.unreachable();
    expect(a.before!.id).toBe(3);
    expect(a.after.dayOfWeek).toBe("Friday");
    expect(plan.skipped.some((s) => s.includes("按课程名匹配"))).toBe(true);
  });

  it("时间倒挂 / 星期不认识 / 没课程名 → 丢弃并说明", () => {
    const plan = buildPlan(
      [
        { type: "class.save", class: { title: "X", dayOfWeek: "Monday", startTime: "10:00", endTime: "09:00" } },
        { type: "class.save", class: { title: "Y", dayOfWeek: "周末八", startTime: "10:00", endTime: "11:00" } },
        { type: "class.save", class: { dayOfWeek: "Monday", startTime: "10:00", endTime: "11:00" } },
      ],
      CLASSES,
      makePrefs(),
    );
    expect(plan.actions).toHaveLength(0);
    expect(plan.skipped).toHaveLength(3);
  });
});

describe("buildPlan · class.delete", () => {
  it("按 id 删除已有课程", () => {
    const plan = buildPlan([{ type: "class.delete", id: 3 }], CLASSES, makePrefs());
    const a = plan.actions[0];
    expect(a.kind).toBe("class.delete");
    if (a.kind === "class.delete") expect(a.before.id).toBe(3);
  });

  it("删除不存在的 id → 丢弃", () => {
    const plan = buildPlan([{ type: "class.delete", id: 42 }], CLASSES, makePrefs());
    expect(plan.actions).toHaveLength(0);
    expect(plan.skipped[0]).toContain("不存在");
  });
});

describe("buildPlan · prefs.set", () => {
  it("合法修改进计划，改前→改后配齐", () => {
    const plan = buildPlan(
      [{ type: "prefs.set", prefs: { themeMode: 2, accent: "teal" } }],
      CLASSES,
      makePrefs(),
    );
    expect(plan.actions).toHaveLength(2);
    const theme = plan.actions.find((a) => a.kind === "prefs.set" && a.key === "themeMode");
    if (!theme || theme.kind !== "prefs.set") return expect.unreachable();
    expect(theme.before).toBe(1);
    expect(theme.after).toBe(2);
  });

  it("值相同 → 不进计划；越界 / 未知键 → 丢弃", () => {
    const plan = buildPlan(
      [
        { type: "prefs.set", prefs: { themeMode: 1, accent: "red", vaultRoot: "C:/x", reminderMode: 9 } },
      ],
      CLASSES,
      makePrefs(),
    );
    expect(plan.actions).toHaveLength(0);
    expect(plan.skipped).toHaveLength(3);
  });

  it("白名单与设置页的开关对得上（防漂移）", () => {
    const keys = PREF_SPECS.map((s) => s.key);
    expect(keys).toContain("themeMode");
    expect(keys).toContain("accent");
    expect(keys).toContain("reminderMode");
    expect(keys).not.toContain("vaultRoot"); // 路径类永远不让 AI 碰
    expect(keys).not.toContain("showPopup"); // 已废弃
  });
});

describe("parseAssistantReply", () => {
  const fence = (inner: string) => `\`\`\`stumate\n${inner}\n\`\`\``;

  it("从 stumate 围栏里拆出意图，正文保留围栏外的文字", () => {
    const raw = `已经帮你准备好修改：\n${fence('{"reply":"把高数挪到周五","actions":[{"type":"class.save","class":{"id":3,"title":"高数","dayOfWeek":"Friday","startTime":"09:00","endTime":"10:40"}}]}')}`;
    const { text, plan } = parseAssistantReply(raw, CLASSES, makePrefs());
    expect(text).toBe("已经帮你准备好修改：\n把高数挪到周五");
    expect(plan.actions).toHaveLength(1);
  });

  it("没有围栏的纯聊天 → 无计划", () => {
    const { text, plan } = parseAssistantReply("今天天气不错，有什么课？", CLASSES, makePrefs());
    expect(text).toBe("今天天气不错，有什么课？");
    expect(plan.actions).toHaveLength(0);
  });

  it("围栏里 JSON 坏了 → 全文当普通回复，不出计划", () => {
    const raw = `正文\n${fence('{"actions": [ 坏掉了')}`;
    const { text, plan } = parseAssistantReply(raw, CLASSES, makePrefs());
    expect(plan.actions).toHaveLength(0);
    expect(text).toContain("正文");
  });
});

describe("便签与知识库意图归一化（v1.8.2）", () => {
  it("note.save 新建：position 取当前最小-1，截止支持日期串与清除", () => {
    const notes: NoteEntity[] = [{ ...EMPTY_NOTE, id: 2, uid: "n2", title: "旧签", position: 3, deletedAt: 0 }];
    const raw = [
      { type: "note.save", note: { title: "买书", content: "两本", colorIndex: 5, deadlineAt: "2026-12-20" } },
      { type: "note.save", note: { id: 2, deadlineAt: null } },
    ];
    const { actions, skipped } = buildPlan(raw, [], makePrefs(), notes);
    expect(skipped).toEqual([]);
    expect(actions).toHaveLength(2);
    const created = actions[0] as Extract<typeof actions[0], { kind: "note.save" }>;
    expect(created.before).toBeNull();
    expect(created.after.position).toBe(2);
    expect(created.after.deadlineAt).toBe(new Date(2026, 11, 20, 8, 0, 0).getTime());
    const patched = actions[1] as Extract<typeof actions[1], { kind: "note.save" }>;
    expect(patched.after.id).toBe(2);
    expect(patched.after.deadlineAt).toBe(0);
    expect(patched.after.title).toBe("旧签"); // 缺 title 用改前补
  });

  it("note.save 颜色越界与截止格式非法时整条丢弃并说明", () => {
    const raw = [
      { type: "note.save", note: { title: "a", colorIndex: 9 } },
      { type: "note.save", note: { title: "b", deadlineAt: "20号" } },
    ];
    const { actions, skipped } = buildPlan(raw, [], makePrefs(), []);
    expect(actions).toHaveLength(0);
    expect(skipped.some((s) => s.includes("颜色编号越界"))).toBe(true);
    expect(skipped.some((s) => s.includes("截止时间格式不对"))).toBe(true);
  });

  it("note.delete 按 id 定位；不存在的 id 丢弃", () => {
    const notes: NoteEntity[] = [{ ...EMPTY_NOTE, id: 7, uid: "n7", title: "x", deletedAt: 0 }];
    const { actions, skipped } = buildPlan([{ type: "note.delete", id: 7 }, { type: "note.delete", id: 99 }], [], makePrefs(), notes);
    expect(actions).toHaveLength(1);
    expect((actions[0] as { kind: string }).kind).toBe("note.delete");
    expect(skipped.some((s) => s.includes("不存在"))).toBe(true);
  });

  it("knowledge.write：忘写 .md 自动补；.. 与隐藏段拒绝；未配库根整类丢弃", () => {
    const vaultPaths = ["高数/极限.md"];
    const chars = new Map([["高数/极限.md", 5]]);
    const raw = [
      { type: "knowledge.write", path: "高数/极限", content: "全文" },
      { type: "knowledge.write", path: "../逃逸.md", content: "x" },
      { type: "knowledge.write", path: ".trash/x.md", content: "x" },
    ];
    const { actions, skipped } = buildPlan(raw, [], makePrefs(), [], vaultPaths, chars);
    expect(actions).toHaveLength(1);
    const w = actions[0] as { kind: string; path: string; before: { chars: number } | null };
    expect(w.path).toBe("高数/极限.md");
    expect(w.before).toEqual({ chars: 5 });

    const blocked = buildPlan([{ type: "knowledge.write", path: "a.md", content: "x" }], [], makePrefs(), [], null);
    expect(blocked.actions).toHaveLength(0);
    expect(blocked.skipped.some((s) => s.includes("没配置库根"))).toBe(true);
    const rejected = buildPlan(raw, [], makePrefs(), [], vaultPaths, chars);
    expect(rejected.skipped.filter((s) => s.includes("路径不合法"))).toHaveLength(2);
  });

  it("knowledge.trash：清单里不存在不删；write 缺 content 丢弃", () => {
    const raw = [
      { type: "knowledge.trash", path: "不存在.md" },
      { type: "knowledge.write", path: "a.md" },
    ];
    const { actions, skipped } = buildPlan(raw, [], makePrefs(), [], ["高数/极限.md"], new Map());
    expect(actions).toHaveLength(0);
    expect(skipped.some((s) => s.includes("不存在"))).toBe(true);
    expect(skipped.some((s) => s.includes("缺 content"))).toBe(true);
  });

  it("normVaultPath：反斜杠/多余斜杠/空段归一，非 .md 补后缀", () => {
    expect(normVaultPath("a\\b//c")).toBe("a/b/c.md");
    expect(normVaultPath("/x/y.md/")).toBe("x/y.md");
    expect(normVaultPath("A.MD")).toBe("A.MD");
    expect(normVaultPath("..")).toBeNull();
    expect(normVaultPath("")).toBeNull();
  });
});
