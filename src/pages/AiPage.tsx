/**
 * 「AI」一级页（v1.8.1-a；v1.8.1-d 起聊天体占满整个子窗口、不留空边）。
 *
 * 功能与右侧贴合面板完全一致：同一个 `AiChat`、同一份会话（模块单例）。
 */

import { PageTopBar } from "../App";
import { AiChat } from "../components/AiChat";

export function AiPage() {
  return (
    <>
      <PageTopBar title="AI 助手" subtitle="修改课程与设置 · 每次改动都会先请你确认" />
      <div className="ai-page">
        <AiChat />
      </div>
    </>
  );
}
