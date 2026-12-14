/**
 * 应用链路回归（v1.8.1-b）：AI 预览卡「应用修改」后，
 * 设置必须走 rt.setPref（写库 + 刷 App 状态同一条路），
 * 课程必须走 saveClass / deleteClass 并触发 reloadClasses。
 * 1.8.1-a 的 bug：设置直接调底层 api.setPref，只写库不刷状态，
 * 界面看起来就是「没应用」。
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
  },
  errorText: (e: unknown) => String(e),
}));

import { api } from "../../api";
import { applyAiPlan, dismissAiPlan, sendAiMessage, setAiRuntime } from "../chat";
import { EMPTY_CLASS, type ClassEntity, type Prefs } from "../../model/types";

const PREFS = {
  themeMode: 0, accent: "blue", advanceMinutes: 5, reminderMode: 0,
  notifyEnabled: true, weekGrid: true, plainColors: false, sidebarCollapsed: false,
  closeAction: 0, autoStart: false, experimentalKnowledge: false,
} as unknown as Prefs;

const CLASSES: ClassEntity[] = [
  { ...EMPTY_CLASS, id: 1, uid: "u1", title: "高等数学", dayOfWeek: "Monday", startTime: "08:00", endTime: "09:40", room: "A101", teacher: "", weeks: "", date: "", updatedAt: 1, deletedAt: 0 },
];

function makeRuntime() {
  return {
    getClasses: vi.fn(() => CLASSES),
    getPrefs: vi.fn(() => PREFS),
    reloadClasses: vi.fn(async () => undefined),
    setPref: vi.fn(async () => undefined),
    toast: vi.fn(),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("AI 应用链路", () => {
  it("应用后：设置走 rt.setPref，课程走 saveClass + reloadClasses，卡片转已应用", async () => {
    const rt = makeRuntime();
    setAiRuntime(rt);

    await sendAiMessage("切深色主题，高数挪到周二上午");
    // 助手回复 = 第 2 条消息
    await applyAiPlan(2);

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

  it("忽略后不能应用；重复应用被拒绝", async () => {
    const rt = makeRuntime();
    setAiRuntime(rt);
    await sendAiMessage("随便改点什么");
    dismissAiPlan(2);
    vi.clearAllMocks();
    await applyAiPlan(2);
    expect(rt.setPref).not.toHaveBeenCalled();
    expect(api.saveClass).not.toHaveBeenCalled();
    await applyAiPlan(2); // dismissed 状态再点也没用
    expect(rt.setPref).not.toHaveBeenCalled();
  });
});
