import type { Metric, NewNodeInput, NodeLink, NodePatch, Op, TNode } from './types.js';
import { PATCHABLE_FIELDS } from './types.js';
import { compareRank } from './rank.js';
import { addDays, daysBetween } from './dates.js';

/** D-n can reach a decade either way; anything larger is a typo. */
const MAX_OFFSET_DAYS = 3660;

/** Limits that keep one project document small enough to store. */
export const MAX_SHEET_TEXT = 8000;
export const MAX_LINKS = 20;
export const MAX_METRICS = 12;
export const MAX_METRIC_HISTORY = 36;

/**
 * What an optional field reads as when a node does not carry it. An undo has to write the old value
 * back explicitly (an `undefined` would vanish when the op is stored as JSON).
 */
const OPTIONAL_FIELD_DEFAULTS: Partial<Record<keyof NodePatch, unknown>> = {
  side: null,
  anchorId: null,
  offsetDays: null,
  doneCriteria: '',
  currentState: '',
  currentStateAt: null,
  focus: false,
  standing: false,
  links: [],
  metrics: [],
};

function cloneLinks(links: NodeLink[]): NodeLink[] {
  return links.map((l) => ({ title: l.title, href: l.href }));
}

function cloneMetrics(metrics: Metric[]): Metric[] {
  return metrics.map((m) => ({ ...m, history: (m.history ?? []).map((h) => ({ date: h.date, value: h.value })) }));
}

export type ApplyError = 'not_found' | 'version_conflict' | 'cycle' | 'invalid' | 'deleted';

export type ApplyResult =
  | { ok: true; changed: TNode[] }
  | { ok: false; error: ApplyError; message: string; current?: TNode };

export function nodeDefaults(input: NewNodeInput, now: string): TNode {
  const n: TNode = {
    id: input.id,
    projectId: input.projectId,
    parentId: input.parentId,
    rank: input.rank,
    title: input.title,
    description: input.description ?? '',
    kind: input.kind ?? 'task',
    ownerId: input.ownerId ?? null,
    status: input.status ?? 'todo',
    progress: input.progress ?? 0,
    progressMode: input.progressMode ?? 'auto',
    startDate: input.startDate ?? null,
    dueDate: input.dueDate ?? null,
    dateMode: input.dateMode ?? 'auto',
    estimateHours: input.estimateHours ?? null,
    priority: input.priority ?? 3,
    tags: input.tags ?? [],
    lastNudgedAt: null,
    side: input.side ?? null,
    anchorId: input.anchorId ?? null,
    offsetDays: input.offsetDays ?? null,
    version: 1,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  };
  // the goal-sheet fields stay absent until they hold something (keeps stored nodes small)
  if (input.doneCriteria) n.doneCriteria = input.doneCriteria;
  if (input.currentState) {
    n.currentState = input.currentState;
    n.currentStateAt = now;
  }
  if (input.focus) n.focus = true;
  if (input.standing) n.standing = true;
  if (input.links?.length) n.links = cloneLinks(input.links);
  if (input.metrics?.length) n.metrics = cloneMetrics(input.metrics);
  return n;
}

function validateLinks(links: unknown): string | null {
  if (!Array.isArray(links)) return 'links must be an array';
  if (links.length > MAX_LINKS) return `at most ${MAX_LINKS} links`;
  for (const l of links as Partial<NodeLink>[]) {
    if (!l || typeof l !== 'object' || typeof l.href !== 'string' || !l.href.trim()) return 'each link needs an href';
    if (typeof l.title !== 'string') return 'each link needs a title (may be empty)';
    if (l.href.length > 1000 || l.title.length > 200) return 'link is too long';
  }
  return null;
}

