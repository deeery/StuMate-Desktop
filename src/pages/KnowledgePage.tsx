/**
 * 知识库页：库 = 磁盘上 `<库根>/Stumate/` 这棵目录树。
 *
 * ## 一句话的模型
 *
 * **目录结构就是知识结构**。没有「科目」字段、没有父子关系表、没有索引文件 ——
 * 树是每次扫描现算出来的（`buildTree`），所以「在资源管理器里拖了个文件夹」
 * 和「在应用里改了个文件夹」走的是同一条路，不存在两边对不上、需要修索引的情况。
 *
 * ## 三处必须记住的取舍
 *
 * 1. **标题就是文件名**。改标题 = 改文件名，不是改某个字段。所以重命名走
 *    `vaultRename`（磁盘操作）而不是写库。
 * 2. **正文直接写进 `.md`**，frontmatter 只放 uid / created / updated，
 *    不认识的键原样带回去（见 `model/vaultNote.ts`）。
 * 3. **保存前必查 mtime**。库多半放在网盘目录里，别人（或另一台机器）改过的文件
 *    会自己冒出来；没有这道检查，按一次保存就把对方盖掉了，而且不会有任何提示。
 *
 * ## 与旧版知识库的关系
 *
 * 旧的 `knowledge` 表已经冻结（第一次启用时把行铺成文件，之后不再写）。
 * 因此这一页完全不读 `ctx.knowledge` —— 除了迁移那一次。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { PageTopBar, type AppContextValue } from "../App";
import { Dialog } from "../components/ui";
import { usePresence } from "../components/Presence";
import { LinkSection } from "../components/LinkSection";
import { MindView } from "../components/MindView";
import { BoardCanvas, type BoardHandle } from "../components/BoardCanvas";
import { QuickOpen } from "../components/QuickOpen";
import { TrashDialog } from "../components/TrashDialog";
import { VaultTree } from "../components/VaultTree";
import {
  IconChevronLeft,
  IconCollapse,
  IconEdit,
  IconExternal,
  IconFile,
  IconFolder,
  IconList,
  IconMap,
  IconMinus,
  IconPlus,
  IconSearch,
  IconSort,
  IconTrash,
} from "../components/Icons";
import { api, onVaultChanged, type GrepHitWire, type VaultEntryWire } from "../api";
import { buildVaultFiles, sanitizeSegment } from "../model/vault";
import { composeNote, parseNote, type NoteMeta } from "../model/vaultNote";
import { reconcileMind } from "../model/mindMap";
import {
  emptyLayout,
  normalizeStore,
  reconcileBoard,
  type BoardLayout,
  type BoardStore,
} from "../model/boardMap";
import { toKnowledgeEntities, vaultUid } from "../model/vaultMind";
import { MANUAL_DOC_NAME, courseBoardDirs, manualDocText } from "../model/courseVault";
import type { MindNode } from "../model/types";
import {
  NOTE_EXT,
  ancestorsOf,
  baseTitle,
  buildTree,
  findNode,
  findFolder,
  flattenNotes,
  joinPath,
  movePath,
  parentOf,
  renamePath,
  takenNames,
  uniqueTitle,
  type TreeSort,
  type TreeNode,
} from "../model/vaultTree";

/** 自动保存的静默期。太短会在连续打字时反复写盘，太长则切窗丢字的窗口变大 */
const AUTOSAVE_MS = 800;
/** 树的外部变化轮询间隔 */
const POLL_MS = 2000;

