/**
 * AI 贴合面板的开关（v1.8.1-a）。
 *
 * 为什么是一个模块级 store 而不是 App 的 state：开关按钮在 `WindowControls`
 * 里，而它被每一页的 `PageTopBar` 各自渲染一份 —— 把 state 通过六七个页面
 * 一路 prop-drill 到按钮上不值得。模块级单例 + `useSyncExternalStore`
 * 三行搞定，谁都能读、谁都能扳。
 *
 * 聊天记录**不在**这里存（在 `chat.ts`）：关掉面板只收起宽度，记录保留，
 * 下次打开接着聊。
 */

import { useSyncExternalStore } from "react";

let open = false;
const listeners = new Set<() => void>();

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
};
const snapshot = () => open;

function set(next: boolean) {
  if (open === next) return;
  open = next;
  listeners.forEach((l) => l());
}

export function useAiPanelOpen(): boolean {
  return useSyncExternalStore(subscribe, snapshot);
}

export const openAiPanel = () => set(true);
export const closeAiPanel = () => set(false);
export const toggleAiPanel = () => set(!open);
