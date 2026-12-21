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
import type { ClassEntity, NoteEntity, Prefs } from "../model/types";
import { buildSystemPrompt } from "./config";
import { resolveAiConfig } from "./cred";
import { normVaultPath, parseAssistantReply, type AiPlan } from "./plan";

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
  getNotes: () => NoteEntity[];
  reloadClasses: () => Promise<void>;
  reloadNotes: () => Promise<void>;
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

/** 只读出口（测试/调试用）：不走 React hook 也能看当前消息 */
export function peekAiMessages(): AiChatMessage[] {
  return snapshot.messages;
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

/** 快照里单篇便签正文的截断上限（超长尾部换成省略标记，防止提示词爆掉） */
const NOTE_SNIPPET_LIMIT = 1200;
/** 知识库快照的总量预算（正文总字数），超出的文件只进清单不给全文 */
const VAULT_BODY_BUDGET = 24_000;
/** 单个知识文件进快照的正文上限 */
const VAULT_FILE_LIMIT = 8_000;
/** 知识库快照最多读全文的文件数 */
const VAULT_FULL_FILES = 30;

/** 扫库根 + 读小文件全文，供系统提示词拼快照。失败返回 null（库里没东西/没配根/IO 错） */
async function vaultSnapshot(
  root: string,
): Promise<{ files: { path: string; content: string }[]; dirs: string[]; paths: string[]; chars: Map<string, number> } | null> {
  if (!root?.trim()) return null;
  try {
    const entries = await api.vaultScan(root);
    const dirs: string[] = [];
    const paths: string[] = [];
    const files = entries.filter((e) => !e.isDir && normVaultPath(e.path) === e.path);
    const chars = new Map<string, number>();
    for (const e of entries) {
      if (e.isDir) dirs.push(e.path);
      else {
        paths.push(e.path);
        chars.set(e.path, e.size);
      }
    }
    // 小文件按 mtime 新到旧优先给全文（用户最近在动的最可能被问到）
    const byFresh = [...files].sort((a, b) => b.mtime - a.mtime).slice(0, VAULT_FULL_FILES);
    const contents: { path: string; content: string }[] = [];
    let budget = VAULT_BODY_BUDGET;
    for (const f of byFresh) {
      if (budget <= 0) break;
      const cap = Math.min(VAULT_FILE_LIMIT, budget);
      try {
        const doc = await api.vaultRead(root, f.path);
        const content =
          doc.content.length > cap ? `${doc.content.slice(0, cap)}\n…（超长截断）` : doc.content;
        budget -= content.length;
        contents.push({ path: f.path, content });
        chars.set(f.path, doc.content.length);
      } catch {
        /* 读不动的跳过，清单里还在 */
      }
    }
    return { files: contents, dirs, paths, chars };
  } catch {
    return null;
  }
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
    const prefs = rt.getPrefs();
    const notes = rt.getNotes();
    // 便签快照：超长正文截尾（提示词预算有限；预览卡仍按整篇 diff 展示）
    const noteSnapshot = notes.map((n) =>
      n.content.length > NOTE_SNIPPET_LIMIT
        ? { ...n, content: `${n.content.slice(0, NOTE_SNIPPET_LIMIT)}…（超长截断）` }
        : n,
    );
    const vault = await vaultSnapshot(prefs.vaultRoot ?? "");
    const system = buildSystemPrompt(rt.getClasses(), prefs, noteSnapshot, vault);
    // 配置解析：设置页保存的加密凭证优先；没配过回落 config.ts 内置常量
    const cfg = await resolveAiConfig();
    const reply = await api.aiChat({
      baseUrl: cfg.baseUrl,
      ...(cfg.apiKey ? { apiKey: cfg.apiKey } : {}),
      model: cfg.model,
      messages: [
        { role: "system", content: system },
        ...history,
      ],
    });
    const { text: replyText, plan } = parseAssistantReply(
      reply,
      rt.getClasses(),
      prefs,
      notes,
      vault?.paths ?? null,
      vault?.chars,
    );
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
  let touchedNotes = false;
  let touchedVault = false;
  try {
    for (const action of msg.plan.actions) {
      if (action.kind === "class.save") {
        await api.saveClass(action.after);
        touchedClasses = true;
      } else if (action.kind === "class.delete") {
        await api.deleteClass(action.before.id);
        touchedClasses = true;
      } else if (action.kind === "note.save") {
        await api.saveNote(action.after);
        touchedNotes = true;
      } else if (action.kind === "note.delete") {
        await api.deleteNote(action.before.id);
        touchedNotes = true;
      } else if (action.kind === "knowledge.write") {
        // 用户在预览卡上确认过整篇替换，这里 expected=null 不做冲突检测
        const ack = await api.vaultWrite(rt.getPrefs().vaultRoot ?? "", action.path, action.content, null);
        if (ack.conflict) throw new Error(`「${action.path}」写入冲突`);
        touchedVault = true;
      } else if (action.kind === "knowledge.trash") {
        await api.vaultTrash(rt.getPrefs().vaultRoot ?? "", action.path);
        touchedVault = true;
      } else {
        // 设置：走 ctx.setPref 同款（写库 + 刷 App 状态），不能只碰底层 api
        await rt.setPref(action.key, action.after);
      }
      applied++;
    }
    if (touchedClasses) await rt.reloadClasses();
    if (touchedNotes) await rt.reloadNotes();
    // 知识库页面自己轮询 rev（路径+mtime），写完不用手动刷；等一下让轮询追上
    if (touchedVault) await new Promise((r) => setTimeout(r, 400));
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
