/**
 * Markdown 渲染组件（v1.8.1-c）：把 `md.ts` 解析出的纯数据画成 React 元素。
 *
 * 安全边界：不用 dangerouslySetInnerHTML，所有内容都走 React 元素树 ——
 * AI 输出里的 `<script>` 只会是一段文字。链接不渲染成 <a>（面板是 WebView2，
 * 裸跳转会劫走整个应用窗口），渲染成强调样式的文字、title 提示真实地址。
 */

import { Fragment, type ReactNode } from "react";
import { parseBlocks, type MdBlock, type MdInline } from "./markdown-parser";

function renderInline(nodes: MdInline[]): ReactNode {
  return nodes.map((n, i) => {
    switch (n.t) {
      case "text":
        return <Fragment key={i}>{n.v}</Fragment>;
      case "code":
        return (
          <code key={i} className="inline">
            {n.v}
          </code>
        );
      case "bold":
        return <strong key={i}>{renderInline(n.v)}</strong>;
      case "italic":
        return <em key={i}>{renderInline(n.v)}</em>;
      case "strike":
        return <del key={i}>{renderInline(n.v)}</del>;
      case "link":
        return (
          <span key={i} className="link" title={n.url}>
            {n.v}
          </span>
        );
    }
  });
}

function renderBlock(b: MdBlock, i: number): ReactNode {
  switch (b.t) {
    case "p":
      return <p key={i}>{renderInline(b.inl)}</p>;
    case "h":
      return <div key={i} className={`h${b.level}`}>{renderInline(b.inl)}</div>;
    case "hr":
      return <hr key={i} />;
    case "quote":
      return <blockquote key={i}>{renderInline(b.inl)}</blockquote>;
    case "code":
      return (
        <pre key={i}>
          <code>{b.v}</code>
        </pre>
      );
    case "ul":
      return (
        <ul key={i}>
          {b.items.map((item, j) => (
            <li key={j}>{renderInline(item)}</li>
          ))}
        </ul>
      );
    case "ol":
      return (
        <ol key={i}>
          {b.items.map((item, j) => (
            <li key={j}>{renderInline(item)}</li>
          ))}
        </ol>
      );
  }
}

export function Markdown({ text }: { text: string }) {
  return <div className="ai-md">{parseBlocks(text).map(renderBlock)}</div>;
}
