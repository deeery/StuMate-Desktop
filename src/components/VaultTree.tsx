/**
 * 知识库左侧的资源管理器（树）。
 *
 * 纯展示 + 交互回调：折叠状态、重命名草稿、右键菜单**都不在这里持有**——
 * 它们和「当前打开的笔记」「未保存的正文」是同一份状态，分散在两个组件里
 * 必然出现「树已经改名了、编辑器还指着旧路径」这种对不上的情况。
 * 这个文件只负责把树画出来，以及把点击翻译成回调。
 *
 * v1.7.31 起「每个文件夹都是一块白板」，交互随之翻转：**单击文件夹行 = 进白板**
 * （与「双击 canvas 文件」的旧肌肉记忆相比，单击直达少一步，而且白板取代了
 * 「展开看子文件」成为文件夹的主要用法）；展开/收起收拢到行首的小箭头上，
 * 箭头是独立的按钮目标并 stopPropagation —— 命中区小但专职，误触率反而低。
 * 笔记行单击打开不变；双击不再绑行为（旧的双击进白板已由单击接管）。
 */

import { IconBoard, IconChevronDown, IconChevronRight, IconFile } from "./Icons";
import type { TreeNode } from "../model/vaultTree";

const INDENT = 12;
const BASE_PAD = 8;

export function VaultTree({
  tree,
  current,
  collapsed,
  renaming,
  onToggle,
  onOpen,
  onOpenBoard,
  onMenu,
  onRenameChange,
  onRenameCommit,
  onRenameCancel,
}: {
  tree: TreeNode[];
  current: string | null;
  collapsed: Set<string>;
  renaming: { path: string; value: string } | null;
  onToggle: (path: string) => void;
  onOpen: (path: string) => void;
  onOpenBoard: (folderPath: string) => void;
  onMenu: (e: React.MouseEvent, node: TreeNode) => void;
  onRenameChange: (value: string) => void;
  onRenameCommit: () => void;
  onRenameCancel: () => void;
}) {
  if (tree.length === 0) {
    return (
      <div className="kb-empty">
        <div>这个库里还没有笔记</div>
        <div style={{ fontSize: 11.5, color: "var(--on-surface-faint)", marginTop: 4 }}>
          用上面的 ＋ 建一条，或者在库里放几个 .md 文件
        </div>
      </div>
    );
  }

  const rows: React.ReactNode[] = [];

  const walk = (nodes: TreeNode[], depth: number) => {
    for (const node of nodes) {
      const isFolder = node.kind === "folder";
      const isCollapsed = isFolder && collapsed.has(node.path);
      const isRenaming = renaming?.path === node.path;

      rows.push(
        <div
          key={node.path}
          className={`kb-row${current === node.path ? " on" : ""}`}
          style={{ paddingLeft: BASE_PAD + depth * INDENT }}
          onClick={() => (isFolder ? onOpenBoard(node.path) : onOpen(node.path))}
          onContextMenu={(e) => onMenu(e, node)}
          title={isFolder ? `${node.path} —— 单击打开白板` : node.path}
        >
          {isFolder ? (
            <button
              type="button"
              className="kb-caret"
              title={isCollapsed ? "展开" : "收起"}
              aria-expanded={!isCollapsed}
              onClick={(e) => {
                // 箭头自己管展开/收起，别让点击再冒到行上（行 = 进白板）
                e.stopPropagation();
                onToggle(node.path);
              }}
            >
              {isCollapsed ? <IconChevronRight size={12} /> : <IconChevronDown size={12} />}
            </button>
          ) : (
            <span className="kb-caret" />
          )}
          <span className="kb-glyph">{isFolder ? <IconBoard size={14} /> : <IconFile size={14} />}</span>
          {isRenaming ? (
            <input
              className="kb-rename"
              autoFocus
              value={renaming!.value}
              onChange={(e) => onRenameChange(e.target.value)}
              onClick={(e) => e.stopPropagation()}
              onBlur={onRenameCommit}
              onFocus={(e) => e.currentTarget.select()}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  onRenameCommit();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  onRenameCancel();
                }
              }}
            />
          ) : (
            <span className="kb-name">{node.name}</span>
          )}
        </div>,
      );

      if (isFolder && !isCollapsed) walk(node.children, depth + 1);
    }
  };

  walk(tree, 0);
  return <>{rows}</>;
}
