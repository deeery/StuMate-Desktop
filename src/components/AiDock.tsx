/**
 * 右侧 AI 贴合面板（v1.8.1-a）。
 *
 * 布局上它是 `.app-body` 的第三个孩子（侧栏 · 页面 · 本面板），通高、
 * 贴着右边缘 —— 「共享高度」就是靠 flex 拉伸天然成立的。展开时把页面
 * 压窄，收起时宽度回 0，尺寸过渡沿用 `.week-detail` 那套三硬点：
 * 外层只管 0 ↔ 420 的宽度并裁切，内容包固定宽的 inner 不重排。
 *
 * 退场走 `usePresence`（120ms CSS + 40ms 兜底 = 160ms），与面板那一套同源。
 */

import { IconClose, IconAI } from "./Icons";
import { AiChat } from "./AiChat";
import { usePresence } from "./Presence";
import { closeAiPanel, useAiPanelOpen } from "../ai/panel";

export function AiDock() {
  const open = useAiPanelOpen();
  const presence = usePresence(open, 160);
  if (!presence.mounted) return null;
  return (
    <aside className={`ai-dock${presence.leaving ? " leaving" : ""}`}>
      <div className="ai-dock-inner">
        <header className="ai-dock-head">
          <IconAI size={15} />
          <span className="ai-dock-title">AI 助手</span>
          <button
            className="icon-btn"
            title="收起 AI 面板"
            onClick={closeAiPanel}
          >
            <IconClose size={13} />
          </button>
        </header>
        <AiChat />
      </div>
    </aside>
  );
}
