export type NodeKind = 'goal' | 'task' | 'milestone' | 'note';
export type NodeStatus = 'todo' | 'in_progress' | 'blocked' | 'waiting' | 'done';
export type RollupMode = 'auto' | 'manual';
/** Which side of the root a top-level branch is drawn on in the mind map; null = decided automatically. */
export type NodeSide = 'left' | 'right';
export type Actor = 'user' | 'claude' | 'system';

/** ISO date string, YYYY-MM-DD. */
export type ISODate = string;
/** ISO timestamp string. */
export type ISOTime = string;

/** A deliverable, or the place where the work lives: an https URL or a local folder / file path. */
export interface NodeLink {
  title: string;
  href: string;
}

/** One KPI tracked on a node. `history` keeps one point per day, oldest first. */
export interface Metric {
  id: string;
  name: string;
  unit: string | null;
  target: number | null;
  value: number | null;
  updatedAt: ISOTime | null;
  history: { date: ISODate; value: number }[];
}

export interface TNode {
  id: string;
  projectId: string;
  parentId: string | null;
  rank: string;
  title: string;
  description: string;
  kind: NodeKind;
  /** Contact id, or null meaning "me". */
  ownerId: string | null;
  status: NodeStatus;
  progress: number;
  progressMode: RollupMode;
  startDate: ISODate | null;
  dueDate: ISODate | null;
  dateMode: RollupMode;
  estimateHours: number | null;
  priority: 1 | 2 | 3 | 4;
  tags: string[];
  lastNudgedAt: ISOTime | null;
  /** mind-map side for a direct child of the root (ignored elsewhere); null/absent = automatic */
  side?: NodeSide | null;
  /**
   * Relative scheduling: this node's dates follow another node's dueDate (usually a launch milestone).
   * When the anchor's dueDate moves by N days, this node moves by N days too (see TreeStore.apply).
   * null/absent = fixed dates.
   */
  anchorId?: string | null;
  /** Days BEFORE the anchor's dueDate (D-n): dueDate = anchor.dueDate − offsetDays. Negative = after. null when unanchored. */
  offsetDays?: number | null;
  /** 完成标准: what must be true before this node counts as done. Plain text, one criterion per line. */
  doneCriteria?: string;
  /** 现状: where things stand right now. Rewritten as it changes (the activity log keeps the trail). */
  currentState?: string;
  /** When currentState was last written; stamped by TreeStore.apply. */
  currentStateAt?: ISOTime | null;
  /** 现在该做: flagged (by the owner, Claude or an automation) as the thing to act on now. */
  focus?: boolean;
  /** 常驻目标: an ongoing responsibility that never completes; not rolled up into its parent. */
  standing?: boolean;
  /** 成果物: deliverables and where the work lives. */
  links?: NodeLink[];
  /** 指标 (KPI) tracked on this node. */
  metrics?: Metric[];
  version: number;
  createdAt: ISOTime;
  updatedAt: ISOTime;
  deletedAt: ISOTime | null;
}

export const NODE_STATUSES: readonly NodeStatus[] = ['todo', 'in_progress', 'blocked', 'waiting', 'done'];
export const NODE_KINDS: readonly NodeKind[] = ['goal', 'task', 'milestone', 'note'];

export interface Contact {
  id: string;
  name: string;
  company: string | null;
  email: string | null;
  phone: string | null;
  notes: string | null;
  /** free label used to group people: 客户 / 代理商 / 同事 / 供应商 … */
  group?: string | null;
  archivedAt: ISOTime | null;
}

export interface Project {
  id: string;
  name: string;
  rootNodeId: string;
  createdAt: ISOTime;
  archivedAt: ISOTime | null;
}

export interface Dependency {
  fromNode: string;
  toNode: string;
}

export type ChangeSource = 'claude' | 'batch';
export type ChangeStatus = 'pending' | 'approved' | 'rejected' | 'expired';

export interface Change {
  id: string;
  nodeId: string;
  /** Field name, or the pseudo-fields "delete" / "status". */
  field: string;
  oldValue: unknown;
  newValue: unknown;
  reason: string | null;
  source: ChangeSource;
  batchId: string | null;
  status: ChangeStatus;
  decidedAt: ISOTime | null;
  createdAt: ISOTime;
  expiresAt: ISOTime;
}

