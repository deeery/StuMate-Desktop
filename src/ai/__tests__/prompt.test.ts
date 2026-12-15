/**
 * 系统提示词的「当前时间 + 周次」注入测试（v1.8.1-d）。
 *
 * 用假时钟冻结时间，断言提示词里出现确切的日期/星期/周次；
 * 未校准（week1Monday = 0）时必须如实说「未校准」，不许 AI 自己猜。
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { buildSystemPrompt } from "../config";
import { mondayOf } from "../../model/weekSchedule";
import { EMPTY_CLASS, type Prefs } from "../../model/types";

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

afterEach(() => {
  vi.useRealTimers();
});

describe("buildSystemPrompt 的当前时间与周次注入", () => {
  it("提示词含当前日期、星期与时刻（假时钟 2026-12-15 10:30 周二）", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 15, 10, 30, 0));
    const prompt = buildSystemPrompt([EMPTY_CLASS], makePrefs());
    expect(prompt).toContain("当前时间：2026-12-15 周二 10:30");
  });

  it("已校准时给出正确的学期周次（week1Monday = 本周一 → 第 1 周）", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 15, 10, 30, 0));
    const monday = mondayOf(Date.now());
    const prompt = buildSystemPrompt([], makePrefs({ week1Monday: monday }));
    expect(prompt).toContain("当前是第 1 周");
  });

  it("跨多周正确累加（第 1 周的周一在 5 周前 → 第 6 周）", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 15, 10, 30, 0));
    const monday = mondayOf(Date.now()) - 5 * 7 * 24 * 60 * 60 * 1000;
    const prompt = buildSystemPrompt([], makePrefs({ week1Monday: monday }));
    expect(prompt).toContain("当前是第 6 周");
  });

  it("未校准（week1Monday = 0）时如实说明，不含周次断言", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 15, 10, 30, 0));
    const prompt = buildSystemPrompt([], makePrefs({ week1Monday: 0 }));
    expect(prompt).toContain("学期周次未校准");
    expect(prompt).not.toMatch(/当前是第 \d+ 周/);
  });

  it("课程列表与设置快照仍然在提示词里", () => {
    const cls = { ...EMPTY_CLASS, id: 7, title: "大学英语" };
    const prompt = buildSystemPrompt([cls], makePrefs());
    expect(prompt).toContain("大学英语");
    expect(prompt).toContain("当前设置（JSON 对象）");
  });
});