function validateMetrics(metrics: unknown): string | null {
  if (!Array.isArray(metrics)) return 'metrics must be an array';
  if (metrics.length > MAX_METRICS) return `at most ${MAX_METRICS} metrics`;
  const numOrNull = (v: unknown) => v === null || (typeof v === 'number' && Number.isFinite(v));
  const ids = new Set<string>();
  for (const m of metrics as Partial<Metric>[]) {
    if (!m || typeof m !== 'object' || typeof m.id !== 'string' || !m.id) return 'each metric needs an id';
    if (ids.has(m.id)) return 'metric ids must be unique';
    ids.add(m.id);
    if (typeof m.name !== 'string' || !m.name.trim()) return 'each metric needs a name';
    if (!numOrNull(m.target) || !numOrNull(m.value)) return 'metric target and value must be numbers or null';
    if (m.unit !== null && typeof m.unit !== 'string') return 'metric unit must be a string or null';
    if (!Array.isArray(m.history) || m.history.length > MAX_METRIC_HISTORY) return `metric history must be an array of at most ${MAX_METRIC_HISTORY} points`;
    for (const h of m.history) if (!h || typeof h.date !== 'string' || typeof h.value !== 'number' || !Number.isFinite(h.value)) return 'metric history points need a date and a number';
  }
  return null;
}

export function validatePatch(patch: NodePatch): string | null {
  for (const key of Object.keys(patch)) {
    if (!(PATCHABLE_FIELDS as readonly string[]).includes(key)) return `unknown field: ${key}`;
  }
  if (patch.progress !== undefined && (patch.progress < 0 || patch.progress > 100 || !Number.isFinite(patch.progress)))
    return 'progress must be 0..100';
  if (patch.priority !== undefined && ![1, 2, 3, 4].includes(patch.priority)) return 'priority must be 1..4';
  if (patch.title !== undefined && typeof patch.title !== 'string') return 'title must be a string';
  if (patch.side !== undefined && patch.side !== null && patch.side !== 'left' && patch.side !== 'right') return "side must be 'left', 'right' or null";
  if (patch.anchorId !== undefined && patch.anchorId !== null && (typeof patch.anchorId !== 'string' || !patch.anchorId))
    return 'anchorId must be a node id or null';
  for (const k of ['doneCriteria', 'currentState'] as const) {
    const v = patch[k];
    if (v === undefined) continue;
    if (typeof v !== 'string') return `${k} must be a string`;
    if (v.length > MAX_SHEET_TEXT) return `${k} is too long (max ${MAX_SHEET_TEXT} characters)`;
  }
  if (patch.currentStateAt !== undefined && patch.currentStateAt !== null && typeof patch.currentStateAt !== 'string') return 'currentStateAt must be a timestamp or null';
  if (patch.focus !== undefined && typeof patch.focus !== 'boolean') return 'focus must be true or false';
  if (patch.standing !== undefined && typeof patch.standing !== 'boolean') return 'standing must be true or false';
  if (patch.links !== undefined) {
    const e = validateLinks(patch.links);
    if (e) return e;
  }
  if (patch.metrics !== undefined) {
    const e = validateMetrics(patch.metrics);
    if (e) return e;
  }
  if (
    patch.offsetDays !== undefined &&
    patch.offsetDays !== null &&
    (!Number.isInteger(patch.offsetDays) || Math.abs(patch.offsetDays) > MAX_OFFSET_DAYS)
  )
    return `offsetDays must be a whole number of days (±${MAX_OFFSET_DAYS}) or null`;
  return null;
}

/**
 * In-memory tree of one project. Pure: apply() mutates only this store.
 * Deleted nodes stay in the map with deletedAt set so they can be restored.
 */
export class TreeStore {
  readonly nodes = new Map<string, TNode>();

  constructor(nodes: Iterable<TNode> = []) {
    for (const n of nodes) this.nodes.set(n.id, { ...n, tags: [...n.tags] });
  }

  get(id: string): TNode | undefined {
    return this.nodes.get(id);
  }

  /** Live (non-deleted) node or undefined. */
  live(id: string): TNode | undefined {
    const n = this.nodes.get(id);
    return n && !n.deletedAt ? n : undefined;
  }

  all(): TNode[] {
    return [...this.nodes.values()].filter((n) => !n.deletedAt);
  }

