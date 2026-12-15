/**
 * 应用链路回归（v1.8.1-b 起；v1.8.2 扩到便签与知识库）：
 * - 设置必须走 rt.setPref（写库 + 刷 App 状态同一条路）；
 * - 课程必须走 saveClass / deleteClass 并触发 reloadClasses；
 * - 便签必须走 saveNote / deleteNote 并触发 reloadNotes；
 * - 知识库必须走 vaultWrite / vaultTrash（路径已在归一化层验证）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../api", () => ({
  api: {
    aiChat: vi.fn(async () =>
      [
        "好的，已准备好修改：",
        "```stumate",
        JSON.stringify({
          reply: "拟切换深色主题并把高数移到周二",
          actions: [
            { type: "prefs.set", prefs: { themeMode: 2 } },
            { type: "class.save", class: { id: 1, dayOfWeek: "Tuesday", startTime: "10:00", endTime: "11:40" } },
          ],
        }),
        "```",
      ].join("\n"),
    ),
    saveClass: vi.fn(async (e: unknown) => e),
    deleteClass: vi.fn(async () => undefined),
    saveNote: vi.fn(async (e: unknown) => e),
    deleteNote: vi.fn(async () => undefined),
    vaultScan: vi.fn(async () => [
      { path: "高数/极限.md", isDir: false, mtime: 20, size: 12 },
      { path: "旧稿", isDir: true, mtime: 10, size: 0 },
    ]),
    vaultRead: vi.fn(async () => ({ content: "极限的 epsilon 定义…", mtime: 20 })),
    vaultWrite: vi.fn(async () => ({ conflict: false, mtime: 99, path: "高数/极限.md" })),
    vaultTrash: vi.fn(async () => "trash-20261215-103000"),
  },
  errorText: (e: unknown) => String(e),
}));

import { api } from "../../api";
import { applyAiPlan, clearAiChat, dismissAiPlan, peekAiMessages, sendAiMessage, setAiRuntime } from "../chat";
import { EMPTY_CLASS, EMPTY_NOTE, type ClassEntity, type NoteEntity, type Prefs } from "../../model/types";

const PREFS = {
  themeMode: 0, accent: "blue", advanceMinutes: 5, reminderMode: 0,
  notifyEnabled: true, weekGrid: true, plainColors: false, sidebarCollapsed: false,
  closeAction: 0, autoStart: false, experimentalKnowledge: false,
  vaultRoot: "D:\\Vault",
} as unknown as Prefs;

const CLASSES: ClassEntity[] = [
  { ...EMPTY_CLASS, id: 1, uid: "u1", title: "高等数学", dayOfWeek: "Monday", startTime: "08:00", endTime: "09:40", room: "A101", teacher: "", weeks: "", date: "", updatedAt: 1, deletedAt: 0 },
];

const NOTES: NoteEntity[] = [
  { ...EMPTY_NOTE, id: 5, uid: "n1", title: "背单词", content: "list 20", position: 0, updatedAt: 1, deletedAt: 0 },
];

function makeRuntime() {
  return {
    getClasses: vi.fn(() => CLASSES),
    getPrefs: vi.fn(() => PREFS),
    getNotes: vi.fn(() => NOTES),
    reloadClasses: vi.fn(async () => undefined),
    reloadNotes: vi.fn(async () => undefined),
    setPref: vi.fn(async () => undefined),
    toast: vi.fn(),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  clearAiChat();
});

/** 发一句话，取回助手回复的消息 id（模块单例的 seq 跨用例累加，别写死 2） */
async function sendThenApplyTarget(text: string): Promise<number> {
  await sendAiMessage(text);
  const assistant = peekAiMessages().find((m) => m.role === "assistant");
  expect(assistant).toBeDefined();
  return assistant!.id;
}

