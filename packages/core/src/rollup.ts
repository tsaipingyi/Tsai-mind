import type { ISODate, NodeStatus, TNode } from './types.js';
import type { TreeStore } from './store.js';

export interface Derived {
  progress: number;
  startDate: ISODate | null;
  dueDate: ISODate | null;
  status: NodeStatus;
  /** True when this node's progress/date/status came from children. */
  hasChildren: boolean;
  /** Count of live descendants that participate in rollup. */
  leafCount: number;
  doneLeafCount: number;
}

/**
 * Notes never count. A 常驻目标 (standing goal) is an ongoing responsibility with no finish line, so it
 * does not hold back — or complete — its parent either.
 */
function countsForRollup(n: TNode): boolean {
  return n.kind !== 'note' && !n.standing;
}

/**
 * Compute derived progress, dates and status for every live node.
 * Stored values are never modified; parents with counting children get
 * rolled-up values according to progressMode / dateMode.
 */
export function computeRollup(store: TreeStore): Map<string, Derived> {
  const out = new Map<string, Derived>();

  const visit = (n: TNode): Derived => {
    const kids = store.children(n.id).filter(countsForRollup);
    const kidDerived = kids.map(visit);
    // children that do not count (notes, standing goals) still get their own derived entries
    for (const other of store.children(n.id).filter((c) => !countsForRollup(c))) visit(other);

    let d: Derived;
    if (kidDerived.length === 0) {
      d = {
        progress: n.status === 'done' ? 100 : n.progress,
        startDate: n.startDate,
        dueDate: n.dueDate,
        status: n.status,
        hasChildren: false,
        leafCount: countsForRollup(n) ? 1 : 0,
        doneLeafCount: countsForRollup(n) && n.status === 'done' ? 1 : 0,
      };
    } else {
      let progress: number;
      if (n.progressMode === 'manual') {
        progress = n.status === 'done' ? 100 : n.progress;
      } else {
        let wsum = 0;
        let acc = 0;
        kids.forEach((k, i) => {
          const w = k.estimateHours != null && k.estimateHours > 0 ? k.estimateHours : 1;
          wsum += w;
          acc += kidDerived[i]!.progress * w;
        });
        progress = wsum > 0 ? Math.round(acc / wsum) : 0;
      }

      let startDate = n.startDate;
      let dueDate = n.dueDate;
      if (n.dateMode === 'auto') {
        // a standing goal looks ahead: only the work still open gives it dates
        const dated = n.standing ? kidDerived.filter((k) => k.status !== 'done') : kidDerived;
        const starts = dated.map((k) => k.startDate).filter((x): x is string => x != null);
        const dues = dated.map((k) => k.dueDate).filter((x): x is string => x != null);
        if (n.standing) {
          startDate = null;
          dueDate = null;
        }
        if (starts.length) startDate = starts.reduce((a, b) => (a < b ? a : b));
        if (dues.length) dueDate = dues.reduce((a, b) => (a > b ? a : b));
      }

      const statuses = kidDerived.map((k) => k.status);
      let status: NodeStatus;
      if (statuses.every((s) => s === 'done')) status = 'done';
      else if (statuses.some((s) => s === 'blocked')) status = 'blocked';
      else if (statuses.some((s) => s === 'in_progress' || s === 'waiting' || s === 'done')) status = 'in_progress';
      else status = 'todo';

      d = {
        progress: status === 'done' ? 100 : progress,
        startDate,
        dueDate,
        status,
        hasChildren: true,
        leafCount: kidDerived.reduce((a, k) => a + k.leafCount, 0),
        doneLeafCount: kidDerived.reduce((a, k) => a + k.doneLeafCount, 0),
      };
    }
    // a standing goal is never finished: with everything under it done it is simply running
    if (n.standing && d.status === 'done') d = { ...d, status: 'in_progress' };
    out.set(n.id, d);
    return d;
  };

  for (const r of store.children(null)) visit(r);
  return out;
}

export function isOverdue(d: Derived, today: ISODate): boolean {
  return d.status !== 'done' && d.dueDate != null && d.dueDate < today;
}