  root(): TNode | undefined {
    return this.all().find((n) => n.parentId === null);
  }

  children(id: string | null): TNode[] {
    return this.all()
      .filter((n) => n.parentId === id)
      .sort((a, b) => compareRank(a.rank, b.rank));
  }

  /** Live descendants in depth-first, rank order (not including the node itself). */
  descendants(id: string): TNode[] {
    const out: TNode[] = [];
    const walk = (pid: string) => {
      for (const c of this.children(pid)) {
        out.push(c);
        walk(c.id);
      }
    };
    walk(id);
    return out;
  }

  ancestors(id: string): TNode[] {
    const out: TNode[] = [];
    let cur = this.nodes.get(id);
    while (cur && cur.parentId) {
      const p = this.nodes.get(cur.parentId);
      if (!p) break;
      out.push(p);
      cur = p;
    }
    return out;
  }

  path(id: string): string[] {
    return this.ancestors(id)
      .reverse()
      .map((n) => n.title);
  }

  isDescendant(id: string, ancestorId: string): boolean {
    let cur = this.nodes.get(id);
    while (cur && cur.parentId) {
      if (cur.parentId === ancestorId) return true;
      cur = this.nodes.get(cur.parentId);
    }
    return false;
  }

  apply(op: Op, now: string = op.at): ApplyResult {
    switch (op.type) {
      case 'create_node': {
        if (this.nodes.has(op.node.id)) return { ok: false, error: 'invalid', message: 'node id already exists' };
        if (op.node.parentId !== null && !this.live(op.node.parentId))
          return { ok: false, error: 'not_found', message: 'parent not found' };
        const patchErr = validatePatch(stripToPatch(op.node));
        if (patchErr) return { ok: false, error: 'invalid', message: patchErr };
        const n = nodeDefaults(op.node, now);
        const anchorErr = this.anchorError(n.id, n.anchorId ?? null);
        if (anchorErr) return anchorErr;
        this.settleAnchoring(n, op.node);
        this.nodes.set(n.id, n);
        return { ok: true, changed: [n] };
      }
      case 'update_node': {
        const n = this.live(op.nodeId);
        if (!n) return { ok: false, error: 'not_found', message: 'node not found' };
        if (op.baseVersion !== undefined && op.baseVersion !== n.version)
          return { ok: false, error: 'version_conflict', message: `expected version ${op.baseVersion}, have ${n.version}`, current: n };
        const err = validatePatch(op.patch);
        if (err) return { ok: false, error: 'invalid', message: err };
        if (op.patch.anchorId !== undefined) {
          const anchorErr = this.anchorError(n.id, op.patch.anchorId);
          if (anchorErr) return anchorErr;
        }
        const next: TNode = { ...n, ...op.patch, version: n.version + 1, updatedAt: now };
        if (op.patch.tags) next.tags = [...op.patch.tags];
        if (op.patch.links) next.links = cloneLinks(op.patch.links);
        if (op.patch.metrics) next.metrics = cloneMetrics(op.patch.metrics);
        if (op.patch.status === 'done' && n.status !== 'done') next.progress = 100;
        // 现状 carries the time it was written, unless the op restores an older one (undo)
        if (op.patch.currentState !== undefined && op.patch.currentStateAt === undefined && op.patch.currentState !== (n.currentState ?? '')) next.currentStateAt = now;
        this.settleAnchoring(next, op.patch);
        this.nodes.set(n.id, next);
        const changed = [next];
        // its own date moved: everything pinned to it moves by the same number of days
        if (n.dueDate && next.dueDate && n.dueDate !== next.dueDate) {
          changed.push(...this.shiftAnchored(n.id, daysBetween(n.dueDate, next.dueDate), now));
        }
        return { ok: true, changed };
      }
      case 'move_node': {
        const n = this.live(op.nodeId);
        if (!n) return { ok: false, error: 'not_found', message: 'node not found' };
        if (n.parentId === null) return { ok: false, error: 'invalid', message: 'cannot move the root node' };
        if (op.baseVersion !== undefined && op.baseVersion !== n.version)
          return { ok: false, error: 'version_conflict', message: `expected version ${op.baseVersion}, have ${n.version}`, current: n };
        if (!this.live(op.parentId)) return { ok: false, error: 'not_found', message: 'new parent not found' };
        if (op.parentId === n.id || this.isDescendant(op.parentId, n.id))
          return { ok: false, error: 'cycle', message: 'cannot move a node under itself' };
        const next: TNode = { ...n, parentId: op.parentId, rank: op.rank, version: n.version + 1, updatedAt: now };
        this.nodes.set(n.id, next);
        return { ok: true, changed: [next] };
      }
      case 'delete_node': {
        const n = this.live(op.nodeId);
        if (!n) return { ok: false, error: 'not_found', message: 'node not found' };
        if (n.parentId === null) return { ok: false, error: 'invalid', message: 'cannot delete the root node' };
        const changed: TNode[] = [];
        for (const d of [n, ...this.descendants(n.id)]) {
          const next: TNode = { ...d, deletedAt: now, version: d.version + 1, updatedAt: now };
          this.nodes.set(d.id, next);
          changed.push(next);
        }
        return { ok: true, changed };
      }
      case 'restore_node': {
        const n = this.nodes.get(op.nodeId);
        if (!n) return { ok: false, error: 'not_found', message: 'node not found' };
        if (!n.deletedAt) return { ok: false, error: 'invalid', message: 'node is not deleted' };
        if (n.parentId !== null && !this.live(n.parentId))
          return { ok: false, error: 'invalid', message: 'parent is deleted; restore it first' };
        const stamp = n.deletedAt;
        const changed: TNode[] = [];
        const restore = (id: string) => {
          const cur = this.nodes.get(id)!;
          const next: TNode = { ...cur, deletedAt: null, version: cur.version + 1, updatedAt: now };
          this.nodes.set(id, next);
          changed.push(next);
          for (const c of this.nodes.values()) {
            if (c.parentId === id && c.deletedAt === stamp) restore(c.id);
          }
        };
        restore(n.id);
        return { ok: true, changed };
      }
    }
  }