export function KnowledgePage({
  ctx,
  solo = false,
  initialBoardDir = null,
}: {
  ctx: AppContextValue;
  /** true = 这个窗口就是「知识库专用窗口」（`--kb` / 新窗口打开），不再提供「打开新窗口」 */
  solo?: boolean;
  /**
   * v1.7.31：外部（课程空间）带进来的初始白板目录。只消费一次 ——
   * 消费后用户在页面里随时会再切白板，持续跟随 prop 会把他的选择顶掉。
   * 挂在现有 props 之后，不传时行为与旧版完全一致。
   */
  initialBoardDir?: string | null;
}) {
  const base = ctx.prefs.vaultRoot ?? "";

  const [entries, setEntries] = useState<VaultEntryWire[]>([]);
  /** 首次扫描是否完成。「库真的是空的」和「还没扫完」都表现为空列表，对账要靠它区分 */
  const [scanDone, setScanDone] = useState(false);
  const [sort, setSort] = useState<TreeSort>("name");
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [paneOpen, setPaneOpen] = useState(true);

  const [open, setOpen] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [meta, setMeta] = useState<NoteMeta | null>(null);
  const [savedMtime, setSavedMtime] = useState(0);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [diskMtime, setDiskMtime] = useState<number | null>(null);

  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<GrepHitWire[]>([]);
  const [quickOpen, setQuickOpen] = useState(false);
  const [renaming, setRenaming] = useState<{ path: string; value: string } | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; node: TreeNode } | null>(null);
  const [moving, setMoving] = useState<TreeNode | null>(null);
  const [deleting, setDeleting] = useState<TreeNode | null>(null);
  const [error, setError] = useState<string | null>(null);

  // v1.7.14：视图模式、导图节点、回收站、同名冲突确认
  const [viewMode, setViewMode] = useState<"tree" | "map">("tree");
  const [mapNodes, setMapNodes] = useState<MindNode[]>([]);
  const [mapReady, setMapReady] = useState(false);
  const [trashOpen, setTrashOpen] = useState(false);
  /** `desired` 是用户输的名字，`next` 是顺延后的名字；不等就先问一句 */
  const [nameConflict, setNameConflict] = useState<{
    kind: "rename" | "move";
    from: string;
    desired: string;
    next: string;
  } | null>(null);

  // v1.7.31：白板。每个文件夹一块，布局存 boards.json（应用数据目录，不进库 ——
  // 排布是「这台机器上的视图偏好」，不是知识本身，库目录要保持 Obsidian 可用）
  const [boardDir, setBoardDir] = useState<string | null>(null);
  const [boardStore, setBoardStore] = useState<BoardStore>({});
  const boardsLoadedRef = useRef(false);
  const boardApi = useRef<BoardHandle | null>(null);
  /** 待消费的初始白板目录；null = 已消费或不适用 */
  const pendingInitialBoard = useRef<string | null>(initialBoardDir ?? null);

  const trashPresence = usePresence(trashOpen);
  const conflictPresence = usePresence(nameConflict !== null);
  const retainedConflict = useRef<typeof nameConflict>(null);
  if (nameConflict) retainedConflict.current = nameConflict;
  const shownConflict = nameConflict ?? retainedConflict.current;

  const revRef = useRef("");
  /** 导图节点的最新值。派生要读它，但不该把 mapNodes 塞进依赖造成自激循环 */
  const mindRef = useRef<MindNode[]>([]);
  const tree = useMemo(() => buildTree(entries, sort), [entries, sort]);
  const notes = useMemo(() => flattenNotes(tree), [tree]);

  /**
   * 三个浮层的退场保留：快速跳转、移动到…、删除确认。
   *
   * 关闭时状态同帧置空，节点却还要再画 120ms —— 用 ref 记住最后一份可渲染的
   * 值，否则退场那一帧会先塌成空白（对话框标题突然变成 undefined）。
   */
  const quickPresence = usePresence(quickOpen);

  const movingPresence = usePresence(moving !== null);
  const retainedMoving = useRef<TreeNode | null>(null);
  if (moving) retainedMoving.current = moving;
  const shownMoving = moving ?? retainedMoving.current;

  const deletingPresence = usePresence(deleting !== null);
  const retainedDeleting = useRef<TreeNode | null>(null);
  if (deleting) retainedDeleting.current = deleting;
  const shownDeleting = deleting ?? retainedDeleting.current;

  // ── 扫描 ────────────────────────────────────────────────────────

  const refresh = useCallback(async () => {
    if (!base) {
      setEntries([]);
      setScanDone(false);
      return;
    }
    try {
      const list = await api.vaultScan(base);
      setEntries(list);
      setScanDone(true);
      revRef.current = await api.vaultRev(base);
      setError(null);
    } catch (e) {
      setError(String(e));
    }
  }, [base]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // ── 导图（v1.7.14 重新接回死代码 MindCanvas）─────────────────────────

  const persistMind = useCallback((nodes: MindNode[]) => {
    mindRef.current = nodes;
    setMapNodes(nodes);
    // mindmap.json 是整份重写；写失败不阻塞界面，但要把错误露出来
    void api.mindSave(nodes).catch((e) => setError(String(e)));
  }, []);

  useEffect(() => {
    if (!base) return;
    setMapReady(false);
    void api
      .mindLoad()
      .then((payload) => {
        mindRef.current = payload.nodes ?? [];
        setMapNodes(mindRef.current);
        setMapReady(true);
      })
      .catch((e) => {
        setError(String(e));
        setMapReady(true); // 读失败也让它进空图，别把整页卡住
      });
  }, [base]);

  /**
   * 文件库是真相：树变了就把新笔记补进导图。
   * `reconcileMind` 只补缺失、不拉回被用户拖走的节点，所以每轮跑都安全。
   * 读 `mindRef.current` 而不是 `mapNodes`，避免「保存 → 重跑 → 又保存」自激。
   */
  useEffect(() => {
    if (viewMode !== "map" || !mapReady || !base) return;
    const result = reconcileMind(mindRef.current, toKnowledgeEntities(entries));
    if (result.changed) persistMind(result.nodes);
  }, [viewMode, mapReady, base, entries, persistMind]);

  // ── 白板（v1.7.31）─────────────────────────────────────────────

  const setBoardLayout = useCallback((dir: string, layout: BoardLayout) => {
    setBoardStore((prev) => (prev[dir] === layout ? prev : { ...prev, [dir]: layout }));
  }, []);

  useEffect(() => {
    void api
      .boardLoad()
      .then((raw) => {
        setBoardStore(normalizeStore(raw.boards));
        boardsLoadedRef.current = true;
      })
      .catch((e) => setError(String(e)));
  }, [base]);

  /**
   * 布局变了 → 防抖整份写回。放 effect 里而不是 setState updater 内：
   * updater 在 StrictMode 下会被跑两遍，副作用塞里面就会写两次盘。
   */
  useEffect(() => {
    if (!boardsLoadedRef.current) return;
    const timer = window.setTimeout(() => {
      void api.boardSave(boardStore).catch((e) => setError(String(e)));
    }, 400);
    return () => window.clearTimeout(timer);
  }, [boardStore]);

  /** 当前白板文件夹的直接子项（卡片 = 笔记 + 子文件夹；白板只铺一层，更深的进子文件夹自己的白板） */
  const boardNotes = useMemo(() => {
    if (!boardDir) return [];
    const node = findFolder(tree, boardDir);
    return node ? node.children.filter((n) => n.kind === "note") : [];
  }, [tree, boardDir]);

  const boardFolders = useMemo(() => {
    if (!boardDir) return [];
    const node = findFolder(tree, boardDir);
    return node ? node.children.filter((n) => n.kind === "folder") : [];
  }, [tree, boardDir]);

  // 白板指向的文件夹被删 / 改名了 → 退出白板，别对着空气清布局
  useEffect(() => {
    if (boardDir && !findFolder(tree, boardDir)) setBoardDir(null);
  }, [tree, boardDir]);

  /** 上一级：有父文件夹就回父级的白板，到顶了回笔记编辑（返回按钮据此切换行为） */
  const boardParent = useMemo(() => {
    if (!boardDir) return null;
    const i = boardDir.lastIndexOf("/");
    const parent = i > 0 ? boardDir.slice(0, i) : "";
    return parent !== boardDir && findFolder(tree, parent) ? parent : null;
  }, [tree, boardDir]);

  /**
   * 布局 ↔ 文件夹现状对账：新笔记 / 新子文件夹补卡片（网格落点），
   * 消失的卡片摘掉。文件库是真相，白板只是投影 —— 与导图的 reconcileMind
   * 同一哲学，所以「资源管理器里拖进来一个 .md」和「应用里新建一篇」
   * 最终同一条路。texts（纯文本框）是白板本地内容，对账不碰它们。
   */
  useEffect(() => {
    if (!boardDir || !boardsLoadedRef.current) return;
    const result = reconcileBoard(
      boardStore[boardDir],
      [...boardNotes, ...boardFolders].map((n) => n.path),
    );
    if (!result.changed) return;
    setBoardLayout(boardDir, result.layout);
  }, [boardDir, boardNotes, boardFolders, boardStore, setBoardLayout]);

  /**
   * 消费外部带来的初始白板目录。**必须等树装载后再落**：现在就 setBoardDir 的话，
   * 「白板指向的文件夹不存在就退出白板」的守卫会在扫描完成前把它清掉。
   * 文件夹出现（含对账刚建出来的那一刻）才消费；永远不出现就一直挂着，无副作用。
   */
  useEffect(() => {
    const want = pendingInitialBoard.current;
    if (!want) return;
    if (!base) {
      pendingInitialBoard.current = null;
      return;
    }
    if (findFolder(tree, want)) {
      setBoardDir(want);
      pendingInitialBoard.current = null;
    }
  }, [base, tree]);

  // ── 课程目录对账（v1.7.31）─────────────────────────────────────

  /**
   * 每门课在库根保证有「课程名文件夹 + 操作手册.md」。只增不删：
   * 课程改名后旧文件夹原地保留，用户自己的顶层目录永远不会被这层自动化动到。
   *
   * 触发时机：扫描完成（scanDone）且「vault 版本 + 课程清单」的签名与上轮不同。
   * 防死循环靠幂等：缺目录建目录、缺手册写手册；写完的产物会让 rev 变化、
   * refresh 再跑一轮，但第二轮什么都不会写，签名随之稳定 —— 只要对账幂等，
   * 这个环自己会停。签名里带上课程清单，是防「对账跑在课程列表加载完之前、
   * 空清单把该建的目录跳过去还占住了签名」：课程晚到时签名变化，会再跑一次。
   */
  const reconciledSigRef = useRef("");
  useEffect(() => {
    if (!base || !scanDone) return;
    const alive = ctx.classes.filter((c) => c.deletedAt === 0);
    const plan = courseBoardDirs(alive).map((p, i) => ({ ...p, title: alive[i].title }));
    const sig = `${revRef.current}|${plan.map((p) => `${p.courseId}=${p.dir}`).join(",")}`;
    if (reconciledSigRef.current === sig) return;
    reconciledSigRef.current = sig;
    void (async () => {
      // 顶层目录集合按小写键比：Windows 文件系统不区分大小写，同名不同写法也算「已有」
      const topDirs = new Set(
        entries.filter((e) => e.isDir && !e.path.includes("/")).map((e) => e.path.toLowerCase()),
      );
      let touched = false;
      for (const item of plan) {
        if (!topDirs.has(item.dir.toLowerCase())) {
          try {
            await api.vaultMkdir(base, item.dir);
            touched = true;
          } catch (e) {
            setError(String(e));
            continue; // 目录没建起来，手册别往一个可能不存在的位置写
          }
        }
        try {
          // 写之前先读一遍：手册已存在（哪怕内容被用户改过）就不覆盖。
          // 不信扫描快照 —— 它可能落后于磁盘，误判「缺失」会把用户的手册盖掉。
          await api.vaultRead(base, item.manualPath);
        } catch {
          try {
            await api.vaultWrite(base, item.manualPath, manualDocText(item.title), null);
            touched = true;
          } catch (e) {
            setError(String(e));
          }
        }
      }
      // 建了目录/写了手册才刷新；纯「都已存在」的对账不刷新，环到此为止
      if (touched) await refresh();
    })();
  }, [base, scanDone, entries, ctx.classes, refresh]);

  /** 「重建」＝丢掉手工排布，按当前文件库重新派生一份，不删任何 .md */
  const rebuildMind = useCallback(() => {
    if (!base) return;
    persistMind(reconcileMind([], toKnowledgeEntities(entries)).nodes);
  }, [base, entries, persistMind]);

  /**
   * 轮询版本号，变了才重扫。
   *
   * 不用文件系统事件：库一般在 OneDrive / 坚果云 / Syncthing 目录里，
   * 这些同步盘是后台进程延迟落盘的，`ReadDirectoryChangesW` 收不到。
   * 见 `vault::rev` 的注释。
   */
  useEffect(() => {
    if (!base) return;
    const timer = window.setInterval(async () => {
      try {
        const rev = await api.vaultRev(base);
        if (rev && rev !== revRef.current) {
          revRef.current = rev;
          setEntries(await api.vaultScan(base));
        }
      } catch {
        // 轮询失败不打扰用户：下一轮会自己好，真出问题会在保存时报出来
      }
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [base]);

  // ── 保存 ────────────────────────────────────────────────────────

  const save = useCallback(
    async (force = false) => {
      if (!base || !open || !meta) return;
      setBusy(true);
      try {
        const body = composeNote({ ...meta, updated: Date.now() }, draft);
        const ack = await api.vaultWrite(base, open, body, force ? null : savedMtime);
        if (ack.conflict) {
          // 不覆盖、不丢稿：把选择权交回用户
          setConflict(true);
          setDiskMtime(ack.mtime);
          return;
        }
        setSavedMtime(ack.mtime);
        setDirty(false);
        setConflict(false);
        setDiskMtime(null);
        await refresh();
      } catch (e) {
        setError(String(e));
      } finally {
        setBusy(false);
      }
    },
    [base, open, meta, draft, savedMtime, refresh],
  );

  // 自动保存：只在「有改动」且「没有待决冲突」时挂表
  useEffect(() => {
    if (!open || !dirty || conflict) return;
    const timer = window.setTimeout(() => void save(), AUTOSAVE_MS);
    return () => window.clearTimeout(timer);
  }, [draft, open, dirty, conflict, save]);

  /**
   * 跳到 Markdowner 子窗口编辑。
   *
   * **必须先落盘再跳**：Markdowner 读的是磁盘上的那个 `.md`，不是内存里的 draft。
   * 不先保存，用户刚敲的内容在子窗口里就是空白的，看着像丢稿。
   */
  const openInMarkdowner = useCallback(async () => {
    if (!base || !open) return;
    if (dirty) await save();
    try {
      await api.openMarkdownWindow(base, open);
    } catch (e) {
      setError(String(e));
    }
  }, [base, open, dirty, save]);

  /**
   * Markdowner 写回磁盘后立刻刷新一次树。
   *
   * 不加这条也不会错 —— 2 秒轮询会兜住 —— 但用户从子窗口切回来时，
   * 左边树的修改时间还在显示旧值，像是没保存成功。
   */
  useEffect(() => {
    let alive = true;
    const pending = onVaultChanged(() => {
      if (alive) void refresh();
    });
    return () => {
      alive = false;
      void pending.then((off) => off());
    };
  }, [refresh]);

  // ── 打开 / 关掉一篇 ─────────────────────────────────────────────

  const loadFromDisk = useCallback(async () => {
    if (!base || !open) return;
    const file = await api.vaultRead(base, open);
    const parsed = parseNote(file.content);
    setDraft(parsed.body);
    setMeta({ uid: parsed.uid, created: parsed.created, updated: parsed.updated, extra: parsed.extra });
    setSavedMtime(file.mtime);
    setDirty(false);
    setConflict(false);
    setDiskMtime(null);
  }, [base, open]);

  const openNote = useCallback(
    async (path: string) => {
      if (path === open) return;
      if (open && dirty) await save();
      if (!base) return;
      try {
        const file = await api.vaultRead(base, path);
        const parsed = parseNote(file.content);
        setOpen(path);
        setDraft(parsed.body);
        setMeta({ uid: parsed.uid, created: parsed.created, updated: parsed.updated, extra: parsed.extra });
        setSavedMtime(file.mtime);
        setDirty(false);
        setConflict(false);
        setDiskMtime(null);
        // 跳转过来的笔记可能藏在折叠目录里，把祖先展开
        setCollapsed((prev) => {
          const next = new Set(prev);
          for (const a of ancestorsOf(path)) next.delete(a);
          return next;
        });
      } catch (e) {
        setError(String(e));
      }
    },
    [base, open, dirty, save],
  );

  /**
   * 外部改动：**没在编辑就静默跟随，正在编辑就问**。
   *
   * 判据是 `> savedMtime` 而不是 `!==`：我们自己写完到重扫之间，树里还是旧 mtime，
   * 用不等号会在每次保存之后自己弹一次「文件被外部改了」。
   */
  useEffect(() => {
    if (!open) return;
    const node = findNode(tree, open);
    if (!node) return;
    const newer = node.mtime > savedMtime;
    setDiskMtime((prev) => (newer ? node.mtime : null));
    if (newer && !dirty) void loadFromDisk();
  }, [tree, open, savedMtime, dirty, loadFromDisk]);

  // ── 增删改 ──────────────────────────────────────────────────────

  const createNote = useCallback(
    async (dir: string) => {
      if (!base) return;
      if (open && dirty) await save();
      const title = uniqueTitle("未命名", takenNames(tree, dir));
      const rel = joinPath(dir, `${title}${NOTE_EXT}`);
      const now = Date.now();
      try {
        await api.vaultWrite(
          base,
          rel,
          composeNote({ uid: newUid(), created: now, updated: now, extra: [] }, ""),
          null,
        );
        await refresh();
        await openNote(rel);
        // 立刻进重命名态：新建之后几乎总要改名，省一次点击
        setRenaming({ path: rel, value: title });
      } catch (e) {
        setError(String(e));
      }
    },
    [base, tree, open, dirty, save, refresh, openNote],
  );

  const createFolder = useCallback(
    async (dir: string) => {
      if (!base) return;
      const taken = takenNames(tree, dir);
      let name = sanitizeSegment("新建文件夹");
      if (taken.has(name.toLowerCase())) {
        let n = 2;
        while (taken.has(`${name} ${n}`.toLowerCase())) n += 1;
        name = `${name} ${n}`;
      }
      const rel = joinPath(dir, name);
      try {
        await api.vaultMkdir(base, rel);
        await refresh();
        setCollapsed((prev) => {
          const next = new Set(prev);
          if (dir) next.delete(dir);
          return next;
        });
        setRenaming({ path: rel, value: name });
      } catch (e) {
        setError(String(e));
      }
    },
    [base, tree, refresh],
  );

  const commitRename = useCallback(async () => {
    const r = renaming;
    setRenaming(null);
    if (!r || !base) return;
    const next = renamePath(r.path, r.value, takenNames(tree, parentOf(r.path)));
    if (next === r.path) return;
    // 顺延了就先别落盘：v1.7.14 起同名不再静默变成「 2」，把选择权交回用户
    if (next !== desiredRenamePath(r.path, r.value)) {
      setNameConflict({ kind: "rename", from: r.path, desired: r.value, next });
      return;
    }
    try {
      await api.vaultRename(base, r.path, next);
      if (open === r.path) setOpen(next);
      await refresh();
    } catch (e) {
      setError(String(e));
    }
  }, [renaming, base, tree, open, refresh]);

  const doDelete = useCallback(async () => {
    const node = deleting;
    setDeleting(null);
    if (!node || !base) return;
    try {
      await api.vaultTrash(base, node.path);
      const inside = open === node.path || (open ?? "").startsWith(`${node.path}/`);
      if (inside) {
        setOpen(null);
        setDraft("");
        setMeta(null);
        setDirty(false);
      }
      await refresh();
      ctx.toast("已移到 .trash 目录");
    } catch (e) {
      setError(String(e));
    }
  }, [deleting, base, open, refresh, ctx]);

  const doMove = useCallback(
    async (targetDir: string) => {
      const node = moving;
      setMoving(null);
      if (!node || !base) return;
      const next = movePath(node.path, targetDir, tree);
      if (next === node.path) return;
      // 目标目录里有同名项：先问，不要悄悄把文件改成「xx 2.md」
      if (next !== joinPath(targetDir, node.path.slice(node.path.lastIndexOf("/") + 1))) {
        setNameConflict({
          kind: "move",
          from: node.path,
          desired: targetDir || "根目录",
          next,
        });
        return;
      }
      try {
        await api.vaultRename(base, node.path, next);
        if (open === node.path) setOpen(next);
        await refresh();
      } catch (e) {
        setError(String(e));
      }
    },
    [moving, base, tree, open, refresh],
  );

  /** 冲突对话框里点了「用这个名字」：这时才真正动磁盘 */
  const applyNameConflict = useCallback(async () => {
    const c = nameConflict;
    setNameConflict(null);
    if (!c || !base) return;
    try {
      await api.vaultRename(base, c.from, c.next);
      if (open === c.from) setOpen(c.next);
      await refresh();
      ctx.toast(`已保存为「${baseTitle(c.next)}」`);
    } catch (e) {
      setError(String(e));
    }
  }, [nameConflict, base, open, refresh, ctx]);

  // ── 迁移（一次性）───────────────────────────────────────────────

  useEffect(() => {
    if (!base || ctx.prefs.vaultMigrated) return;
    let alive = true;
    void (async () => {
      try {
        const list = await api.vaultScan(base);
        const hasNote = list.some((e) => !e.isDir);
        if (!hasNote && ctx.knowledge.length > 0) {
          // `buildVaultFiles` 铺出来的路径自带 `Stumate/` 前缀（那是导出功能的口径），
          // 而落点已经是 `Stumate/` 本身，所以把这一层剥掉，否则会套两层目录。
          const files = buildVaultFiles(ctx.knowledge).map((f) => ({
            ...f,
            path: f.path.replace(/^Stumate\//, ""),
          }));
          const root = await api.vaultRoot(base);
          const report = await api.vaultExport(root, files);
          if (alive) ctx.toast(`已把 ${report.written} 条旧知识铺成 .md 文件`);
        }
        await ctx.setPref("vaultMigrated", true);
        if (alive) await refresh();
      } catch (e) {
        if (alive) setError(String(e));
      }
    })();
    return () => {
      alive = false;
    };
    // 只在「换了库根」或「还没迁过」时跑；ctx.knowledge 是冻结值，不必跟进
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [base, ctx.prefs.vaultMigrated]);

  // ── 搜索 ────────────────────────────────────────────────────────

  useEffect(() => {
    if (!base || !query.trim()) {
      setHits([]);
      return;
    }
    const timer = window.setTimeout(() => {
      void api
        .vaultGrep(base, query)
        .then(setHits)
        .catch(() => setHits([]));
    }, 250);
    return () => window.clearTimeout(timer);
  }, [base, query]);

  // ── 快捷键 ──────────────────────────────────────────────────────

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      const key = e.key.toLowerCase();
      if (key === "p") {
        e.preventDefault();
        setQuickOpen(true);
      } else if (key === "s") {
        e.preventDefault();
        void save();
      } else if (key === "n") {
        e.preventDefault();
        void createNote(parentOf(open ?? ""));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [save, createNote, open]);

  // 右键菜单：点别处就关。用 mousedown 而不是 click —— click 要等菜单项自己的
  // onClick 跑完才冒到 window，会在「点了菜单项」的同一次事件里又把它关掉。
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    window.addEventListener("mousedown", close);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("blur", close);
    };
  }, [menu]);

  // ── 渲染 ────────────────────────────────────────────────────────

  if (!base) {
    return (
      <>
        <PageTopBar title="知识库" tag="实验性" subtitle="还没选库目录" />
        <div className="page-content">
          <div className="card kb-setup">
            <h3>选一个目录当作知识库</h3>
            <p>
              库会放在这个目录下的 <code>Stumate/</code> 子文件夹里，一篇笔记就是一个{" "}
              <code>.md</code> 文件。目录结构就是知识结构：顶层文件夹 = 科目，
              可以往下建任意多层子文件夹。
            </p>
            <p className="kb-setup-note">
              选一个已经在用网盘同步的目录，同步这件事就不用再管了；要用 Obsidian 打开，
              把这个库根添加成 vault 即可。
            </p>
            <div style={{ display: "flex", gap: 8, marginTop: 4 }}>
              <button
                className="btn primary"
                onClick={async () => {
                  const picked = await api.pickVaultDir();
                  if (!picked) return;
                  await ctx.setPref("vaultRoot", picked);
                  ctx.toast("已设置知识库目录");
                }}
              >
                选择目录…
              </button>
              <button
                className="btn"
                onClick={async () => {
                  await ctx.setPref("vaultRoot", ctx.info.dataDir);
                  ctx.toast("已使用应用数据目录");
                }}
              >
                用应用数据目录
              </button>
            </div>
          </div>
        </div>
      </>
    );
  }

  const menuDir = menu
    ? menu.node.kind === "folder"
      ? menu.node.path
      : parentOf(menu.node.path)
    : parentOf(open ?? "");
  const stateText = conflict ? "有冲突" : busy ? "保存中…" : dirty ? "未保存" : "已保存";

  return (
    <>
      <PageTopBar title="知识库" tag="实验性" subtitle={`${notes.length} 篇`}>
        <div className="kb-view-switch" role="group" aria-label="知识库视图">
          <button
            className={`kb-view-btn${viewMode === "tree" ? " on" : ""}`}
            title="文件树视图"
            aria-pressed={viewMode === "tree"}
            onClick={() => setViewMode("tree")}
          >
            <IconList size={13} /> 列表
          </button>
          <button
            className={`kb-view-btn${viewMode === "map" ? " on" : ""}`}
            title="思维导图视图"
            aria-pressed={viewMode === "map"}
            onClick={() => setViewMode("map")}
          >
            <IconMap size={13} /> 导图
          </button>
        </div>
        <button className="btn ghost" onClick={() => setTrashOpen(true)} title="回收站：还原或彻底删除">
          <IconTrash size={13} /> 回收站
        </button>
        <div className="kb-search">
          <span className="kb-search-icon">
            <IconSearch size={13} />
          </span>
          <input
            className="input"
            style={{ width: 208, paddingLeft: 28 }}
            placeholder="搜索正文…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <button className="btn ghost" onClick={() => setQuickOpen(true)} title="Ctrl+P">
          快速跳转
        </button>
        {solo ? null : (
          <button
            className="btn ghost"
            title="在独立窗口里打开（只有知识库）"
            onClick={() => void api.openKnowledgeWindow()}
          >
            新窗口
          </button>
        )}
        <button className="btn primary" onClick={() => void createNote(parentOf(open ?? ""))}>
          <IconPlus size={14} /> 新建笔记
        </button>
      </PageTopBar>

      <div className="page-content" style={{ overflow: "hidden", padding: 0 }}>
        {viewMode === "map" ? (
          <MindView
            nodes={mapNodes}
            onNodesChange={persistMind}
            onOpenNote={(path) => {
              setViewMode("tree");
              void openNote(path);
            }}
            onNewNote={(dir) => {
              setViewMode("tree");
              void createNote(dir);
            }}
            onRebuild={rebuildMind}
          />
        ) : (
        <div className="kb-split">
          {paneOpen ? (
            <aside className="kb-tree">
              <div className="kb-tree-head">
                <span className="kb-tree-title">资源管理器</span>
                <span className="kb-grow" />
                <button className="kb-tool" title="新建笔记" onClick={() => void createNote(menuDir)}>
                  <IconEdit size={14} />
                </button>
                <button className="kb-tool" title="新建文件夹" onClick={() => void createFolder(menuDir)}>
                  <IconFolder size={14} />
                </button>
                <button
                  className="kb-tool"
                  title={sort === "name" ? "改成按修改时间" : "改成按名称"}
                  onClick={() => setSort((s) => (s === "name" ? "mtime" : "name"))}
                >
                  <IconSort size={14} />
                </button>
                <button
                  className="kb-tool"
                  title="全部折叠"
                  onClick={() =>
                    setCollapsed(new Set(tree.filter((n) => n.kind === "folder").map((n) => n.path)))
                  }
                >
                  <IconCollapse size={14} />
                </button>
                <button className="kb-tool" title="收起面板" onClick={() => setPaneOpen(false)}>
                  <IconChevronLeft size={14} />
                </button>
              </div>

              <div className="kb-tree-body">
                {query.trim() ? (
                  <div className="kb-hits">
                    {hits.length === 0 ? (
                      <div className="kb-empty">没有命中「{query.trim()}」的笔记</div>
                    ) : (
                      hits.map((h) => (
                        <button
                          key={h.path}
                          className={`kb-hit${open === h.path ? " on" : ""}`}
                          onClick={() => void openNote(h.path)}
                        >
                          <div className="kb-hit-title">
                            {baseTitle(h.path)}
                            <span className="kb-hit-count">{h.count}</span>
                          </div>
                          <div className="kb-hit-sub">{h.preview}</div>
                        </button>
                      ))
                    )}
                  </div>
                ) : (
                  <VaultTree
                    tree={tree}
                    current={open}
                    collapsed={collapsed}
                    renaming={renaming}
                    onToggle={(path) =>
                      setCollapsed((prev) => {
                        const next = new Set(prev);
                        if (next.has(path)) next.delete(path);
                        else next.add(path);
                        return next;
                      })
                    }
                    onOpen={(path) => void openNote(path)}
                    onOpenBoard={(path) => setBoardDir(path)}
                    onMenu={(e, node) => {
                      e.preventDefault();
                      setMenu({ x: e.clientX, y: e.clientY, node });
                    }}
                    onRenameChange={(value) => setRenaming((r) => (r ? { ...r, value } : r))}
                    onRenameCommit={() => void commitRename()}
                    onRenameCancel={() => setRenaming(null)}
                  />
                )}
              </div>

              <div className="kb-tree-foot">Stumate/</div>
            </aside>
          ) : (
            <button className="kb-unfold" title="展开资源管理器" onClick={() => setPaneOpen(true)}>
              <IconChevronLeft size={13} />
            </button>
          )}

          {boardDir ? (
            <section className="kb-editor">
              <div className="kb-board-bar">
                <button
                  className="kb-tool"
                  title={boardParent ? "返回上一级" : "退出白板，回到笔记编辑"}
                  onClick={() => setBoardDir(boardParent)}
                >
                  <IconChevronLeft size={14} />
                </button>
                <span className="kb-board-crumb">Stumate / {boardDir}</span>
                <span className="kb-grow" />
                <button className="btn ghost sm" onClick={() => void createNote(boardDir)}>
                  <IconPlus size={12} /> 新建笔记
                </button>
                <button className="btn ghost sm" onClick={() => boardApi.current?.fit()}>
                  适应
                </button>
                <button
                  className="btn ghost sm"
                  title="缩小"
                  onClick={() => boardApi.current?.zoomBy(-0.15)}
                >
                  <IconMinus size={12} />
                </button>
                <button
                  className="btn ghost sm"
                  title="放大"
                  onClick={() => boardApi.current?.zoomBy(0.15)}
                >
                  <IconPlus size={12} />
                </button>
              </div>
              <BoardCanvas
                notes={boardNotes.map((n) => ({ path: n.path, name: n.name }))}
                folders={boardFolders.map((n) => ({ path: n.path, name: n.name }))}
                layout={boardStore[boardDir] ?? emptyLayout()}
                onLayoutChange={(next) => setBoardLayout(boardDir, next)}
                onOpenNote={(path) => {
                  setBoardDir(null);
                  void openNote(path);
                }}
                onOpenFolder={(path) => setBoardDir(path)}
                registerApi={(handle) => {
                  boardApi.current = handle;
                }}
              />
              <div className="kb-map-foot">
                拖卡片排布 · 拖卡片边缘圆点连线 · 双击文件卡打开、双击文件夹卡进入 ·
                双击空白放纯文本框 · 双击连线删除。排布存在应用数据的 boards.json，不进库目录。
              </div>
            </section>
          ) : (
          <section className="kb-editor">
            {/* 换一篇笔记 = 整块内容替换（没有过渡时，标题、正文、状态一行行同时跳变）。
                `key={open}` 让它重新挂载并播一次淡入；空态与正文用同一个 key 空间，
                所以「选中一篇」和「关掉返回空态」走的是同一段过渡。 */}
            <div
              key={open ?? "__empty"}
              className="enter-fade"
              style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}
            >
            {open ? (
              <>
                <div className="kb-head">
                  <span
                    className="kb-title"
                    title="双击改名"
                    onDoubleClick={() => setRenaming({ path: open, value: baseTitle(open) })}
                  >
                    {baseTitle(open)}
                  </span>
                  <span className="kb-path">{parentOf(open) || "根目录"}</span>
                  <span className="kb-grow" />
                  <button
                    className="kb-tool kb-head-tool"
                    title="用 Markdowner 编辑（语法高亮 / 实时预览 / 公式）"
                    onClick={() => void openInMarkdowner()}
                  >
                    <IconExternal size={14} />
                  </button>
                  <span className={`kb-state${conflict ? " bad" : ""}`}>{stateText}</span>
                </div>

                {conflict ? (
                  <div className="kb-banner">
                    <span>
                      这个文件在磁盘上被改过（可能是网盘同步下来的版本），这次保存没有覆盖它。
                    </span>
                    <button className="btn" onClick={() => void loadFromDisk()}>
                      载入磁盘版本
                    </button>
                    <button className="btn" onClick={() => void save(true)}>
                      用我的覆盖
                    </button>
                  </div>
                ) : null}

                <textarea
                  className="kb-textarea"
                  value={draft}
                  spellCheck={false}
                  placeholder="写点什么…"
                  onChange={(e) => {
                    setDraft(e.target.value);
                    setDirty(true);
                  }}
                />
                <div className="kb-foot">
                  <span>{draft.length} 字符</span>
                  <span className="kb-grow" />
                  <span>
                    {diskMtime ? `磁盘版本 ${new Date(diskMtime).toLocaleTimeString()}` : ""}
                  </span>
                </div>
                {/* 附件走旁路 knowledge_links.json，不碰 knowledge 表、不加列。
                    Obsidian 手工建的裸 .md 没有 frontmatter uid，退化成按路径绑定。 */}
                {meta ? (
                  <LinkSection
                    uid={meta.uid || vaultUid(open)}
                    links={ctx.links}
                    onSave={ctx.saveLinks}
                    onError={setError}
                    hint={
                      meta.uid
                        ? undefined
                        : "这篇笔记没有 frontmatter 标识，附件暂按路径绑定；改名后需重新添加。"
                    }
                  />
                ) : null}
              </>
            ) : (
              <div className="empty" style={{ flex: 1 }}>
                <span className="empty-icon">
                  <IconFile size={22} />
                </span>
                <span className="empty-title">
                  {paneOpen ? "左边选一篇，或者新建一篇" : "展开资源管理器选一篇"}
                </span>
                <span className="empty-hint">
                  笔记以 Markdown 存在库里的 Stumate/ 目录下，用别的编辑器打开同一份文件也不会冲突。
                </span>
              </div>
            )}
            </div>
          </section>
          )}
        </div>
        )}
      </div>

      {error ? (
        <div className="kb-error" onClick={() => setError(null)}>
          {error}
        </div>
      ) : null}

      {menu ? (
        <div
          className="kb-menu"
          style={{ left: menu.x, top: menu.y }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <button
            onClick={() => {
              void createNote(menuDir);
              setMenu(null);
            }}
          >
            新建笔记
          </button>
          <button
            onClick={() => {
              void createFolder(menuDir);
              setMenu(null);
            }}
          >
            新建文件夹
          </button>
          {menu.node.kind === "folder" ? (
            <button
              onClick={() => {
                setBoardDir(menu.node.path);
                setMenu(null);
              }}
            >
              打开白板
            </button>
          ) : null}
          <div className="kb-menu-sep" />
          <button
            onClick={() => {
              setRenaming({
                path: menu.node.path,
                value: menu.node.kind === "note" ? baseTitle(menu.node.path) : menu.node.name,
              });
              setMenu(null);
            }}
          >
            重命名
          </button>
          <button
            onClick={() => {
              setMoving(menu.node);
              setMenu(null);
            }}
          >
            移动到…
          </button>
          <div className="kb-menu-sep" />
          <button
            className="danger"
            onClick={() => {
              setDeleting(menu.node);
              setMenu(null);
            }}
          >
            删除
          </button>
        </div>
      ) : null}

      {quickPresence.mounted ? (
        <QuickOpen
          leaving={quickPresence.leaving}
          notes={notes}
          onPick={(path) => {
            setQuickOpen(false);
            void openNote(path);
          }}
          onClose={() => setQuickOpen(false)}
        />
      ) : null}

      {movingPresence.mounted && shownMoving ? (
        <Dialog
          leaving={movingPresence.leaving}
          title={`移动「${shownMoving.kind === "note" ? baseTitle(shownMoving.path) : shownMoving.name}」`}
          subtitle="选一个目标文件夹"
          onClose={() => setMoving(null)}
          width={360}
        >
          <div className="kb-move-list">
            <button className="kb-move-row" onClick={() => void doMove("")}>
              根目录
            </button>
            {foldersOf(tree).map((f) => (
              <button key={f.path} className="kb-move-row" onClick={() => void doMove(f.path)}>
                {f.path}
              </button>
            ))}
          </div>
        </Dialog>
      ) : null}

      {deletingPresence.mounted && shownDeleting ? (
        <Dialog
          leaving={deletingPresence.leaving}
          title={`删除「${shownDeleting.kind === "note" ? baseTitle(shownDeleting.path) : shownDeleting.name}」？`}
          subtitle="会移到库里的 .trash 目录，不会真的删掉文件"
          onClose={() => setDeleting(null)}
          actions={
            <>
              <button className="btn" onClick={() => setDeleting(null)}>
                取消
              </button>
              <button className="btn danger" onClick={() => void doDelete()}>
                移到回收目录
              </button>
            </>
          }
        />
      ) : null}

      {trashPresence.mounted ? (
        <TrashDialog
          base={base}
          leaving={trashPresence.leaving}
          onClose={() => setTrashOpen(false)}
          onChanged={refresh}
          toast={ctx.toast}
        />
      ) : null}

      {conflictPresence.mounted && shownConflict ? (
        <Dialog
          leaving={conflictPresence.leaving}
          title={shownConflict.kind === "rename" ? "名字已经被占用" : "目标目录里有同名项"}
          subtitle={
            shownConflict.kind === "rename"
              ? `「${shownConflict.desired}」已存在`
              : `${shownConflict.desired} 里已经有同名的笔记或文件夹`
          }
          onClose={() => setNameConflict(null)}
          width={420}
          actions={
            <>
              <button className="btn" onClick={() => setNameConflict(null)}>
                取消
              </button>
              <button className="btn primary" onClick={() => void applyNameConflict()}>
                用这个名字
              </button>
            </>
          }
        >
          <div className="kb-conflict-body">
            继续的话会保存为
            <code>{baseTitle(shownConflict.next)}</code>
            。取消则不动磁盘，可以回去换个名字再来。
          </div>
        </Dialog>
      ) : null}
    </>
  );
}

/**
 * 「没撞名时本该落到的路径」。
 *
 * `renamePath` 只返回最终路径，顺延过没顺延过从结果上看不出来；要弹确认
 * 就得把用户输入按同一套清洗规则（sanitize / 去 .md / 补 .md）折算一遍，
 * 再和它比。规则必须与 `vaultTree.renamePath` 的前半段保持一致，否则会出现
 * 「用户只是打了 `.md`，却被问一遍要不要改名」这种假阳性。
 */
function desiredRenamePath(path: string, value: string): string {
  const isNote = path.toLowerCase().endsWith(NOTE_EXT);
  const stem = isNote ? baseTitle(path) : path.slice(path.lastIndexOf("/") + 1);
  let name = sanitizeSegment(value, stem);
  if (isNote) {
    if (name.toLowerCase().endsWith(NOTE_EXT)) name = name.slice(0, -NOTE_EXT.length);
    name = `${name}${NOTE_EXT}`;
  }
  return joinPath(parentOf(path), name);
}

/** 所有文件夹节点，按显示顺序（「移动到…」的候选） */
function foldersOf(nodes: TreeNode[]): TreeNode[] {
  const out: TreeNode[] = [];
  const walk = (list: TreeNode[]) => {
    for (const n of list) {
      if (n.kind !== "folder") continue;
      out.push(n);
      walk(n.children);
    }
  };
  walk(nodes);
  return out;
}

function newUid(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}
