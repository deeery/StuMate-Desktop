/**
 * 「AI」一级页（v1.8.1-a）。
 *
 * 功能与右侧贴合面板完全一致：同一个 `AiChat`、同一份会话（模块单例）。
 * 在页面语境里给聊天体加一张外卡、限一列最大宽度，读长回复时视线不用
 * 横跨整扇窗口。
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