  /* ---------- relative scheduling ---------- */

  /**
   * Can `nodeId` be pinned to `anchorId`? The anchor must exist (a deleted one is allowed: the link comes back
   * when it is restored) and following anchors from it must never lead back to the node.
   */
  private anchorError(nodeId: string, anchorId: string | null): ApplyResult | null {
    if (anchorId === null) return null;
    if (anchorId === nodeId) return { ok: false, error: 'cycle', message: 'a node cannot follow its own date' };
    if (!this.nodes.has(anchorId)) return { ok: false, error: 'not_found', message: 'anchor node not found' };
    const seen = new Set<string>();
    let cur: string | null | undefined = anchorId;
    while (cur && !seen.has(cur)) {
      if (cur === nodeId) return { ok: false, error: 'cycle', message: 'anchors would form a loop' };
      seen.add(cur);
      cur = this.nodes.get(cur)?.anchorId;
    }
    return null;
  }

  /**
   * Make a node's anchor fields consistent after `patch` was merged into it (mutates `next`):
   * - unpinned → offsetDays cleared
   * - offsetDays given → dates follow the anchor (duration kept)
   * - pinned, or own dueDate edited → offsetDays recomputed from the dates
   */
  private settleAnchoring(next: TNode, patch: NodePatch): void {
    if (!next.anchorId) {
      next.anchorId = null;
      next.offsetDays = null;
      return;
    }
    const anchorDue = this.nodes.get(next.anchorId)?.dueDate ?? null;
    if (patch.offsetDays !== undefined && patch.offsetDays !== null && patch.dueDate === undefined) {
      if (!anchorDue) return; // nothing to measure from yet; keep the offset for when the anchor gets a date
      const due = addDays(anchorDue, -patch.offsetDays);
      if (next.dueDate && next.startDate && patch.startDate === undefined) {
        next.startDate = addDays(next.startDate, daysBetween(next.dueDate, due));
      } else if (next.startDate && next.startDate > due && patch.startDate === undefined) {
        next.startDate = due;
      }
      next.dueDate = due;
      return;
    }
    if (patch.anchorId !== undefined || patch.dueDate !== undefined || patch.offsetDays === null) {
      next.offsetDays = anchorDue && next.dueDate ? daysBetween(next.dueDate, anchorDue) : null;
    }
  }

