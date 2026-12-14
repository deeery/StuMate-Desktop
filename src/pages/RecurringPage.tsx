/**
 * 提醒页（v1.7.16）：侧栏的第六个一级入口。
 *
 * 规则本体仍是 `components/RecurringSection.tsx` 那一份实现 —— 相位计算、
 * 「立即试一次」的假 id、编辑对话框都只在那里。本页只负责页头与页面容器，
 * 让「提醒」与今天 / 课表 / 便签 / 知识库 / 设置同级，不再埋在设置页里。
 *
 * v1.7.31：mount 时做一次 `pruneExpired` 兜底。轮询（`useReminder`）每 30 秒
 * 也会剪一遍，但「结束后自动删除」的规则如果过期得恰好在应用没开的时段，
 * 启动后的第一拍落在哪个页面上不定 —— 用户点开这一页时所见即所得地清一次，
 * 成本只是一次有条件的 `saveRecurring`。
 */

import { useEffect, useRef } from "react";
import { PageTopBar, type AppContextValue } from "../App";
import { RecurringSection } from "../components/RecurringSection";
import { RecurringTimeline } from "../components/RecurringFireMarker";
import { pruneExpired } from "../model/recurring";

export function RecurringPage({ ctx }: { ctx: AppContextValue }) {
  const enabled = ctx.recurring.filter((r) => r.enabled).length;
  const total = ctx.recurring.length;

  // 兜底清理只在挂载时跑一次：ref 挡住 ctx 每次渲染都是新对象导致的重跑，
  // 不然删除 → setRecurring → 重挂前后 effect 再触发会绕成一个环
  const prunedOnce = useRef(false);
  useEffect(() => {
    if (prunedOnce.current) return;
    prunedOnce.current = true;
    const { kept, removedIds } = pruneExpired(ctx.recurring, Date.now());
    if (removedIds.length > 0) void ctx.saveRecurring(kept);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <>
      <PageTopBar
        title="提醒"
        subtitle={total === 0 ? "还没有规则" : `${enabled} 条启用 · 共 ${total} 条`}
      />
      <div className="page-content">
        {/* v1.7.19：左规则列表 + 右「今日时间线」。右列只读，复用
            todayRecurringFires()，不写 recurring.json、不复制一份规律判定。 */}
        <div className="rec-page-cols">
          <div className="rec-page-main">
            <RecurringSection ctx={ctx} />
          </div>
          <RecurringTimeline items={ctx.recurring} />
        </div>
      </div>
    </>
  );
}