/** Fields a client may set directly on a node. */
export type NodePatch = Partial<
  Pick<
    TNode,
    | 'title'
    | 'description'
    | 'kind'
    | 'ownerId'
    | 'status'
    | 'progress'
    | 'progressMode'
    | 'startDate'
    | 'dueDate'
    | 'dateMode'
    | 'estimateHours'
    | 'priority'
    | 'tags'
    | 'lastNudgedAt'
    | 'side'
    | 'anchorId'
    | 'offsetDays'
    | 'doneCriteria'
    | 'currentState'
    | 'currentStateAt'
    | 'focus'
    | 'standing'
    | 'links'
    | 'metrics'
  >
>;

export const PATCHABLE_FIELDS: readonly (keyof NodePatch)[] = [
  'title',
  'description',
  'kind',
  'ownerId',
  'status',
  'progress',
  'progressMode',
  'startDate',
  'dueDate',
  'dateMode',
  'estimateHours',
  'priority',
  'tags',
  'lastNudgedAt',
  'side',
  'anchorId',
  'offsetDays',
  'doneCriteria',
  'currentState',
  'currentStateAt',
  'focus',
  'standing',
  'links',
  'metrics',
];

/** Input for creating a node. Missing fields get defaults. */
export interface NewNodeInput {
  id: string;
  projectId: string;
  parentId: string | null;
  rank: string;
  title: string;
  description?: string;
  kind?: NodeKind;
  ownerId?: string | null;
  status?: NodeStatus;
  progress?: number;
  progressMode?: RollupMode;
  startDate?: ISODate | null;
  dueDate?: ISODate | null;
  dateMode?: RollupMode;
  estimateHours?: number | null;
  priority?: 1 | 2 | 3 | 4;
  tags?: string[];
  side?: NodeSide | null;
  anchorId?: string | null;
  offsetDays?: number | null;
  doneCriteria?: string;
  currentState?: string;
  focus?: boolean;
  standing?: boolean;
  links?: NodeLink[];
  metrics?: Metric[];
}

interface OpBase {
  opId: string;
  clientId: string;
  projectId: string;
  actor: Actor;
  /** ISO timestamp set by the client; the server records its own receivedAt. */
  at: ISOTime;
}

export type Op = OpBase &
  (
    | { type: 'create_node'; node: NewNodeInput }
    | { type: 'update_node'; nodeId: string; patch: NodePatch; baseVersion?: number }
    | { type: 'move_node'; nodeId: string; parentId: string; rank: string; baseVersion?: number }
    | { type: 'delete_node'; nodeId: string }
    | { type: 'restore_node'; nodeId: string }
  );

export type OpType = Op['type'];

export interface ServerOp {
  serverSeq: number;
  op: Op;
}

// ---- comments: the two-way inbox between the owner and Claude ----

export type CommentAuthor = 'user' | 'claude' | 'system';

export interface NodeComment {
  id: string;
  nodeId: string;
  author: CommentAuthor;
  body: string;
  /** The author is waiting for the other side to answer; open until resolvedAt is set. */
  needsReply: boolean;
  /** The comment this one answers. */
  replyTo: string | null;
  resolvedAt: ISOTime | null;
  createdAt: ISOTime;
}

// ---- library: confirmed knowledge and meeting minutes (one document per entry) ----

export type LibraryType = 'knowledge' | 'minutes';
export const LIBRARY_TYPES: readonly LibraryType[] = ['knowledge', 'minutes'];

export interface LibraryEntry {
  id: string;
  type: LibraryType;
  title: string;
  /** Markdown / plain text. */
  body: string;
  /** minutes: the meeting day; knowledge: the day it was confirmed (optional). */
  date: ISODate | null;
  tags: string[];
  /** minutes: who attended, free text. */
  people: string;
  /** The goal this entry belongs to, when it belongs to one. */
  nodeId: string | null;
  projectId: string | null;
  source: 'user' | 'claude';
  createdAt: ISOTime;
  updatedAt: ISOTime;
}
