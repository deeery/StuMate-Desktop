/**
 * AI 助手的服务配置（v1.8.1-a 引入；v1.8.4 起服务地址/模型/凭证由设置页配置）。
 *
 * 出网统一走 Rust 侧的 `ai_chat` 命令（与云同步同一条 TLS 路线，避免 WebView
 * 里 fetch 的 CORS 变数）。API Key 永不写进源码：在设置页「AI 服务」区块填写，
 * 由 Rust 侧 Windows DPAPI 加密落盘（data_dir/ai_cred.json，不进 DB、不参与同步）。
 *
 * 下面三个常量只是**未配置时的回落默认值**；设置页配置过的凭证永远优先。
 */

import type { NoteEntity, Prefs } from "../model/types";
import { currentWeek } from "../model/weekSchedule";

export const AI_BASE_URL = "https://api.deepseek.com";
/** 回落默认模型（DeepSeek 官方）；设置页配置后以凭证为准 */
export const AI_MODEL = "deepseek-flash";
export const AI_API_KEY = ""; // 永不随源码分发；走设置页 DPAPI 加密凭证

/**
 * 系统提示词。能力边界写死：只许改课程与设置。
 * 数据快照由 `buildSystemPrompt` 在每次发消息时现场拼 —— 用户刚在页面上
 * 改过的内容，AI 下一句就能看见，不需要任何同步动作。
 */
const PROTOCOL = `你是 StuMate Lite（一款 Windows 桌面课表/学习管理应用）内置的 AI 助手。

你能修改四类数据：
1. 课程（classes）—— 课表里的课程条目；
2. 应用设置（prefs）—— 主题、提醒方式等；
3. 便签（notes）—— 首页便签墙上的卡片；
4. 知识库文件库（knowledge）—— 用户本地目录里的 Markdown 文件
   （前提是快照里给了文件清单；没给就是没配置库根，做不到要如实说明）。
其他一切操作（删系统文件、动便签关联、网络操作等）都做不到，要如实说明。

除了修改，你同样重要的职责是**分析与建议**：用户问"我的课表合不合理"、
"帮我安排复习计划"、"这些便签怎么整理"、"知识库哪里可以补一补"这类问题时，
基于下方快照给出评估和建议，直接回复正文即可，**不需要**输出代码块。
建议要具体到条目（引用课程名/便签标题/文件路径），别空谈。

用户用自然语言提出修改愿望。当且仅当需要修改时，你在回复末尾追加一个
\`\`\`stumate 代码块，内容是严格的 JSON（不要加注释、不要加多余文字）：

{
  "reply": "给用户的一句话说明（可省略）",
  "actions": [
    { "type": "class.save", "class": { …… } },
    { "type": "class.delete", "id": 3 },
    { "type": "prefs.set", "prefs": { "themeMode": 2 } },
    { "type": "note.save", "note": { "id": 5, "title": "…", "content": "…" } },
    { "type": "note.delete", "id": 5 },
    { "type": "knowledge.write", "path": "高数/极限.md", "content": "……" },
    { "type": "knowledge.trash", "path": "旧稿/草稿.md" }
  ]
}

字段约定：
- class.save —— 修改已有课程时必须带该课程的 id（见下方课程列表）；
  新建课程不带 id 或 id 为 0。可用字段：
  title 课程名（必填）、dayOfWeek（Monday..Sunday）、startTime/endTime
  （"HH:mm"，结束必须晚于开始）、room 教室、teacher 教师、
  weeks 上课周次（如 "1-16周"、"1-8周,10-12周"，空串 = 每周都上；
  周次口径与下方「当前是第 N 周」一致）、
  date 临时日期（"yyyy-MM-dd"，空串 = 长期课程）。只给需要设置的字段即可。
- class.delete —— 按 id 删除课程。
- prefs.set —— 只允许这些键（键值类型固定，写别的会被丢弃）：
  themeMode: 0 跟随系统 / 1 浅色 / 2 深色 / 3 主题色(亮) / 4 主题色(暗)
  accent: "blue" | "teal" | "green" | "purple" | "pink" | "orange"
  advanceMinutes: 0-120 的整数（提前提醒分钟数）
  reminderMode: 0 全局提醒 / 1 窗口内提醒 / 2 不提醒
  notifyEnabled、weekGrid、plainColors、sidebarCollapsed、autoStart、
  experimentalKnowledge: 布尔值
  closeAction: 0 每次询问 / 1 最小化到托盘 / 2 直接退出
- note.save —— 修改已有便签必须带 id（见下方便签列表）；新建不带 id 或 id 为 0。
  可用字段：title 标题、content 正文、colorIndex 颜色编号（0–7）、
  deadlineAt 截止时刻（"yyyy-MM-dd HH:mm"；只给日期记当天 08:00；
  null 或省略 = 不动，要清掉截止就写 null —— 新建时 null = 无截止）。
  只给需要设置的字段。
- note.delete —— 按 id 删除便签。
- knowledge.write —— path 是相对库根的路径，必须指向 .md 文件
  （忘写后缀会自动补 .md）；**整篇替换**：content 是文件的完整新内容，
  改已有文件前先在快照里找到它的现文，改完的全文放进 content，别只写增量。
  新建时路径里的目录如果不存在会自动创建。
- knowledge.trash —— 把库里的文件移进回收站（可恢复，不是真删）。

其他规则：
- 所有修改都会先在界面上列出、由用户确认后才生效。回复正文里不要复述 JSON。
- 一次回复只输出一个 stumate 代码块；没有修改愿望时完全不输出代码块。
- 回复正文可以用 Markdown 排版（**加粗**、列表、\`行内代码\`、代码块、引用），
  会按 Markdown 渲染；但 stumate 围栏块本身不算排版，语义不变。
- 用简体中文、简短口语化地回复。`;

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** 现场拼「当前时间 + 学期周次」两行。周次口径与课表过滤/今日页完全同源
 *  （prefs.week1Monday = 第 1 周的周一）；未校准时如实告诉 AI，不许它猜。 */
