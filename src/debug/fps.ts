/**
 * 临时帧率调试器（验收用，验收结束后整个目录可删）。
 *
 * 用法：
 *   · 主窗口按 **F8** 开/关悬浮帧率徽标；
 *   · 状态记在 localStorage（`stumate-fps-debug`），开过一次之后重启应用仍自动显示，
 *     再按 F8 即关闭并清除。
 *
 * 设计要点：
 *   · **不进 React**——rAF 循环里每 250ms 直接改一个 DOM 节点的文本，避免每帧触发
 *     重渲染，测出来的帧率不能被测量工具自己拖累；
 *   · 除了 FPS 还给 avg / p95 帧时长和 jank（>50ms 帧）计数：串流设备上「感觉卡」
 *     常见两种，一是平均帧率不高（带宽/编码），二是平均正常但偶发尖刺（网络抖动），
 *     只有 p95 和 jank 能把这两种区分开；
 *   · 帧间隔取自 `requestAnimationFrame`，反映的是浏览器合成节奏，包含渲染管线
 *     全部开销，适合做「用户感知流畅度」的判据。
 */

import { api } from "../api";

const LS_KEY = "stumate-fps-debug";
const WINDOW_MS = 1000; // FPS 统计窗口
const SAMPLE_MS = 250; // 徽标刷新间隔
const RING = 600; // 帧间隔环形缓冲（约 10s @60fps）
const JANK_MS = 50; // 超过该帧时长记一次 jank

/** 一次主线程长帧的归因摘要。 */
interface JankCause {
  t: number; // performance.now() 时间戳
  dur: number; // 整个长动画帧时长
  blocking: number; // 其中主线程阻塞时长
  top: string; // 占用最大的脚本（或 style/layout）
}

/** LoAF 条目（TS DOM 库尚未收录，按实际字段手写最小形状）。 */
interface LoafEntry {
  duration: number;
  blockingDuration: number;
  scripts: {
    duration: number;
    sourceURL: string;
    sourceFunctionName: string;
  }[];
}

export function initFpsDebug(): void {
  if (typeof window === "undefined") return;

  let el: HTMLDivElement | null = null;
  let running = localStorage.getItem(LS_KEY) === "1";
  let raf = 0;

  const deltas: number[] = new Array(RING).fill(0);
  let head = 0; // 下一个写入位
  let count = 0;
  let last = 0;
  let lastTick = 0;
  let causes: JankCause[] = []; // 最近的长帧归因，新的在尾

  // ---- Long Animation Frames：把卡的帧拆开看主线程在干什么 ----
  try {
    const observer = new PerformanceObserver((list) => {
      for (const raw of list.getEntries()) {
        const e = raw as unknown as LoafEntry;
        if (e.duration < JANK_MS) continue;
        let top = "非脚本（样式/布局/合成）";
        let topDur = 0;
        for (const s of e.scripts ?? []) {
          if (s.duration > topDur) {
            topDur = s.duration;
            const file = (s.sourceURL || "").split("/").pop() || "?";
            const fn = s.sourceFunctionName || "";
            top = `${file}${fn ? ":" + fn : ""} ${Math.round(topDur)}ms`;
          }
        }
        causes = [
          ...causes.slice(-4),
          {
            t: performance.now(),
            dur: e.duration,
            blocking: e.blockingDuration,
            top,
          },
        ];
        api
          .debugLog(
            `jank ${Math.round(e.duration)}ms 阻塞${Math.round(e.blockingDuration)}ms ${top}`,
          )
          .catch(() => {});
      }
    });
    observer.observe({ type: "long-animation-frame", buffered: true });
  } catch {
    // LoAF 不可用时归因行显示“不可用”，帧率统计照常
  }

  function ensureEl(): HTMLDivElement {
    if (el) return el;
    el = document.createElement("div");
    el.id = "fps-debug";
    el.style.cssText = [
      "position:fixed",
      "top:8px",
      "right:8px",
      "z-index:2147483647",
      "pointer-events:none",
      "font:600 12px/1.6 Consolas,'Cascadia Mono',monospace",
      "color:#0f0",
      "background:rgba(0,0,0,.72)",
      "border:1px solid rgba(0,255,0,.35)",
      "border-radius:6px",
      "padding:4px 10px",
      "white-space:pre",
      "text-shadow:0 0 2px rgba(0,0,0,.8)",
    ].join(";");
    document.body.appendChild(el);
    return el;
  }

  function removeEl(): void {
    el?.remove();
    el = null;
  }

  function frame(now: number): void {
    if (last > 0) {
      deltas[head] = now - last;
      head = (head + 1) % RING;
      if (count < RING) count++;
    }
    last = now;

    if (now - lastTick >= SAMPLE_MS) {
      lastTick = now;
      render(now);
    }
    raf = requestAnimationFrame(frame);
  }

  /** 取最近 WINDOW_MS 内的帧间隔做统计。 */
  function recent(): number[] {
    const out: number[] = [];
    for (let i = 0; i < count; i++) {
      const idx = (head - 1 - i + RING * 2) % RING;
      const d = deltas[idx];
      if (d <= 0) break; // 环形缓冲按写入顺序向前回溯，遇到 0 即到头
      out.push(d);
      if (out.reduce((s, x) => s + x, 0) >= WINDOW_MS) break;
    }
    return out;
  }

  function render(_now: number): void {
    const rs = recent();
    if (!rs.length || !el) return;
    const sum = rs.reduce((s, x) => s + x, 0);
    const avg = sum / rs.length;
    const fps = 1000 / avg;
    const sorted = [...rs].sort((a, b) => a - b);
    const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
    const jank = rs.filter((d) => d > JANK_MS).length;
    const dpr = window.devicePixelRatio;
    let line3 = "—";
    const newest = causes[causes.length - 1];
    if (newest) {
      const age = Math.round(performance.now() - newest.t);
      line3 =
        age < 2000
          ? `因 ${Math.round(newest.dur)}ms 阻塞${Math.round(newest.blocking)}ms ${newest.top}`
          : "因（上一次卡顿已过去 2s+）";
    }
    el.textContent =
      `FPS ${fps.toFixed(1)}  avg ${avg.toFixed(1)}ms\n` +
      `p95 ${p95.toFixed(1)}ms  jank ${jank}  dpr ${dpr.toFixed(2)}\n` +
      line3;
    // jank 或明显掉帧时徽标变红提醒，不用盯数字
    el.style.color = jank > 0 || fps < 50 ? "#f66" : "#0f0";
  }

  function start(): void {
    if (raf) return;
    last = 0;
    lastTick = 0;
    ensureEl();
    raf = requestAnimationFrame(frame);
  }

  function stop(): void {
    cancelAnimationFrame(raf);
    raf = 0;
    removeEl();
  }

  window.addEventListener("keydown", (e) => {
    if (e.key !== "F8") return;
    running = !running;
    if (running) {
      localStorage.setItem(LS_KEY, "1");
      start();
    } else {
      localStorage.removeItem(LS_KEY);
      stop();
    }
  });

  if (running) start();
}
