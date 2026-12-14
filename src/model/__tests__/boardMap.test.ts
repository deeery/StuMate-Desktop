import { describe, expect, it } from "vitest";
import {
  addEdge,
  edgeId,
  emptyLayout,
  moveCard,
  normalizeStore,
  reconcileBoard,
  removeEdge,
} from "../boardMap";

describe("normalizeStore", () => {
  it("坏档给空表而不是抛错", () => {
    expect(normalizeStore(null)).toEqual({});
    expect(normalizeStore("乱写的")).toEqual({});
    expect(normalizeStore({ 数学: "不是对象" })).toEqual({});
  });

  it("悬空连线与自连线被丢弃，坏坐标被丢", () => {
    const store = normalizeStore({
      数学: {
        cards: {
          "a.md": { x: 10, y: 20 },
          "b.md": { x: "坏", y: 3 },
          "c.md": { x: NaN, y: 0 },
        },
        edges: [
          { id: "x", from: "a.md", to: "b.md" }, // b 已被丢 → 悬空
          { id: "y", from: "a.md", to: "a.md" }, // 自连
          { id: "z", from: "a.md", to: "c.md" }, // c 坐标坏但键在？坏坐标被丢 → 悬空
        ],
      },
    });
    expect(store["数学"].cards).toEqual({ "a.md": { x: 10, y: 20 } });
    expect(store["数学"].edges).toEqual([]);
  });
});

describe("reconcileBoard", () => {
  it("补缺失、删不存在，不动用户坐标", () => {
    const layout = {
      cards: { "旧.md": { x: 500, y: 300 } },
      edges: [{ id: edgeId("旧.md", "消失.md"), from: "旧.md", to: "消失.md" }],
      texts: {},
    };
    const result = reconcileBoard(layout, ["旧.md", "新.md"]);
    expect(result.changed).toBe(true);
    expect(result.added).toEqual(["新.md"]);
    expect(result.layout.cards["旧.md"]).toEqual({ x: 500, y: 300 });
    expect(Object.keys(result.layout.cards)).toContain("新.md");
    expect(result.layout.edges).toEqual([]); // 指向已删笔记的边被清掉
  });

  it("没有变化时不再产出新对象", () => {
    const layout = emptyLayout();
    layout.cards["a.md"] = { x: 0, y: 0 };
    const result = reconcileBoard(layout, ["a.md"]);
    expect(result.changed).toBe(false);
    expect(result.added).toEqual([]);
    expect(result.layout).toBe(layout);
  });

  it("重复 reconcile 幂等", () => {
    const first = reconcileBoard(undefined, ["a.md", "b.md", "c.md", "d.md", "e.md"]);
    const second = reconcileBoard(first.layout, ["a.md", "b.md", "c.md", "d.md", "e.md"]);
    expect(second.changed).toBe(false);
    expect(second.layout).toEqual(first.layout);
  });
});

describe("边与卡片", () => {
  it("addEdge 去重、拒绝自连", () => {
    let layout = emptyLayout();
    layout.cards["a.md"] = { x: 0, y: 0 };
    layout.cards["b.md"] = { x: 300, y: 0 };
    const once = addEdge(layout, "a.md", "b.md");
    expect(once.changed).toBe(true);
    const twice = addEdge(once.layout, "a.md", "b.md");
    expect(twice.changed).toBe(false);
    expect(twice.layout.edges.length).toBe(1);
    expect(addEdge(once.layout, "a.md", "a.md").changed).toBe(false);
  });

  it("removeEdge 删指定的边", () => {
    let layout = emptyLayout();
    layout.cards["a.md"] = { x: 0, y: 0 };
    layout.cards["b.md"] = { x: 300, y: 0 };
    layout = addEdge(layout, "a.md", "b.md").layout;
    const next = removeEdge(layout, edgeId("a.md", "b.md"));
    expect(next.edges).toEqual([]);
    expect(removeEdge(next, "不存在的")).toBe(next);
  });

  it("moveCard 夹住坐标并保留其余卡片", () => {
    const layout = {
      cards: { "a.md": { x: 0, y: 0 }, "b.md": { x: 300, y: 0 } },
      edges: [],
      texts: {},
    };
    const next = moveCard(layout, "a.md", -99999, 42.6);
    expect(next.cards["a.md"]).toEqual({ x: -4000, y: 43 });
    expect(next.cards["b.md"]).toEqual({ x: 300, y: 0 });
    expect(moveCard(next, "a.md", -4000, 43)).toBe(next); // 没动就原样返回
  });
});

import {
  addTextCard,
  moveTextCard,
  removeTextCard,
  setTextCard,
} from "../boardMap";

describe("白板本地文本卡", () => {
  it("normalizeStore 收合法的 texts、丢非法项", () => {
    const store = normalizeStore({
      数学: {
        cards: { "a.md": { x: 0, y: 0 } },
        edges: [],
        texts: {
          "t-1": { x: 5, y: 6, text: "随手记" },
          "bad": { x: 0, y: 0, text: "前缀不对，不收" },
          "t-2": { x: NaN, y: 0, text: "坐标坏" },
          "t-3": { x: 1, y: 2 }, // 没有 text
        },
      },
    });
    expect(store["数学"].texts).toEqual({ "t-1": { x: 5, y: 6, text: "随手记" } });
  });

  it("add / set / move / remove 全链路，texts 与 cards 互不干扰", () => {
    let layout = emptyLayout();
    layout.cards["a.md"] = { x: 0, y: 0 };
    const created = addTextCard(layout, { x: 100, y: 50 });
    expect(created.id.startsWith("t-")).toBe(true);
    layout = created.layout;
    expect(layout.texts[created.id]).toEqual({ x: 100, y: 50, text: "" });

    layout = setTextCard(layout, created.id, "第一句");
    expect(layout.texts[created.id].text).toBe("第一句");
    expect(setTextCard(layout, created.id, "第一句")).toBe(layout); // 没变原样返回

    layout = moveTextCard(layout, created.id, 200, 80);
    expect(layout.texts[created.id]).toEqual({ x: 200, y: 80, text: "第一句" });
    expect(layout.cards["a.md"]).toEqual({ x: 0, y: 0 });

    const afterRemove = removeTextCard(layout, created.id);
    expect(Object.keys(afterRemove.texts)).toEqual([]);
    expect(removeTextCard(afterRemove, "t-不存在")).toBe(afterRemove);
  });

  it("reconcile 不碰 texts", () => {
    let layout = emptyLayout();
    const created = addTextCard(layout, { x: 0, y: 0 });
    layout = created.layout;
    const result = reconcileBoard(layout, []); // 文件夹空了
    expect(result.changed).toBe(false); // 没有文件卡要摘（本来就没有）
    expect(result.layout).toBe(layout); // texts 原样保留
    expect(result.layout.texts[created.id]).toEqual(layout.texts[created.id]);
    const again = reconcileBoard(result.layout, []);
    expect(again.changed).toBe(false);
    expect(again.layout).toBe(result.layout);
  });
});
