/**
 * 课程空间（v1.7.31）：一门课的「一切」收在一页 —— 信息、提醒、便签、知识库。
 *
 * 定位与课表右侧详情栏不同：详情栏回答「这节课几点在哪上」，课程空间回答
 * 「围绕这门课我都攒了什么」。所以它敢占一个整页；新建提醒/便签就在本页
 * 对话框里完成（v1.7.31 二轮起不再跳转），唯一的外跳入口是知识库。
 *
 * 它不是侧栏一级页，唯一入口是课表课程块的双击（WeekPage → ctx.openCourse），
 * 因此不参与启动页白名单和 URL 恢复 —— 深链进不来，也就不存在「直接打开时
 * 没有课程 id」的正常路径（App 里另有一道兜底，回到课表）。
 */

import { useMemo, useState } from "react";
import { PageTopBar, type AppContextValue } from "../App";
import {
  IconBoard,
  IconChevronLeft,
  IconNote,
  IconPlus,
} from "../components/Icons";
import { Dialog, Field } from "../components/ui";
import { RuleDialog, itemOf, newDraft, type Draft } from "../components/RecurringSection";
import { api, errorText } from "../api";
import type { NoteEntity } from "../model/types";
import { EMPTY_NOTE } from "../model/types";
import { DAY_NAMES } from "../model/today";
import { describeRule } from "../model/recurring";
import { notesOfClass, upsertLink } from "../model/noteLinks";
import { deadlineCountdown, hasDeadline } from "../model/notes";

const DAY_CN = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];

