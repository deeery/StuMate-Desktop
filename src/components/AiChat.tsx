/**
 * AI 聊天体（v1.8.1-a）。
 *
 * 右侧贴合面板与「AI」一级页共用这一个组件 —— 会话状态在 `ai/chat.ts`
 * 的模块单例里，两个入口看到的是同一段对话。这里只管渲染与输入。
 */

import { useEffect, useRef, useState } from "react";
import { IconAI } from "./Icons";
import { Markdown } from "./Markdown";
import { applyAiPlan, dismissAiPlan, sendAiMessage, useAiChat, clearAiChat, type AiChatMessage } from "../ai/chat";
import { describeAction } from "../ai/plan";

export function AiChat() {
  const { messages, busy } = useAiChat();
  const [draft, setDraft] = useState("");
  const listRef = useRef<HTMLDivElement>(null);

  // 新消息 / 思考状态变化时贴底。只滚容器，不抢输入框焦点
  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, busy]);

  const submit = () => {
    const text = draft.trim();
    if (!text || busy) return;
    setDraft("");
    void sendAiMessage(text);
  };

  return (
    <div className="ai-chat">
      <div className="ai-msgs" ref={listRef}>
        {messages.length === 0 && !busy ? <AiWelcome onPick={setDraft} /> : null}
        {messages.map((m) => (
          <AiMessageGroup key={m.id} msg={m} />
        ))}
        {/* busy 只在「等模型回话」时画思考条；应用计划也置 busy（防连点），
            但那时最后一条是带计划卡的助手消息，不该显示「正在思考」。 */}
        {busy && messages[messages.length - 1]?.role === "user" ? (
          <div className="ai-typing">AI 正在思考…</div>
        ) : null}
      </div>
      <div className="ai-composer">
        {messages.length > 0 ? (
          <button className="btn ghost ai-clear" title="清空对话" onClick={() => clearAiChat()}>
            清空
          </button>
        ) : null}
        <textarea
          className="input ai-input"
          rows={2}
          value={draft}
          placeholder="想改哪门课或哪个设置？用一句话描述…"
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              submit();
            }
          }}
        />
        <button className="btn primary" disabled={busy || !draft.trim()} onClick={submit}>
          发送
        </button>
      </div>
    </div>
  );
}

const SUGGESTIONS = [
  "把周一的高数改到周五 14:00–15:40",
  "新增一门课：大学英语，周三 10:00–11:40，教室 B202",
  "切换到深色主题，主题色用青色",
  "提醒改成窗口内提醒，提前 10 分钟",
];

function AiWelcome({ onPick }: { onPick: (text: string) => void }) {
  return (
    <div className="ai-welcome">
      <IconAI size={22} />
      <strong>我是 StuMate 的 AI 助手</strong>
      <span>
        我可以帮你修改课程和设置。每次修改都会先列出改动效果，
        由你确认后才会生效 —— 放手下指令就好。
      </span>
      <div className="ai-chips">
        {SUGGESTIONS.map((s) => (
          <button key={s} className="ai-chip" onClick={() => onPick(s)}>
            {s}
          </button>
        ))}
      </div>
    </div>
  );
}

function AiMessageGroup({ msg }: { msg: AiChatMessage }) {
  if (msg.error) {
    return <div className="ai-msg assistant error">{msg.error}</div>;
  }
  if (msg.role === "user") {
    return <div className="ai-msg user">{msg.text}</div>;
  }
  return (
    <div className="ai-msg-group">
      {/* v1.8.1-c：助手正文走 Markdown 渲染（用户消息保持纯文本原样） */}
      {msg.text ? (
        <div className="ai-msg assistant">
          <Markdown text={msg.text} />
        </div>
      ) : null}
      {msg.plan ? <AiPlanCard msg={msg} /> : null}
    </div>
  );
}

function AiPlanCard({ msg }: { msg: AiChatMessage }) {
  const plan = msg.plan!;
  const state = msg.planState;
  return (
    <div className="ai-plan">
      <div className="ai-plan-title">
        拟修改 {plan.actions.length} 项 · 尚未生效
      </div>
      {plan.actions.map((a, i) => {
        const d = describeAction(a);
        return (
          <div key={i} className={`ai-plan-item${d.danger ? " danger" : ""}`}>
            <span className={`ai-plan-kind${d.danger ? " danger" : ""}`}>{d.title}</span>
            <div className="ai-plan-detail">
              {d.detail.map((line, j) => (
                <div key={j}>{line}</div>
              ))}
            </div>
          </div>
        );
      })}
      {plan.skipped.map((s, i) => (
        <div key={i} className="ai-plan-skip">
          {s}
        </div>
      ))}
      {state === "offer" ? (
        <div className="ai-plan-actions">
          <button className="btn primary" onClick={() => void applyAiPlan(msg.id)}>
            应用修改
          </button>
          <button className="btn ghost" onClick={() => dismissAiPlan(msg.id)}>
            忽略
          </button>
        </div>
      ) : (
        <div className={`ai-plan-state${state === "applied" ? " ok" : ""}`}>
          {state === "applied" ? "已应用" : "已忽略"}
        </div>
      )}
    </div>
  );
}