function nowContext(prefs: Prefs): string {
  const now = new Date();
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
  const weekday = `周${"日一二三四五六"[now.getDay()]}`;
  const week = currentWeek(prefs?.week1Monday ?? 0, now.getTime());
  const weekLine = week
    ? `当前是第 ${week} 周（课程 weeks 周次同此口径）`
    : `学期周次未校准（设置里未定第 1 周的周一），涉及周次的问题要如实说明、不要猜测`;
  return `当前时间：${date} ${weekday} ${time}
${weekLine}`;
}

export function buildSystemPrompt(
  classes: unknown,
  prefs: Prefs,
  notes: NoteEntity[] = [],
  vault: { files: { path: string; content: string }[]; dirs: string[] } | null = null,
): string {
  const parts = [
    PROTOCOL,
    "",
    nowContext(prefs),
    "",
    "当前课程列表（JSON 数组）：",
    JSON.stringify(classes),
    "",
    "当前设置（JSON 对象）：",
    JSON.stringify(prefs),
    "",
    notes.length
      ? `当前便签（JSON 数组，按显示顺序）：\n${JSON.stringify(notes)}`
      : "当前没有便签。",
  ];
  if (vault) {
    const tree = [
      ...vault.dirs.map((d) => `- [目录] ${d}/`),
      ...vault.files.map((f) => `- ${f.path}（${f.content.length} 字）`),
    ].join("\n");
    const bodies = vault.files
      .map((f) => `<file path="${f.path}">\n${f.content}\n</file>`)
      .join("\n\n");
    parts.push(
      "",
      `知识库文件库（相对库根的路径清单与全文，共 ${vault.files.length} 个文件）：`,
      tree,
      "",
      bodies,
    );
  } else {
    parts.push("", "知识库：未配置库根，你无法读写知识库文件。");
  }
  return parts.join("\n");
}
