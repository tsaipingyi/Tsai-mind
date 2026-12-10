/**
 * Inbox: small edit requests that Claude (from any session) drops next to the plans as one document
 * each (`inbox/<id>`). The app applies them through the same rules as its own Claude tools — key
 * fields become 待确认 changes — and writes the outcome back on the request. A request never needs
 * the full project document, so it stays a few hundred bytes.
 *
 * This module only turns one requested op into something the caller can execute (a core `Op`, a
 * comment, …); executing, logging and persisting are the caller's job (the in-page server, or
 * scripts/cloud-edit.mjs against a project document).
 */
import type { Actor, Contact, ISODate, ISOTime, NodeComment, NodeKind, NodePatch, NodeStatus, Op, TNode } from './types.js';
import { NODE_KINDS, NODE_STATUSES, PATCHABLE_FIELDS } from './types.js';
import type { TreeStore } from './store.js';
import { rankBetween } from './rank.js';
import { newComment } from './comments.js';
import { recordMetric } from './metrics.js';
import { MAX_LINKS } from './store.js';

export type InboxOp =
  | {
      op: 'create_node';
      /** parent node; or give projectId to add under that project's root */
      parentId?: string;
      projectId?: string;
      title: string;
      kind?: NodeKind;
      status?: NodeStatus;
      /** contact id, or null for the owner; `owner` takes a contact's name instead */
      ownerId?: string | null;
      owner?: string;
      startDate?: ISODate | null;
      dueDate?: ISODate | null;
      priority?: 1 | 2 | 3 | 4;
      estimateHours?: number | null;
      tags?: string[];
      description?: string;
      doneCriteria?: string;
      currentState?: string;
      focus?: boolean;
      standing?: boolean;
      afterId?: string;
      /** a name for the new node that later ops of the same request can use as "$name" */
      ref?: string;
    }
  | { op: 'update_node'; nodeId: string; patch: Record<string, unknown>; version?: number; reason?: string }
  | { op: 'move_node'; nodeId: string; parentId: string; afterId?: string }
  | { op: 'delete_node'; nodeId: string; reason?: string }
  | { op: 'comment'; nodeId: string; body: string; needsReply?: boolean }
  | { op: 'reply'; commentId: string; body: string }
  | { op: 'resolve'; commentId: string }
  | { op: 'metric'; nodeId: string; name: string; value?: number | null; unit?: string | null; target?: number | null; date?: ISODate }
  | { op: 'link'; nodeId: string; title?: string; href: string }
  | { op: 'create_project'; name: string; outline?: string; ref?: string };

export type InboxStatus = 'queued' | 'applied' | 'partial' | 'failed';

export interface InboxResult {
  index: number;
  ok: boolean;
  /** applied = in effect; pending = waiting for the owner in 待确认; error = not done */
  status: 'applied' | 'pending' | 'error';
  nodeId?: string;
  projectId?: string;
  commentId?: string;
  changeIds?: string[];
  message?: string;
}

/** One `inbox/<id>` document. Claude writes id / from / note / ops / createdAt; the app fills the rest. */
export interface InboxRequest {
  id: string;
  /** who is asking, e.g. "claude", "claude-code", "routine:morning" */
  from: string;
  /** one line for the owner: why these edits */
  note?: string;
  ops: InboxOp[];
  createdAt: ISOTime;
  status?: InboxStatus;
  appliedAt?: ISOTime;
  results?: InboxResult[];
  updatedAt: ISOTime;
}

export const MAX_INBOX_OPS = 100;

export interface Located {
  projectId: string;
  store: TreeStore;
  node: TNode;
}

export interface InboxContext {
  /** a live node by id, in whichever project holds it */
  locate(nodeId: string): Located | null;
  /** the root node of a project */
  projectRoot(projectId: string): Located | null;
  findComment(commentId: string): { projectId: string; comment: NodeComment } | null;
  contacts: Contact[];
  /** "$name" → id, filled as create ops are planned */
  refs: Map<string, string>;
  /** deterministic ids so that applying the same request twice changes nothing the second time */
  requestId: string;
  now: ISOTime;
  today: ISODate;
  actor: Actor;
  clientId: string;
}

export type InboxAction =
  | { kind: 'op'; projectId: string; op: Op; reason?: string }
  | { kind: 'comment'; projectId: string; comment: NodeComment }
  | { kind: 'resolve'; projectId: string; commentId: string }
  | { kind: 'create_project'; name: string; outline?: string; ref?: string }
  | { kind: 'error'; message: string };

const SNAKE_TO_CAMEL: Record<string, keyof NodePatch> = {
  due_date: 'dueDate',
  start_date: 'startDate',
  owner_id: 'ownerId',
  estimate_hours: 'estimateHours',
  progress_mode: 'progressMode',
  date_mode: 'dateMode',
  anchor_id: 'anchorId',
  offset_days: 'offsetDays',
  done_criteria: 'doneCriteria',
  current_state: 'currentState',
};

