import { describe, expect, it } from "vitest";
import { MANUAL_DOC_NAME, courseBoardDirs, manualDocText } from "../courseVault";

describe("courseBoardDirs：课程 → 顶层目录与手册路径", () => {
  it("普通课程名直接当目录名，手册路径拼在其下", () => {
    const plan = courseBoardDirs([{ id: 3, title: "大学物理" }]);
    expect(plan).toEqual([
      { courseId: 3, dir: "大学物理", manualPath: "大学物理/操作手册.md" },
    ]);
  });

  it("目录名做与树一致的非法字符清洗（Windows 非法字符 → _）", () => {
    const plan = courseBoardDirs([{ id: 1, title: 'a/b:c*d?"e<f>g|h' }]);
    // 引号也在非法字符表里，一样换成 _
    expect(plan[0].dir).toBe("a_b_c_d__e_f_g_h");
    expect(plan[0].manualPath).toBe(`${plan[0].dir}/${MANUAL_DOC_NAME}`);
  });

  it("尾部点与空格被截掉（Windows 上建不出来）", () => {
    const plan = courseBoardDirs([{ id: 2, title: "线性代数. " }]);
    expect(plan[0].dir).toBe("线性代数");
  });

  it("空标题落到兜底名，不会产出空目录", () => {
    const plan = courseBoardDirs([{ id: 4, title: "" }]);
    expect(plan[0].dir).toBe("课程");
    expect(plan[0].manualPath).toBe("课程/操作手册.md");
  });

  it("两门同名课 → 两个条目、同一个 dir（锁行为：不去重、不拼 id）", () => {
    // 同名课程本来就少见；对账时第二门看到「文件夹已存在」只补手册。
    // 拼上 id 虽然能分开目录，但「数学 (3)」这种名字用户看不懂，不值得。
    const plan = courseBoardDirs([
      { id: 10, title: "数学" },
      { id: 11, title: "数学" },
    ]);
    expect(plan).toHaveLength(2);
    expect(plan[0].courseId).toBe(10);
    expect(plan[1].courseId).toBe(11);
    expect(plan[0].dir).toBe("数学");
    expect(plan[1].dir).toBe("数学");
  });
});

describe("MANUAL_DOC_NAME", () => {
  it("固定文件名是「操作手册.md」", () => {
    expect(MANUAL_DOC_NAME).toBe("操作手册.md");
  });
});

describe("manualDocText：手册全文", () => {
  it("课程名代入正文", () => {
    const text = manualDocText("高等数学");
    expect(text).toContain("课程「高等数学」的知识库空间");
  });

  it("不残留模板占位符", () => {
    expect(manualDocText("英语")).not.toContain("{课程名}");
  });

  it("关键小节齐全（改版式时别把说明删丢了）", () => {
    const text = manualDocText("测试课");
    expect(text).toContain("# 操作手册");
    expect(text).toContain("## 白板");
    expect(text).toContain("## 组织建议");
    expect(text).toContain("## 提示");
    // 交互口径必须与树的真实行为一致：单击进白板、箭头展开收起
    expect(text).toContain("单击");
    expect(text).toContain("小箭头");
  });
});
