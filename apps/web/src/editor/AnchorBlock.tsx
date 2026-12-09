import { useEffect, useMemo, useState } from 'react';
import { anchoredTo, daysBetween, offsetLabel } from '@tsai-mind/core';
import type { TNode, TreeStore } from '@tsai-mind/core';
import { fmtDate } from '../lib/util';

/**
 * 相对排期 (D-n): pin a node's due date to another node's due date (usually a launch milestone).
 * The core keeps `dueDate` stored and moves it whenever the anchor's date moves; this block only
 * edits `anchorId` / `offsetDays`.
 */
export function AnchorBlock({
  node,
  store,
  rev,
  editable,
  onPatch,
}: {
  node: TNode;
  store: TreeStore;
  rev: number;
  /** false when the node's dates follow its children (nothing to pin) */
  editable: boolean;
  onPatch: (patch: { anchorId?: string | null; offsetDays?: number | null }) => void;
}) {
  const anchor = node.anchorId ? store.get(node.anchorId) : undefined;
  const pinned = node.anchorId && node.offsetDays != null;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const followers = useMemo(() => anchoredTo(store, node.id), [store, rev, node.id]);

  const [days, setDays] = useState('');
  useEffect(() => setDays(node.offsetDays != null ? String(node.offsetDays) : ''), [node.id, node.offsetDays]);
  const commitDays = () => {
    const v = Number(days);
    if (days.trim() === '' || !Number.isInteger(v)) {
      setDays(node.offsetDays != null ? String(node.offsetDays) : '');
      return;
    }
    if (v !== node.offsetDays) onPatch({ offsetDays: v });
  };

  const [picking, setPicking] = useState(false);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const candidates = useMemo(() => (picking ? anchorCandidates(store, node) : []), [picking, store, rev, node.id]);

  const followerNote =
    followers.length > 0 ? (
      <div className="note anchor-followers" data-testid="anchor-followers">
        🔗 {followers.length} 件任务跟着这个日期，改截止日会一起移动
      </div>
    ) : null;

  if (pinned) {
    const gone = !anchor || !!anchor.deletedAt;
    return (
      <div className="anchor-block" data-testid="anchor-block">
        <div className="row between">
          <span className="note">
            相对排期：跟随「{anchor?.title || '（已删除）'}」{anchor?.dueDate ? ` ${fmtDate(anchor.dueDate)}` : ''}
          </span>
          <button className="lock" onClick={() => onPatch({ anchorId: null })} title="保留当前日期，不再跟随">
            解除连动
          </button>
        </div>
        <label className="row anchor-days">
          <span className="note">提前</span>
          <input
            className="input mono"
            type="number"
            step={1}
            value={days}
            onChange={(e) => setDays(e.target.value)}
            onBlur={commitDays}
            onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
            aria-label="提前天数"
            data-testid="anchor-days"
          />
          <span className="note">天</span>
          <span className="anchor-chip mono">{offsetLabel(node.offsetDays!)}</span>
        </label>
        {gone && <div className="note red">跟随的节点已删除，日期暂时不会再连动（恢复它即可）</div>}
        {followerNote}
      </div>
    );
  }

  return (
    <div className="anchor-block" data-testid="anchor-block">
      {editable && node.parentId !== null && (
        <>
          {!picking ? (
            <button className="lock" onClick={() => setPicking(true)} data-testid="anchor-pick" title="例如：发布日 D-14，发布日改了，这个任务自动跟着移">
              🔗 跟随某个里程碑的日期（D-n）
            </button>
          ) : (
            <select
              className="input"
              autoFocus
              value=""
              data-testid="anchor-select"
              aria-label="跟随哪个节点的截止日"
              onBlur={() => setPicking(false)}
              onChange={(e) => {
                setPicking(false);
                if (e.target.value) onPatch({ anchorId: e.target.value });
              }}
            >
              <option value="">选择要跟随的节点…</option>
              {candidates.length === 0 && <option disabled>没有可跟随的节点（需要有截止日）</option>}
              {groupOf(candidates, 'milestone').length > 0 && (
                <optgroup label="里程碑">
                  {groupOf(candidates, 'milestone').map((c) => (
                    <option key={c.node.id} value={c.node.id}>
                      {c.label}
                    </option>
                  ))}
                </optgroup>
              )}
              {groupOf(candidates, 'other').length > 0 && (
                <optgroup label="其他有截止日的节点">
                  {groupOf(candidates, 'other').map((c) => (
                    <option key={c.node.id} value={c.node.id}>
                      {c.label}
                    </option>
                  ))}
                </optgroup>
              )}
            </select>
          )}
        </>
      )}
      {followerNote}
    </div>
  );
}

interface Candidate {
  node: TNode;
  label: string;
  milestone: boolean;
}

function groupOf(cs: Candidate[], g: 'milestone' | 'other'): Candidate[] {
  return cs.filter((c) => (g === 'milestone' ? c.milestone : !c.milestone));
}

/** Nodes with a due date that `node` could pin to without forming an anchor cycle, nearest dates first. */
export function anchorCandidates(store: TreeStore, node: TNode): Candidate[] {
  const out: Candidate[] = [];
  for (const n of store.all()) {
    if (n.id === node.id || !n.dueDate || n.kind === 'note' || n.parentId === null) continue;
    if (anchorChainReaches(store, n, node.id)) continue;
    const path = store.path(n.id);
    const ctx = path.slice(-3, -1).join(' / ');
    out.push({
      node: n,
      milestone: n.kind === 'milestone',
      label: `${n.title || '（无标题）'} · ${fmtDate(n.dueDate)}${ctx ? `  —  ${ctx}` : ''}`,
    });
  }
  const ref = node.dueDate;
  out.sort((a, b) => {
    if (ref) {
      const da = Math.abs(daysBetween(ref, a.node.dueDate!));
      const db = Math.abs(daysBetween(ref, b.node.dueDate!));
      if (da !== db) return da - db;
    }
    return a.node.dueDate! < b.node.dueDate! ? -1 : a.node.dueDate! > b.node.dueDate! ? 1 : 0;
  });
  return out;
}

function anchorChainReaches(store: TreeStore, from: TNode, target: string): boolean {
  const seen = new Set<string>();
  let cur: TNode | undefined = from;
  while (cur?.anchorId && !seen.has(cur.id)) {
    if (cur.anchorId === target) return true;
    seen.add(cur.id);
    cur = store.get(cur.anchorId);
  }
  return false;
}
