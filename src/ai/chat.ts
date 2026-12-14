/**
 * AI 会话服务（v1.8.1-a）。
 *
 * 会话状态放在模块级单例里而不是组件 state：右侧贴合面板和「AI」页共用
 * 同一份对话 —— 面板里聊到一半切去 AI 页，接着聊；关掉面板记录也不丢。
 * 渲染端用 `useSyncExternalStore` 订阅，与 `panel.ts` 同一套小轮子。
 *
 * 出网走 Rust 的 `ai_chat` 命令（native-tls，与云同步同一条路线）。
 * 系统提示词里每次都现场拼课程与设置的最新快照，AI 不会拿到过期数据。
 */

import { useSyncExternalStore } from "react";
import { api, errorText } from "../api";
import type { ClassEntity, Prefs } from "../model/types";
import { AI_API_KEY, AI_BASE_URL, AI_MODEL, buildSystemPrompt } from "./config";
import { parseAssistantReply, type AiPlan } from "./plan";

export interface AiChatMessage {
  id: number;
  role: "user" | "assistant";
  text: string;
  /** 有修改意图时挂在消息上；`planState` 走「待确认 → 已应用 / 已忽略」 */
  plan?: AiPlan;
  planState?: "offer" | "applied" | "dismissed";
  error?: string;
}

export interface AiRuntime {
  getClasses: () => ClassEntity[];
  getPrefs: () => Prefs;
  reloadClasses: () => Promise<void>;
  /** 与设置页 ctx.setPref 同一条路：写库 + 刷新 App 内存状态。AI 落设置必须走它，
   *  直接调底层 api.setPref 只写库不刷状态，界面会像「没应用」一样纹丝不动 */
  setPref: (key: string, value: unknown) => Promise<void>;
  toast: (text: string, tone?: "info" | "error") => void;
}

let runtime: AiRuntime | null = null;
/** App 每次渲染都刷新一次闭包，保证 AI 拿到的永远是当前数据与当前 toast */
export function setAiRuntime(r: AiRuntime) {
  runtime = r;
}

let messages: AiChatMessage[] = [];
let busy = false;
let seq = 1;

let snapshot: { messages: AiChatMessage[]; busy: boolean } = { messages: [], busy: false };
const listeners = new Set<() => void>();

function refresh() {
  snapshot = { messages: [...messages], busy };
  listeners.forEach((l) => l());
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
}

export function useAiChat(): { messages: AiChatMessage[]; busy: boolean } {
  return useSyncExternalStore(subscribe, () => snapshot);
}

export function clearAiChat() {
  messages = [];
  refresh();
}

async function wireHistory(): Promise<{ role: string; content: string }[]> {
  // 只带纯文本：plan 卡片是本地的 UI 概念，不回传给模型
  return messages
    .filter((m) => !m.error && m.text)
    .map((m) => ({ role: m.role, content: m.text }));
}

export async function sendAiMessage(text: string): Promise<void> {
  const rt = runtime;
  const content = text.trim();
  if (!rt || busy || !content) return;

  messages = [...messages, { id: seq++, role: "user", text: content }];
  busy = true;
  refresh();

  try {
    const history = await wireHistory();
    const reply = await api.aiChat({
      baseUrl: AI_BASE_URL,
      apiKey: AI_API_KEY,
      model: AI_MODEL,
      messages: [
        { role: "system", content: buildSystemPrompt(rt.getClasses(), rt.getPrefs()) },
        ...history,
      ],
    });
    const { text: replyText, plan } = parseAssistantReply(reply, rt.getClasses(), rt.getPrefs());
    const hasActions = plan.actions.length > 0;
    messages = [
      ...messages,
      {
        id: seq++,
        role: "assistant",
        text: replyText || (hasActions ? "" : "（AI 没有返回内容）"),
        plan: hasActions ? plan : undefined,
        planState: hasActions ? "offer" : undefined,
      },
    ];
  } catch (err) {
    messages = [...messages, { id: seq++, role: "assistant", text: "", error: errorText(err) }];
  } finally {
    busy = false;
    refresh();
  }
}

/** 预览卡上的「应用修改」。逐条落库，任何一条失败都停下来报错（已落的保留） */
export async function applyAiPlan(messageId: number): Promise<void> {
  const rt = runtime;
  const msg = messages.find((m) => m.id === messageId);
  if (!rt || busy || !msg?.plan || msg.planState !== "offer") return;

  busy = true;
  refresh();
  let applied = 0;
  let touchedClasses = false;
  try {
    for (const action of msg.plan.actions) {
      if (action.kind === "class.save") {
        await api.saveClass(action.after);
        touchedClasses = true;
      } else if (action.kind === "class.delete") {
        await api.deleteClass(action.before.id);
        touchedClasses = true;
      } else {
        // 设置：走 ctx.setPref 同款（写库 + 刷 App 状态），不能只碰底层 api
        await rt.setPref(action.key, action.after);
      }
      applied++;
    }
    if (touchedClasses) await rt.reloadClasses();
    messages = messages.map((m) =>
      m.id === messageId ? { ...m, planState: "applied" as const } : m,
    );
    rt.toast(`已应用 ${applied} 项修改`);
  } catch (err) {
    // 停在 offer：用户看到错误后可以再点一次或忽略
    rt.toast(`第 ${applied + 1} 项应用失败：${errorText(err)}`, "error");
  } finally {
    busy = false;
    refresh();
  }
}

export function dismissAiPlan(messageId: number): void {
  messages = messages.map((m) =>
    m.id === messageId && m.planState === "offer" ? { ...m, planState: "dismissed" as const } : m,
  );
  refresh();
}
