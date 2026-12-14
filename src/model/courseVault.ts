/**
 * 课程 → 知识库顶层目录与操作手册（纯函数，不碰 IPC）。
 *
 * ## 「每个文件夹都是一块白板」之后，课程的落点
 *
 * 知识库最大的父单元是课程：每门课在库根（Stumate/ 顶层）有一个以课程名命名的
 * 文件夹，里面预置一篇「操作手册.md」。这里只负责**算出期望状态**（目录名、手册
 * 路径、手册全文），「对账」—— 缺了就补、已有绝不动 —— 放在 KnowledgePage 里，
 * 因为只有那里同时握着扫描结果和写盘 API；分层理由与 `model/vault.ts` 相同：
 * 可判定的规则进纯函数，vitest 能逐条钉住，IPC 只做落盘。
 *
 * 对账是**只增不删**的：课程改名后旧文件夹原地保留（只保证「每门课有其文件夹」，
 * 不承诺「每个文件夹都对应一门现课」）—— 删用户目录比留一个孤儿文件夹危险得多。
 */

import { sanitizeSegment } from "./vault";

/** 操作手册的固定文件名。全文见 [manualDocText] */
export const MANUAL_DOC_NAME = "操作手册.md";

export interface CourseBoardPlan {
  /** 课程 id（courses 表主键），对账日志与将来跳转用 */
  courseId: number;
  /** 顶层目录名，相对 Stumate/ 根；已按树的同一条规则清洗非法字符 */
  dir: string;
  /** 手册的完整相对路径 = `dir/MANUAL_DOC_NAME` */
  manualPath: string;
}

/**
 * 课程 → 期望的顶层文件夹与手册路径。
 *
 * 目录名用 `sanitizeSegment`（与树里新建文件夹完全同一套清洗）：Windows 非法字符
 * 换 `_`、去尾部点空格、限长。**不做去重** —— 两门同名课会得到同一个 dir，对账时
 * 第二门看到「文件夹已存在」就只补手册，两个条目指向同一目录是可接受的
 * （同名课程本来就少见，为此在目录名上拼 id 会把「数学」变成「数学 (3)」这类
 * 用户看不懂的名字，得不偿失）。空标题落到 `sanitizeSegment` 的兜底名上。
 */
export function courseBoardDirs(courses: { id: number; title: string }[]): CourseBoardPlan[] {
  return courses.map((c) => {
    const dir = sanitizeSegment(c.title, "课程");
    return { courseId: c.id, dir, manualPath: `${dir}/${MANUAL_DOC_NAME}` };
  });
}

/**
 * 操作手册全文，课程名代入。内容随版本定稿：手册是写给用户的说明书，
 * 措辞要和白板、树的真实交互保持一致，改交互时同步改这里。
 */
export function manualDocText(courseTitle: string): string {
  return `# 操作手册

这个文件夹是课程「${courseTitle}」的知识库空间，建议只放与这门课有关的内容。

## 白板
- 左侧目录树里**单击**任意文件夹即可进入它对应的白板；点文件夹前面的小箭头才是展开/收起。
- 白板上每篇笔记是一张卡片：拖动卡片排布，拖卡片左右圆点可以连线；双击空白处放一个纯文本便签，双击文件卡打开笔记编辑，双击文件夹卡进入下一层白板。
- 排布只保存在本机应用数据（boards.json），不会往文件夹里写多余文件；用 Obsidian 打开这个库不受任何影响。

## 组织建议
- 笔记直接放在本文件夹，或按主题建子文件夹（子文件夹同样可以开白板）。
- 这份「操作手册.md」可以随意修改或删除，删了不影响其他功能。

## 提示
- 在课表里双击课程可以进入「课程空间」，那里能一键回到本文件夹。
`;
}