describe("AI 应用链路", () => {
  it("应用后：设置走 rt.setPref，课程走 saveClass + reloadClasses，卡片转已应用", async () => {
    const rt = makeRuntime();
    setAiRuntime(rt);

    const msgId = await sendThenApplyTarget("切深色主题，高数挪到周二上午");
    await applyAiPlan(msgId);

    expect(rt.setPref).toHaveBeenCalledTimes(1);
    expect(rt.setPref).toHaveBeenCalledWith("themeMode", 2);
    expect(api.saveClass).toHaveBeenCalledTimes(1);
    const saved = (api.saveClass as ReturnType<typeof vi.fn>).mock.calls[0][0] as ClassEntity;
    expect(saved.id).toBe(1);
    expect(saved.dayOfWeek).toBe("Tuesday");
    expect(saved.startTime).toBe("10:00");
    expect(saved.endTime).toBe("11:40");
    // 改前字段要保留（沿用 before 的 title/uid）
    expect(saved.title).toBe("高等数学");
    expect(saved.uid).toBe("u1");
    expect(rt.reloadClasses).toHaveBeenCalledTimes(1);
    expect(rt.toast).toHaveBeenCalledWith(expect.stringContaining("已应用 2 项"));
  });

  it("便签新建/修改走 saveNote + reloadNotes（position 取当前最小-1）", async () => {
    (api.aiChat as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      [
        "好：",
        "```stumate",
        JSON.stringify({
          actions: [
            { type: "note.save", note: { title: "买草稿纸", content: "A4 两包", colorIndex: 3 } },
            { type: "note.save", note: { id: 5, content: "list 20-22" } },
          ],
        }),
        "```",
      ].join("\n"),
    );
    const rt = makeRuntime();
    setAiRuntime(rt);

    const msgId = await sendThenApplyTarget("帮我记买草稿纸，再把背单词的内容补到 list 22");
    await applyAiPlan(msgId);

    expect(api.saveNote).toHaveBeenCalledTimes(2);
    const created = (api.saveNote as ReturnType<typeof vi.fn>).mock.calls[0][0] as NoteEntity;
    expect(created.id).toBe(0);
    expect(created.title).toBe("买草稿纸");
    expect(created.colorIndex).toBe(3);
    expect(created.position).toBeLessThan(0); // 比「背单词」的 0 更小
    const patched = (api.saveNote as ReturnType<typeof vi.fn>).mock.calls[1][0] as NoteEntity;
    expect(patched.id).toBe(5);
    expect(patched.title).toBe("背单词"); // 改前的标题要保留
    expect(patched.content).toBe("list 20-22");
    expect(rt.reloadNotes).toHaveBeenCalledTimes(1);
    expect(rt.toast).toHaveBeenCalledWith(expect.stringContaining("已应用 2 项"));
  });

  it("知识库：knowledge.write 自动补 .md 并整篇替换；knowledge.trash 走 vaultTrash", async () => {
    (api.aiChat as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      [
        "好：",
        "```stumate",
        JSON.stringify({
          actions: [
            { type: "knowledge.write", path: "高数/极限", content: "# 极限\n\\epsilon-δ 定义…" },
            { type: "knowledge.trash", path: "高数/极限.md" },
          ],
        }),
        "```",
      ].join("\n"),
    );
    const rt = makeRuntime();
    setAiRuntime(rt);

    const msgId = await sendThenApplyTarget("把极限笔记补全，然后删掉旧稿");
    await applyAiPlan(msgId);

    expect(api.vaultWrite).toHaveBeenCalledWith("D:\\Vault", "高数/极限.md", "# 极限\n\\epsilon-δ 定义…", null);
    expect(api.vaultTrash).toHaveBeenCalledWith("D:\\Vault", "高数/极限.md");
    expect(rt.toast).toHaveBeenCalledWith(expect.stringContaining("已应用 2 项"));
  });

  it("忽略后不能应用；重复应用被拒绝", async () => {
    const rt = makeRuntime();
    setAiRuntime(rt);
    const msgId = await sendThenApplyTarget("随便改点什么");
    dismissAiPlan(msgId);
    vi.clearAllMocks();
    await applyAiPlan(2);
    expect(rt.setPref).not.toHaveBeenCalled();
    expect(api.saveClass).not.toHaveBeenCalled();
    await applyAiPlan(2); // dismissed 状态再点也没用
    expect(rt.setPref).not.toHaveBeenCalled();
  });
});