/** Accept snake_case keys (the MCP tool spelling) next to the stored camelCase ones. */
export function normalizeNodePatch(patch: Record<string, unknown>): NodePatch {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(patch ?? {})) out[SNAKE_TO_CAMEL[k] ?? k] = v;
  return out as NodePatch;
}

const err = (message: string): InboxAction => ({ kind: 'error', message });

function rankAfter(store: TreeStore, parentId: string, afterId: string | undefined, excludeId?: string): string | null {
  const siblings = store.children(parentId).filter((s) => s.id !== excludeId);
  if (afterId) {
    const i = siblings.findIndex((s) => s.id === afterId);
    if (i < 0) return null;
    return rankBetween(siblings[i]!.rank, siblings[i + 1]?.rank ?? null);
  }
  return rankBetween(siblings.length ? siblings[siblings.length - 1]!.rank : null, null);
}

/** Turn one requested op into an executable action. `index` is the op's position in the request. */
export function planInboxOp(raw: InboxOp, index: number, ctx: InboxContext): InboxAction {
  const o = raw as InboxOp & Record<string, unknown>;
  if (!o || typeof o !== 'object' || typeof o.op !== 'string') return err('each op needs an "op" name');
  const id = (v: unknown): string | null => {
    if (typeof v !== 'string' || !v) return null;
    if (v.startsWith('$')) return ctx.refs.get(v.slice(1)) ?? null;
    return v;
  };
  const base = (projectId: string): Pick<Op, 'opId' | 'clientId' | 'projectId' | 'actor' | 'at'> => ({ opId: `inbox:${ctx.requestId}:${index}`, clientId: ctx.clientId, projectId, actor: ctx.actor, at: ctx.now });
  const node = (v: unknown): Located | null => {
    const nid = id(v);
    return nid ? ctx.locate(nid) : null;
  };

  switch (o.op) {
    case 'create_node': {
      const parent = o.parentId !== undefined ? node(o.parentId) : typeof o.projectId === 'string' ? ctx.projectRoot(id(o.projectId) ?? '') : null;
      if (!parent) return err('create_node: parent not found (give parentId, or projectId for the project root)');
      const title = String(o.title ?? '').trim();
      if (!title) return err('create_node: title is required');
      const kind = o.kind && (NODE_KINDS as readonly string[]).includes(o.kind) ? o.kind : 'task';
      let ownerId: string | null = parent.node.ownerId;
      if (o.ownerId !== undefined) ownerId = o.ownerId === null ? null : String(o.ownerId);
      else if (typeof o.owner === 'string' && o.owner.trim()) {
        const name = o.owner.trim();
        if (name === '我' || name.toLowerCase() === 'me') ownerId = null;
        else {
          const c = ctx.contacts.find((x) => !x.archivedAt && x.name === name);
          if (!c) return err(`create_node: no contact named "${name}"`);
          ownerId = c.id;
        }
      }
      const rank = rankAfter(parent.store, parent.node.id, id(o.afterId) ?? undefined);
      if (rank === null) return err('create_node: afterId is not a child of the parent');
      const newId = `${ctx.requestId}-n${index}`;
      const priority = [1, 2, 3, 4].includes(Number(o.priority)) ? (Number(o.priority) as 1 | 2 | 3 | 4) : 3;
      const status = o.status && (NODE_STATUSES as readonly string[]).includes(o.status) ? o.status : undefined;
      if (typeof o.ref === 'string' && o.ref) ctx.refs.set(o.ref.replace(/^\$/, ''), newId);
      return {
        kind: 'op',
        projectId: parent.projectId,
        op: {
          ...base(parent.projectId),
          type: 'create_node',
          node: {
            id: newId,
            projectId: parent.projectId,
            parentId: parent.node.id,
            rank,
            title,
            kind,
            ownerId,
            ...(status ? { status } : {}),
            startDate: o.startDate ?? null,
            dueDate: o.dueDate ?? null,
            estimateHours: typeof o.estimateHours === 'number' ? o.estimateHours : null,
            priority,
            ...(Array.isArray(o.tags) ? { tags: o.tags.map(String) } : {}),
            description: typeof o.description === 'string' ? o.description : '',
            ...(typeof o.doneCriteria === 'string' && o.doneCriteria ? { doneCriteria: o.doneCriteria } : {}),
            ...(typeof o.currentState === 'string' && o.currentState ? { currentState: o.currentState } : {}),
            ...(o.focus === true ? { focus: true } : {}),
            ...(o.standing === true ? { standing: true } : {}),
          },
        },
      };
    }
    case 'update_node': {
      const t = node(o.nodeId);
      if (!t) return err('update_node: node not found');
      const patch = normalizeNodePatch((o.patch ?? {}) as Record<string, unknown>);
      const keys = Object.keys(patch);
      if (!keys.length) return err('update_node: patch is empty');
      const unknown = keys.filter((k) => !(PATCHABLE_FIELDS as readonly string[]).includes(k));
      if (unknown.length) return err(`update_node: unknown field ${unknown.join(', ')}`);
      if (typeof patch.anchorId === 'string') patch.anchorId = id(patch.anchorId);
      return { kind: 'op', projectId: t.projectId, op: { ...base(t.projectId), type: 'update_node', nodeId: t.node.id, patch, ...(typeof o.version === 'number' ? { baseVersion: o.version } : {}) }, reason: typeof o.reason === 'string' ? o.reason : undefined };
    }
    case 'move_node': {
      const t = node(o.nodeId);
      const p = node(o.parentId);
      if (!t || !p) return err('move_node: node or new parent not found');
      if (t.projectId !== p.projectId) return err('move_node: a node cannot move to another project');
      const rank = rankAfter(p.store, p.node.id, id(o.afterId) ?? undefined, t.node.id);
      if (rank === null) return err('move_node: afterId is not a child of the new parent');
      return { kind: 'op', projectId: t.projectId, op: { ...base(t.projectId), type: 'move_node', nodeId: t.node.id, parentId: p.node.id, rank } };
    }
    case 'delete_node': {
      const t = node(o.nodeId);
      if (!t) return err('delete_node: node not found');
      return { kind: 'op', projectId: t.projectId, op: { ...base(t.projectId), type: 'delete_node', nodeId: t.node.id }, reason: typeof o.reason === 'string' ? o.reason : undefined };
    }
    case 'comment': {
      const t = node(o.nodeId);
      if (!t) return err('comment: node not found');
      try {
        return { kind: 'comment', projectId: t.projectId, comment: newComment({ id: `${ctx.requestId}-c${index}`, nodeId: t.node.id, author: ctx.actor, body: String(o.body ?? ''), needsReply: o.needsReply === true }, ctx.now) };
      } catch (e) {
        return err(`comment: ${(e as Error).message}`);
      }
    }
    case 'reply': {
      const c = ctx.findComment(id(o.commentId) ?? '');
      if (!c) return err('reply: comment not found');
      try {
        return { kind: 'comment', projectId: c.projectId, comment: newComment({ id: `${ctx.requestId}-c${index}`, nodeId: c.comment.nodeId, author: ctx.actor, body: String(o.body ?? ''), replyTo: c.comment.id }, ctx.now) };
      } catch (e) {
        return err(`reply: ${(e as Error).message}`);
      }
    }
    case 'resolve': {
      const c = ctx.findComment(id(o.commentId) ?? '');
      if (!c) return err('resolve: comment not found');
      return { kind: 'resolve', projectId: c.projectId, commentId: c.comment.id };
    }
    case 'metric': {
      const t = node(o.nodeId);
      if (!t) return err('metric: node not found');
      try {
        const metrics = recordMetric(t.node.metrics, { name: String(o.name ?? ''), ...(o.value !== undefined ? { value: o.value as number | null } : {}), ...(o.unit !== undefined ? { unit: o.unit as string | null } : {}), ...(o.target !== undefined ? { target: o.target as number | null } : {}), ...(typeof o.date === 'string' ? { date: o.date } : {}) }, { now: ctx.now, today: ctx.today, newId: () => `${ctx.requestId}-m${index}` });
        return { kind: 'op', projectId: t.projectId, op: { ...base(t.projectId), type: 'update_node', nodeId: t.node.id, patch: { metrics } } };
      } catch (e) {
        return err(`metric: ${(e as Error).message}`);
      }
    }
    case 'link': {
      const t = node(o.nodeId);
      if (!t) return err('link: node not found');
      const href = String(o.href ?? '').trim();
      if (!href) return err('link: href is required');
      const links = [...(t.node.links ?? [])];
      const title = typeof o.title === 'string' ? o.title.trim() : '';
      const i = links.findIndex((l) => l.href === href);
      if (i >= 0) links[i] = { title: title || links[i]!.title, href };
      else {
        if (links.length >= MAX_LINKS) return err(`link: at most ${MAX_LINKS} links on one node`);
        links.push({ title, href });
      }
      return { kind: 'op', projectId: t.projectId, op: { ...base(t.projectId), type: 'update_node', nodeId: t.node.id, patch: { links } } };
    }
    case 'create_project': {
      const name = String(o.name ?? '').trim();
      if (!name) return err('create_project: name is required');
      return { kind: 'create_project', name, ...(typeof o.outline === 'string' ? { outline: o.outline } : {}), ...(typeof o.ref === 'string' && o.ref ? { ref: o.ref.replace(/^\$/, '') } : {}) };
    }
    default:
      return err(`unknown op "${String((o as { op: unknown }).op)}"`);
  }
}

/** Overall status of a request from its per-op results. */
export function inboxStatus(results: InboxResult[]): InboxStatus {
  if (!results.length) return 'failed';
  const failed = results.filter((r) => !r.ok).length;
  return failed === 0 ? 'applied' : failed === results.length ? 'failed' : 'partial';
}
