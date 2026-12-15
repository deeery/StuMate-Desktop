/**
 * 轻量 Markdown 解析（v1.8.1-c）：AI 回复正文的渲染管线前半段。
 *
 * 只覆盖聊天气泡里真实会出现的语法：标题(#~###)、段落、无序/有序列表、
 * 引用、水平线、围栏代码块、行内 **加粗** / *斜体* / ~~删除线~~ / `代码` /
 * [链接](url)。刻意不做表格与图片 —— 预览卡已经承担结构化信息，气泡里
 * 塞表格反而挤。
 *
 * 解析产出纯数据（MdBlock / MdInline），渲染交给 `Markdown.tsx` 画成
 * React 元素 —— **全程不碰 dangerouslySetInnerHTML**，AI 的输出里不可能
 * 注入 HTML。
 *
 * 链接只渲染成强调样式的文字（title 提示真实 url），不做 <a>：面板是
 * WebView2，裸 <a> 会把整个应用窗口导航走，而本项目没有装 opener/shell
 * 插件，不能安全地交出去。
 *
 * 全文件无 React、无副作用 —— vitest 直接测。
 */

/** 行内片段 */
export type MdInline =
  | { t: "text"; v: string }
  | { t: "code"; v: string }
  | { t: "bold"; v: MdInline[] }
  | { t: "italic"; v: MdInline[] }
  | { t: "strike"; v: MdInline[] }
  | { t: "link"; v: string; url: string };

/** 块级结构 */
export type MdBlock =
  | { t: "p"; inl: MdInline[] }
  | { t: "h"; level: 1 | 2 | 3; inl: MdInline[] }
  | { t: "code"; lang: string; v: string }
  | { t: "ul"; items: MdInline[][] }
  | { t: "ol"; items: MdInline[][] }
  | { t: "quote"; inl: MdInline[] }
  | { t: "hr" };

/**
 * 行内正则**每次 parseInline 调用现造一份**：parseInline 会递归（加粗里嵌
 * 行内代码等），共用模块级 /g 正则的话，嵌套调用会把 lastIndex 清零，
 * 外层 exec 又从头扫到同一个匹配 → 死循环无限 push → 内存爆掉把 worker
 * 直接崩掉（v1.8.1-c 开发期真实踩过，vitest 报「Worker exited unexpectedly」）。
 * 单星斜体额外要求内侧不留空白（`\*(?!\s)…(?<!\s)\*`），避免 "3 * 4 = 12，* x"
 * 这类乘号散文被误判成斜体。
 */
function makeInlineRe(): RegExp {
  return /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(\*(?!\s)[^*\n]+(?<!\s)\*)|(~~[^~\n]+~~)|(\[[^\]\n]+\]\([^)\s]+\))/g;
}

/** 行内解析：把一段纯文本拆成 text / code / bold / italic / strike / link 片段 */
export function parseInline(src: string): MdInline[] {
  const out: MdInline[] = [];
  let last = 0;
  const re = makeInlineRe();
  for (let m = re.exec(src); m; m = re.exec(src)) {
    if (m.index > last) out.push({ t: "text", v: src.slice(last, m.index) });
    const s = m[0];
    if (s.startsWith("`")) {
      out.push({ t: "code", v: s.slice(1, -1) });
    } else if (s.startsWith("**")) {
      out.push({ t: "bold", v: parseInline(s.slice(2, -2)) });
    } else if (s.startsWith("~~")) {
      out.push({ t: "strike", v: parseInline(s.slice(2, -2)) });
    } else if (s.startsWith("*")) {
      out.push({ t: "italic", v: parseInline(s.slice(1, -1)) });
    } else {
      // [text](url)：text 与 url 都不再递归（链接里嵌标记先不支持）
      const sep = s.indexOf("](");
      out.push({ t: "link", v: s.slice(1, sep), url: s.slice(sep + 2, -1) });
    }
    last = m.index + s.length;
  }
  if (last < src.length) out.push({ t: "text", v: src.slice(last) });
  return out;
}

const HR_RE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
const UL_RE = /^\s*[-*+]\s+(.*)$/;
const OL_RE = /^\s*\d{1,3}[.)]\s+(.*)$/;
const H_RE = /^\s*(#{1,3})\s+(.*)$/;

/** 块级解析：把整段回复拆成标题/段落/列表/引用/代码块/水平线 */
export function parseBlocks(src: string): MdBlock[] {
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  const blocks: MdBlock[] = [];
  let para: string[] = [];

  const flushPara = () => {
    if (para.length > 0) {
      blocks.push({ t: "p", inl: parseInline(para.join("\n")) });
      para = [];
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // 围栏代码块：``` 开，``` 闭；未闭合时吃到结尾（模型漏围栏别吐原文）
    const fence = /^\s*```(\S*)\s*$/.exec(line);
    if (fence) {
      flushPara();
      const body: string[] = [];
      let closed = false;
      for (i = i + 1; i < lines.length; i++) {
        if (/^\s*```\s*$/.test(lines[i])) {
          closed = true;
          break;
        }
        body.push(lines[i]);
      }
      blocks.push({ t: "code", lang: fence[1] || "", v: body.join("\n") });
      if (!closed) i = lines.length; // 吃完了
      continue;
    }

    if (!line.trim()) {
      flushPara();
      continue;
    }

    const h = H_RE.exec(line);
    if (h) {
      flushPara();
      blocks.push({ t: "h", level: h[1].length as 1 | 2 | 3, inl: parseInline(h[2]) });
      continue;
    }

    if (HR_RE.test(line)) {
      flushPara();
      blocks.push({ t: "hr" });
      continue;
    }

    const ul = UL_RE.exec(line);
    if (ul) {
      flushPara();
      const items: MdInline[][] = [parseInline(ul[1])];
      let j = i + 1;
      for (; j < lines.length; j++) {
        const m = UL_RE.exec(lines[j]);
        if (!m) break;
        items.push(parseInline(m[1]));
      }
      blocks.push({ t: "ul", items });
      i = j - 1;
      continue;
    }

    const ol = OL_RE.exec(line);
    if (ol) {
      flushPara();
      const items: MdInline[][] = [parseInline(ol[1])];
      let j = i + 1;
      for (; j < lines.length; j++) {
        const m = OL_RE.exec(lines[j]);
        if (!m) break;
        items.push(parseInline(m[1]));
      }
      blocks.push({ t: "ol", items });
      i = j - 1;
      continue;
    }

    const q = /^\s*>\s?(.*)$/.exec(line);
    if (q) {
      flushPara();
      blocks.push({ t: "quote", inl: parseInline(q[1]) });
      continue;
    }

    para.push(line);
  }
  flushPara();
  return blocks;
}