  /**
   * Move every live node pinned (directly or through a chain) to `anchorId` by `delta` days.
   * Their D-n stays the same. Each node moves once even if the chain branches.
   */
  private shiftAnchored(anchorId: string, delta: number, now: string): TNode[] {
    const changed: TNode[] = [];
    const seen = new Set<string>([anchorId]);
    const queue = [anchorId];
    while (queue.length) {
      const from = queue.shift()!;
      for (const d of this.all()) {
        if (d.anchorId !== from || seen.has(d.id)) continue;
        seen.add(d.id);
        const next: TNode = {
          ...d,
          dueDate: d.dueDate ? addDays(d.dueDate, delta) : d.dueDate,
          startDate: d.startDate ? addDays(d.startDate, delta) : d.startDate,
          version: d.version + 1,
          updatedAt: now,
        };
        this.nodes.set(d.id, next);
        changed.push(next);
        queue.push(d.id);
      }
    }
    return changed;
  }

  /**
   * Build the op that undoes `op`, given the store state BEFORE `op` is applied.
   * Returns null when the op cannot be inverted (e.g. target missing).
   */
  inverseOf(op: Op): Op | null {
    const base = { opId: op.opId + ':undo', clientId: op.clientId, projectId: op.projectId, actor: op.actor, at: op.at };
    switch (op.type) {
      case 'create_node':
        return { ...base, type: 'delete_node', nodeId: op.node.id };
      case 'update_node': {
        const n = this.live(op.nodeId);
        if (!n) return null;
        const patch: NodePatch = {};
        for (const k of Object.keys(op.patch) as (keyof NodePatch)[]) {
          const cur = n[k];
          (patch as Record<string, unknown>)[k] = cur === undefined ? OPTIONAL_FIELD_DEFAULTS[k] : cur;
        }
        if (op.patch.status === 'done' && n.status !== 'done') patch.progress = n.progress;
        if (op.patch.currentState !== undefined) patch.currentStateAt = n.currentStateAt ?? null;
        // pinning / changing D-n can move the node's own dates; put them back too
        if (op.patch.anchorId !== undefined || op.patch.offsetDays !== undefined) {
          patch.anchorId = n.anchorId ?? null;
          patch.offsetDays = n.offsetDays ?? null;
          patch.dueDate = n.dueDate;
          patch.startDate = n.startDate;
        }
        return { ...base, type: 'update_node', nodeId: op.nodeId, patch };
      }
      case 'move_node': {
        const n = this.live(op.nodeId);
        if (!n || n.parentId === null) return null;
        return { ...base, type: 'move_node', nodeId: op.nodeId, parentId: n.parentId, rank: n.rank };
      }
      case 'delete_node':
        return { ...base, type: 'restore_node', nodeId: op.nodeId };
      case 'restore_node':
        return { ...base, type: 'delete_node', nodeId: op.nodeId };
    }
  }
}

/** Count of live nodes pinned to `anchorId` directly. */
export function anchoredTo(store: TreeStore, anchorId: string): TNode[] {
  return store.all().filter((n) => n.anchorId === anchorId);
}

function stripToPatch(input: NewNodeInput): NodePatch {
  const p: NodePatch = {};
  for (const k of PATCHABLE_FIELDS) {
    const v = (input as unknown as Record<string, unknown>)[k];
    if (v !== undefined) (p as Record<string, unknown>)[k] = v;
  }
  return p;
}
