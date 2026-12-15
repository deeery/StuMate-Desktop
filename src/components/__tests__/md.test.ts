/** Markdown 解析器测试（v1.8.1-c）：AI 回复渲染管线的前半段 */
import { describe, expect, it } from "vitest";
import { parseBlocks, parseInline } from "../markdown-parser";

describe("parseInline", () => {
  it("加粗 / 斜体 / 删除线 / 行内代码 / 链接", () => {
    const out = parseInline("**重**与*斜*与~~删~~与`码`与[文](https://a.b)");
    expect(out).toEqual([
      { t: "bold", v: [{ t: "text", v: "重" }] },
      { t: "text", v: "与" },
      { t: "italic", v: [{ t: "text", v: "斜" }] },
      { t: "text", v: "与" },
      { t: "strike", v: [{ t: "text", v: "删" }] },
      { t: "text", v: "与" },
      { t: "code", v: "码" },
      { t: "text", v: "与" },
      { t: "link", v: "文", url: "https://a.b" },
    ]);
  });

  it("加粗里嵌行内代码（递归一层）", () => {
    const out = parseInline("**加 `code` 粗**");
    expect(out).toEqual([
      { t: "bold", v: [{ t: "text", v: "加 " }, { t: "code", v: "code" }, { t: "text", v: " 粗" }] },
    ]);
  });

  it("不成对的星号当普通文字，不误伤", () => {
    const out = parseInline("3 * 4 = 12，* 没配对");
    expect(out).toEqual([{ t: "text", v: "3 * 4 = 12，* 没配对" }]);
  });

  it("纯文本原样返回", () => {
    expect(parseInline("普通一句话")).toEqual([{ t: "text", v: "普通一句话" }]);
  });
});

describe("parseBlocks", () => {
  it("标题分级 + 段落合并续行", () => {
    const blocks = parseBlocks("# 一级\n## 二级\n### 三级\n这是第一行\n这是续行");
    expect(blocks).toEqual([
      { t: "h", level: 1, inl: [{ t: "text", v: "一级" }] },
      { t: "h", level: 2, inl: [{ t: "text", v: "二级" }] },
      { t: "h", level: 3, inl: [{ t: "text", v: "三级" }] },
      { t: "p", inl: [{ t: "text", v: "这是第一行\n这是续行" }] },
    ]);
  });

  it("围栏代码块（带语言）与前后段落", () => {
    const blocks = parseBlocks("前文\n```json\n{\"a\":1}\n```\n后文");
    expect(blocks).toEqual([
      { t: "p", inl: [{ t: "text", v: "前文" }] },
      { t: "code", lang: "json", v: '{"a":1}' },
      { t: "p", inl: [{ t: "text", v: "后文" }] },
    ]);
  });

  it("未闭合围栏吃到结尾，不吐原文标星", () => {
    const blocks = parseBlocks("```js\nlet x = 1;");
    expect(blocks).toEqual([{ t: "code", lang: "js", v: "let x = 1;" }]);
  });

  it("无序 / 有序列表各自成组，中间隔断重新开组", () => {
    const blocks = parseBlocks("- 甲\n- 乙\n\n1. 先\n2. 后\n- 又一个");
    expect(blocks).toEqual([
      { t: "ul", items: [[{ t: "text", v: "甲" }], [{ t: "text", v: "乙" }]] },
      { t: "ol", items: [[{ t: "text", v: "先" }], [{ t: "text", v: "后" }]] },
      { t: "ul", items: [[{ t: "text", v: "又一个" }]] },
    ]);
  });

  it("引用与水平线", () => {
    const blocks = parseBlocks("> 引一句\n---");
    expect(blocks).toEqual([
      { t: "quote", inl: [{ t: "text", v: "引一句" }] },
      { t: "hr" },
    ]);
  });

  it("段落里的行内标记照样解析", () => {
    const blocks = parseBlocks("改成 **每周三** 上课，教室 `B203`");
    expect(blocks[0]).toEqual({
      t: "p",
      inl: [
        { t: "text", v: "改成 " },
        { t: "bold", v: [{ t: "text", v: "每周三" }] },
        { t: "text", v: " 上课，教室 " },
        { t: "code", v: "B203" },
      ],
    });
  });

  it("CRLF 归一化", () => {
    expect(parseBlocks("一\r\n二")).toEqual([
      { t: "p", inl: [{ t: "text", v: "一\n二" }] },
    ]);
  });
});