export function CourseSpacePage({
  ctx,
  courseId,
  onBack,
  onOpenNote,
}: {
  ctx: AppContextValue;
  /** 当前展开的课程 id；App 保证非空（为 null 时根本不会挂载本页） */
  courseId: number;
  /** 顶栏返回按钮：回课表页 */
  onBack: () => void;
  /** 点关联便签 → 切到便签页并选中它（复用 App 的 openNote，与详情栏同一条路） */
  onOpenNote?: (id: number) => void;
}) {
  /** 就地新建提醒：非空时拉起与提醒页同一个 RuleDialog（courseId 预填本课） */
  const [ruleDraft, setRuleDraft] = useState<Draft | null>(null);
  /** 就地新建便签：非空时拉起迷你表单（标题 + 正文） */
  const [noteForm, setNoteForm] = useState<{ title: string; content: string } | null>(null);
  const [busy, setBusy] = useState(false);

  // 派生数据全部依赖 courseId：换一门课要整体重算，不能沿用上一门的结果。
  const cls = useMemo(
    () => ctx.classes.find((c) => c.id === courseId) ?? null,
    [ctx.classes, courseId],
  );

  /**
   * 同名课程自动合并（v1.7.31 三轮）：课表里同一门课常占多个时段（单双周、
   * 一周两节），它们的实体 id 不同但标题相同 —— 课程空间按**标题**归组，
   * 所有时段共享同一个空间：信息卡列全时段，提醒/便签只要挂在组里任何一个
   * id 上都收进来。新建时的关联仍落到被双击的那个时段 id 上（数据不动，
   * 只是展示口径合并），组内任何一条都能在这页看到。
   */
  const slots = useMemo(
    () => (cls ? ctx.classes.filter((c) => c.title === cls.title) : []),
    [ctx.classes, cls],
  );
  const slotIds = useMemo(() => slots.map((s) => s.id), [slots]);
  const courseReminders = useMemo(
    () =>
      ctx.recurring.filter(
        (r) => r.courseId != null && r.courseId > 0 && slotIds.includes(r.courseId),
      ),
    [ctx.recurring, slotIds],
  );
  const courseNotes = useMemo(() => {
    const seen = new Set<number>();
    const out: NoteEntity[] = [];
    for (const id of slotIds) {
      for (const n of notesOfClass(ctx.notes, ctx.noteLinks, id)) {
        if (!seen.has(n.id)) {
          seen.add(n.id);
          out.push(n);
        }
      }
    }
    return out;
  }, [ctx.notes, ctx.noteLinks, slotIds]);

  /** 就地保存提醒：itemOf 会把草稿折成合法规则（courseId 已在草稿里） */
  const saveRuleDraft = async () => {
    if (!ruleDraft) return;
    try {
      const item = itemOf(ruleDraft, Date.now());
      await ctx.saveRecurring([...ctx.recurring, item]);
      setRuleDraft(null);
      ctx.toast("已创建提醒");
    } catch (err) {
      ctx.toast(errorText(err), "error");
    }
  };

  /**
   * 就地保存便签：id 传 0，后端补 id/position/createdAt/uid —— 与便签页
   * 「新建便签」是同一条落盘路径；存完立刻把关联挂到本课并刷新列表。
   */
  const saveNoteForm = async () => {
    if (!noteForm || !cls) return;
    const title = noteForm.title.trim();
    if (!title) {
      ctx.toast("先给便签起个标题", "error");
      return;
    }
    setBusy(true);
    try {
      const saved = await api.saveNote({ ...EMPTY_NOTE, title, content: noteForm.content });
      const noteId = saved?.id ?? 0;
      if (noteId > 0) {
        await ctx.saveNoteLinks(
          upsertLink(ctx.noteLinks, { noteId, classId: courseId, ruleId: "" }),
        );
      }
      await ctx.reloadNotes();
      setNoteForm(null);
      ctx.toast("已创建便签并关联本课");
    } catch (err) {
      ctx.toast(errorText(err), "error");
    } finally {
      setBusy(false);
    }
  };

  if (!cls) {
    // 课程被删了（比如在另一个窗口删掉）还停在本页：给一句说明而不是报错。
    return (
      <>
        <PageTopBar title="课程空间" leading={<BackButton onBack={onBack} />} />
        <div className="page-content">
          <div className="empty" style={{ paddingTop: 56 }}>
            这门课已经不存在了。
          </div>
        </div>
      </>
    );
  }

  const dayLabel = DAY_CN[DAY_NAMES.indexOf(cls.dayOfWeek)] ?? cls.dayOfWeek;
  const knowledgeOn = ctx.prefs.experimentalKnowledge === true;

  return (
    <>
      <PageTopBar
        title={cls.title}
        subtitle="课程空间"
        leading={<BackButton onBack={onBack} />}
      />
      <div
        className="page-content"
        style={{ display: "flex", flexDirection: "column", gap: 12, overflow: "auto" }}
      >
        {/*
         * 快捷创建一行三个，先于信息卡：进来最常做的不是「再看一遍时间」，
         * 而是给这门课补一条提醒 / 便签。v1.7.31 二轮起两件新建都在本页就地
         * 完成（对话框拉在这里），不再把人扔去别的页面再让他选一遍关联。
         * 窄窗口 flexWrap 自动折行。
         */}
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
          <button
            className="btn primary"
            onClick={() => setRuleDraft({ ...newDraft(Date.now()), courseId })}
          >
            <IconPlus size={14} /> 新建提醒
          </button>
          <button className="btn primary" onClick={() => setNoteForm({ title: "", content: "" })}>
            <IconNote size={14} /> 新建便签
          </button>
          <button
            className="btn"
            title={knowledgeOn ? undefined : "知识库未启用：在设置 → 实验性功能里打开"}
            onClick={() => {
              // 知识库关着时跳过去只会看到「未启用」落地页，把人晾在那里；
              // 不如就地说明白，还省一次导航。
              if (!knowledgeOn) {
                ctx.toast("知识库未启用：先在设置 → 实验性功能里打开", "error");
                return;
              }
              // 目录名就是课程名 —— App 侧记下它并切页，KnowledgePage
              // 挂载时自动展开/进入同名顶层文件夹。
              ctx.openCourseBoard(cls.title);
            }}
          >
            <IconBoard size={14} /> 进入本课知识库
          </button>
        </div>

        {/*
         * 左信息卡 + 右双卡。两边都用「最小宽度 + 弹性基准」而不是固定列宽：
         * 窗口收窄时右列整组折到信息卡下面（wrap），而不是把卡片内部压碎。
         */}
        <div style={{ display: "flex", flexWrap: "wrap", gap: 12, alignItems: "flex-start" }}>
          <div className="card" style={{ padding: 16, flex: "1 1 260px", minWidth: 260 }}>
            <div className="detail-section-label">
              课程信息{slots.length > 1 ? ` · ${slots.length} 个时段` : ""}
            </div>
            <div style={{ fontSize: 18, fontWeight: 600, marginTop: 8, color: "var(--on-surface)" }}>
              {cls.title}
            </div>
            {/*
             * 单时段 = 原来的标签值对；多时段 = 每个时段一行紧凑摘要。
             * 两套排版而不是把单时段也塞进列表：只有一节时「星期/时间」
             * 两行大字比一行连写更好读。
             */}
            {slots.length === 1 ? (
              <dl style={{ margin: "12px 0 0" }}>
                <InfoRow label="星期" value={dayLabel} />
                <InfoRow label="时间" value={`${cls.startTime} – ${cls.endTime}`} />
                <InfoRow label="教室" value={cls.room || "—"} />
                <InfoRow label="教师" value={cls.teacher || "—"} />
                <InfoRow label="周次" value={cls.weeks || "不限"} />
                {cls.date ? <InfoRow label="日期" value={cls.date} /> : null}
              </dl>
            ) : (
              <div style={{ marginTop: 10 }}>
                {slots.map((s, i) => (
                  <div
                    key={s.id}
                    style={{
                      padding: "7px 0",
                      borderBottom:
                        i < slots.length - 1 ? "1px solid var(--outline)" : undefined,
                      fontSize: 12.5,
                      lineHeight: 1.5,
                      color: "var(--on-surface-variant)",
                    }}
                  >
                    {DAY_CN[DAY_NAMES.indexOf(s.dayOfWeek)] ?? s.dayOfWeek} ·{" "}
                    {s.startTime}–{s.endTime}
                    {s.room ? ` · ${s.room}` : ""}
                    {s.teacher ? ` · ${s.teacher}` : ""}
                    {s.weeks ? ` · ${s.weeks}` : ""}
                    {s.id === courseId ? "（本节）" : ""}
                  </div>
                ))}
              </div>
            )}
            <div
              style={{
                fontSize: 12,
                marginTop: 12,
                color: "var(--on-surface-faint)",
                lineHeight: 1.6,
              }}
            >
              在课表里双击课程块就能回到这一页。
            </div>
          </div>

          <div
            style={{
              flex: "2 1 420px",
              minWidth: 320,
              display: "flex",
              flexDirection: "column",
              gap: 12,
            }}
          >
            {/*
             * 提醒区：列表只读到「现状」，新建在上方按钮就地完成（同一个
             * RuleDialog）；启停/编辑/删除仍去「提醒」页 —— 那边有完整的
             * 规律编辑与二次确认，这里复刻一份等于两处维护同一套表单。
             */}
            <div className="card" style={{ padding: 16 }}>
              <div className="detail-section-label">
                提醒{courseReminders.length > 0 ? ` · ${courseReminders.length}` : ""}
              </div>
              {courseReminders.length === 0 ? (
                <div
                  style={{
                    fontSize: 12,
                    marginTop: 6,
                    color: "var(--on-surface-faint)",
                    lineHeight: 1.6,
                  }}
                >
                  这门课还没有提醒。点上方「新建提醒」，关联会自动挂到本课。
                </div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", marginTop: 4 }}>
                  {courseReminders.map((item, i) => (
                    <div
                      key={item.id}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 10,
                        padding: "8px 0",
                        borderBottom:
                          i < courseReminders.length - 1
                            ? "1px solid var(--outline)"
                            : undefined,
                      }}
                    >
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div
                          style={{
                            fontSize: 13,
                            fontWeight: 600,
                            color: "var(--on-surface)",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {item.title}
                        </div>
                        <div
                          style={{
                            fontSize: 11.5,
                            marginTop: 2,
                            color: "var(--on-surface-variant)",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {item.body ? `${describeRule(item.rule)} · ${item.body}` : describeRule(item.rule)}
                        </div>
                      </div>
                      {/* 开关状态只读展示：chip 的语义是「现状」，不是按钮。
                          停用态没有现成的 .chip 变体，用弱色 token 压一档。 */}
                      <span
                        className="chip"
                        style={
                          item.enabled
                            ? { flex: "0 0 auto" }
                            : { flex: "0 0 auto", color: "var(--on-surface-faint)" }
                        }
                      >
                        {item.enabled ? "已开启" : "已停用"}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/*
             * 便签区：点一条直接跳便签页选中它。和课表详情栏「就地展开」不同 ——
             * 课程空间本来就是跳转枢纽，用户预期是「去处理」，不是「再看一遍」。
             */}
            <div className="card" style={{ padding: 16 }}>
              <div className="detail-section-label">
                便签{courseNotes.length > 0 ? ` · ${courseNotes.length}` : ""}
              </div>
              {courseNotes.length === 0 ? (
                <div
                  style={{
                    fontSize: 12,
                    marginTop: 6,
                    color: "var(--on-surface-faint)",
                    lineHeight: 1.6,
                  }}
                >
                  这门课还没有关联便签。点上方「新建便签」，存好会自动挂到本课。
                </div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 2, marginTop: 6 }}>
                  {courseNotes.map((n) => (
                    <NoteRow key={n.id} note={n} onOpen={() => onOpenNote?.(n.id)} />
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {/*
       * 就地新建提醒：复用提醒页/课表详情栏的同一个 RuleDialog，草稿里
       * courseId 已是本课 —— 用户不再需要自己选「关联课程」。
       */}
      {ruleDraft ? (
        <RuleDialog
          draft={ruleDraft}
          patch={(p) => setRuleDraft((d) => (d ? { ...d, ...p } : d))}
          courses={ctx.classes}
          onClose={() => setRuleDraft(null)}
          onSave={() => void saveRuleDraft()}
        />
      ) : null}

      {/* 就地新建便签：迷你表单（标题必填、正文可选），存完自动挂到本课 */}
      {noteForm ? (
        <Dialog
          title="新建便签"
          subtitle={`存好后自动关联到「${cls.title}」`}
          width={420}
          onClose={() => {
            if (!busy) setNoteForm(null);
          }}
          actions={
            <>
              <button className="btn" disabled={busy} onClick={() => setNoteForm(null)}>
                取消
              </button>
              <button className="btn primary" disabled={busy} onClick={() => void saveNoteForm()}>
                创建
              </button>
            </>
          }
        >
          <div className="rec-form">
            <Field label="标题" hint="必填；存好后在下方列表里点开即可编辑">
              <input
                className="input"
                value={noteForm.title}
                autoFocus
                placeholder={`例如：${cls.title} 要带的材料`}
                onChange={(e) => setNoteForm((f) => (f ? { ...f, title: e.target.value } : f))}
              />
            </Field>
            <Field label="正文" hint="可留空">
              <textarea
                className="input"
                rows={4}
                style={{ resize: "vertical" }}
                value={noteForm.content}
                onChange={(e) => setNoteForm((f) => (f ? { ...f, content: e.target.value } : f))}
              />
            </Field>
          </div>
        </Dialog>
      ) : null}
    </>
  );
}

/** 顶栏左侧的返回按钮。窄槽里不占弹性空间，标题紧跟其后 */
function BackButton({ onBack }: { onBack: () => void }) {
  return (
    <button
      className="icon-btn"
      title="返回课表"
      aria-label="返回课表"
      onClick={onBack}
      style={{ width: 28, height: 28, flex: "0 0 28px" }}
    >
      <IconChevronLeft size={15} />
    </button>
  );
}

/** 课程信息卡里的一行「标签 + 值」，口径与课表详情栏的 DetailRow 一致 */
function InfoRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="detail-row">
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}

/** 便签区的一行：色点 + 标题 + 截止（有则显示），整行可点进便签页 */
function NoteRow({ note, onOpen }: { note: NoteEntity; onOpen: () => void }) {
  const overdue = hasDeadline(note) && note.deadlineAt <= Date.now();
  return (
    <button
      type="button"
      className="linked-note"
      title="在便签页打开"
      onClick={onOpen}
      style={{ width: "100%" }}
    >
      <span
        aria-hidden
        className="linked-note-dot"
        style={{ background: `var(--note-${note.colorIndex % 8})` }}
      />
      <span className="linked-note-title">{note.title}</span>
      {hasDeadline(note) ? (
        <span
          className="linked-note-meta"
          style={overdue ? { color: "var(--error)" } : undefined}
        >
          {deadlineCountdown(note.deadlineAt, Date.now())}
        </span>
      ) : null}
    </button>
  );
}
