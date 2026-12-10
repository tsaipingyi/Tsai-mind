/**
 * Digests: small, read-only summaries of the plans, written next to the full documents so that a
 * Claude session can get the whole picture (or one project's context) without downloading every
 * project document with its history. They are derived data: the full documents stay the source of
 * truth, and a digest is rebuilt whenever what it describes changes.
 *
 *   digest/now          what matters right now across all projects
 *   digest/<projectId>  one project: outline with ids, goal sheets, comments, pending changes
 */
import type { Change, Contact, Dependency, ISODate, ISOTime, LibraryEntry, NodeComment, NodeKind, NodeLink, NodeStatus, Project, TNode } from './types.js';
import type { TreeStore } from './store.js';
import { computeRollup, type Derived } from './rollup.js';
import { serializeOutline } from './outline.js';
import { waitingFor } from './comments.js';
import { addDays } from './dates.js';

export const DIGEST_VERSION = 1;

export interface DigestSource {
  project: Project;
  store: TreeStore;
  deps: Dependency[];
  /** changes of this project (any status) */
  changes: Change[];
  comments: NodeComment[];
}

export interface SheetDigest {
  id: string;
  title: string;
  /** ancestor titles, root first */
  path: string[];
  kind: NodeKind;
  status: NodeStatus;
  dueDate: ISODate | null;
  focus?: true;
  standing?: true;
  description?: string;
  doneCriteria?: string;
  currentState?: string;
  currentStateAt?: ISOTime | null;
  links?: NodeLink[];
  metrics?: { name: string; value: number | null; target: number | null; unit: string | null; updatedAt: ISOTime | null }[];
}

export interface CommentDigest {
  id: string;
  nodeId: string;
  nodeTitle: string;
  author: string;
  body: string;
  needsReply: boolean;
  replyTo: string | null;
  resolvedAt: ISOTime | null;
  createdAt: ISOTime;
}

export interface PendingDigest {
  id: string;
  nodeId: string;
  nodeTitle: string;
  field: string;
  oldValue: unknown;
  newValue: unknown;
  reason: string | null;
}

export interface ProjectDigest {
  kind: 'project-digest';
  v: number;
  project: { id: string; name: string; rootNodeId: string; archivedAt: ISOTime | null };
  /** indented outline, one node per line: [★] [∞] [◆|§] title [id] @owner dates status progress% */
  outline: string;
  /** nodes that carry a description, 完成标准, 现状, links or metrics */
  sheets: SheetDigest[];
  /** every open question plus the most recent comments */
  comments: CommentDigest[];
  pending: PendingDigest[];
  /** hash of everything above; equal hashes mean nothing a reader cares about changed */
  hash: string;
  generatedAt: ISOTime;
  updatedAt: ISOTime;
}

export interface NowItem {
  id: string;
  title: string;
  projectId: string;
  projectName: string;
  /** ancestor titles below the root, joined with " / " */
  path: string;
  dueDate: ISODate | null;
  status: NodeStatus;
  priority: number;
  owner: string;
}

export interface NowQuestion {
  commentId: string;
  nodeId: string;
  nodeTitle: string;
  projectId: string;
  projectName: string;
  author: string;
  body: string;
  createdAt: ISOTime;
}

export interface NowDigest {
  kind: 'now-digest';
  v: number;
  /** the day the digest was built for; compare due dates with the real current date when reading */
  today: ISODate;
  projects: { id: string; name: string; nodes: number; open: number; overdue: number; focus: number; digest: string }[];
  /** 现在该做 */
  focus: NowItem[];
  /** questions Claude asked that the owner has not answered */
  waitingForOwner: NowQuestion[];
  /** requests the owner left for Claude */
  waitingForClaude: NowQuestion[];
  /** Claude's key-field edits awaiting the owner's decision */
  pending: (PendingDigest & { projectId: string; projectName: string })[];
  /** open leaf tasks that are overdue or due within the next 14 days, earliest first */
  due: NowItem[];
  /** 常驻目标 */
  standing: { id: string; title: string; projectId: string; projectName: string; openChildren: number }[];
  metrics: { nodeId: string; nodeTitle: string; projectId: string; projectName: string; name: string; value: number | null; target: number | null; unit: string | null; updatedAt: ISOTime | null }[];
  library: { knowledge: number; minutes: number; recent: { id: string; type: string; title: string; date: ISODate | null; updatedAt: ISOTime }[] };
  /** where the read / write instructions live */
  guide: string;
  hash: string;
  generatedAt: ISOTime;
  updatedAt: ISOTime;
}

/** cyrb53: a small, stable, non-cryptographic string hash. */
export function digestHash(s: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/** Byte length of a string once encoded as UTF-8 (what the document store counts). */
export function utf8Bytes(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

function hasSheet(n: TNode): boolean {
  return !!(n.description?.trim() || n.doneCriteria?.trim() || n.currentState?.trim() || n.links?.length || n.metrics?.length);
}

function sheetOf(n: TNode, d: Derived | undefined, path: string[], descMax: number): SheetDigest {
  const s: SheetDigest = { id: n.id, title: n.title, path, kind: n.kind, status: d?.status ?? n.status, dueDate: d?.dueDate ?? n.dueDate };
  if (n.focus) s.focus = true;
  if (n.standing) s.standing = true;
  if (n.description?.trim() && descMax > 0) s.description = clip(n.description.trim(), descMax);
  if (n.doneCriteria?.trim()) s.doneCriteria = n.doneCriteria.trim();
  if (n.currentState?.trim()) {
    s.currentState = n.currentState.trim();
    s.currentStateAt = n.currentStateAt ?? null;
  }
  if (n.links?.length) s.links = n.links.map((l) => ({ title: l.title, href: l.href }));
  if (n.metrics?.length) s.metrics = n.metrics.map((m) => ({ name: m.name, value: m.value, target: m.target, unit: m.unit, updatedAt: m.updatedAt }));
  return s;
}

function commentDigest(c: NodeComment, store: TreeStore): CommentDigest {
  return { id: c.id, nodeId: c.nodeId, nodeTitle: store.get(c.nodeId)?.title ?? '', author: c.author, body: c.body, needsReply: c.needsReply, replyTo: c.replyTo, resolvedAt: c.resolvedAt, createdAt: c.createdAt };
}

function pendingDigest(c: Change, store: TreeStore): PendingDigest {
  return { id: c.id, nodeId: c.nodeId, nodeTitle: store.get(c.nodeId)?.title ?? '', field: c.field, oldValue: c.oldValue, newValue: c.newValue, reason: c.reason };
}

export interface ProjectDigestOptions {
  contacts: Contact[];
  year: number;
  now: ISOTime;
  /** upper bound for the serialized digest (default 160 KiB); long descriptions are shortened to fit */
  maxBytes?: number;
  /** how many recent comments to carry besides the open questions (default 30) */
  recentComments?: number;
}

export function buildProjectDigest(src: DigestSource, opts: ProjectDigestOptions): ProjectDigest {
  const { store, project } = src;
  const derived = computeRollup(store);
  const deps = new Map<string, string[]>();
  for (const d of src.deps) deps.set(d.toNode, [...(deps.get(d.toNode) ?? []), d.fromNode]);
  const outline = serializeOutline(store, project.rootNodeId, { contacts: opts.contacts, year: opts.year, deps, derived });

  const open = src.comments.filter((c) => c.needsReply && !c.resolvedAt);
  const openIds = new Set(open.map((c) => c.id));
  const recent = src.comments.filter((c) => !openIds.has(c.id) && store.live(c.nodeId)).slice(-(opts.recentComments ?? 30));
  const comments = [...open.filter((c) => store.live(c.nodeId)), ...recent].sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1)).map((c) => commentDigest(c, store));
  const pending = src.changes.filter((c) => c.status === 'pending' && store.live(c.nodeId)).map((c) => pendingDigest(c, store));

  const maxBytes = opts.maxBytes ?? 160 * 1024;
  const withSheets = store.all().filter(hasSheet);
  let body!: Omit<ProjectDigest, 'hash' | 'generatedAt' | 'updatedAt'>;
  // shorten descriptions step by step until the digest fits (done nodes lose theirs first)
  for (const [descMax, doneDescMax] of [
    [1200, 1200],
    [600, 200],
    [300, 0],
    [120, 0],
    [0, 0],
  ] as const) {
    const sheets = withSheets
      .map((n) => {
        const d = derived.get(n.id);
        return sheetOf(n, d, store.path(n.id), (d?.status ?? n.status) === 'done' ? doneDescMax : descMax);
      })
      // a node whose only content was a description that got cut away is dropped
      .filter((s) => s.description || s.doneCriteria || s.currentState || s.links || s.metrics);
    body = { kind: 'project-digest', v: DIGEST_VERSION, project: { id: project.id, name: project.name, rootNodeId: project.rootNodeId, archivedAt: project.archivedAt }, outline, sheets, comments, pending };
    if (descMax === 0 || utf8Bytes(JSON.stringify(body)) <= maxBytes) break;
  }
  return { ...body, hash: digestHash(JSON.stringify(body)), generatedAt: opts.now, updatedAt: opts.now };
}

export interface NowDigestOptions {
  contacts: Contact[];
  today: ISODate;
  now: ISOTime;
  library?: Pick<LibraryEntry, 'id' | 'type' | 'title' | 'date' | 'updatedAt'>[];
  /** document path of the guide (default meta/guide) */
  guide?: string;
  /** look-ahead window for `due`, in days (default 14) */
  dueDays?: number;
}

export function buildNowDigest(sources: DigestSource[], opts: NowDigestOptions): NowDigest {
  const names = new Map(opts.contacts.map((c) => [c.id, c.name] as const));
  const ownerName = (id: string | null) => (id ? (names.get(id) ?? '?') : '我');
  const until = addDays(opts.today, opts.dueDays ?? 14);

  const projects: NowDigest['projects'] = [];
  const focus: NowItem[] = [];
  const due: NowItem[] = [];
  const waitingForOwner: NowQuestion[] = [];
  const waitingForClaude: NowQuestion[] = [];
  const pending: NowDigest['pending'] = [];
  const standing: NowDigest['standing'] = [];
  const metrics: NowDigest['metrics'] = [];

  for (const src of sources) {
    const { store, project } = src;
    if (project.archivedAt) continue;
    const derived = computeRollup(store);
    const item = (n: TNode, d: Derived): NowItem => ({ id: n.id, title: n.title, projectId: project.id, projectName: project.name, path: store.path(n.id).slice(1).join(' / '), dueDate: d.dueDate, status: d.status, priority: n.priority, owner: ownerName(n.ownerId) });
    let openCount = 0;
    let overdueCount = 0;
    let focusCount = 0;
    for (const n of store.all()) {
      const d = derived.get(n.id);
      if (!d || n.kind === 'note') continue;
      const isOpen = d.status !== 'done';
      if (n.focus && isOpen) {
        focus.push(item(n, d));
        focusCount++;
      }
      if (n.standing) {
        standing.push({ id: n.id, title: n.title, projectId: project.id, projectName: project.name, openChildren: store.descendants(n.id).filter((k) => k.kind !== 'note' && derived.get(k.id)?.status !== 'done' && !derived.get(k.id)?.hasChildren).length });
      }
      for (const m of n.metrics ?? []) metrics.push({ nodeId: n.id, nodeTitle: n.title, projectId: project.id, projectName: project.name, name: m.name, value: m.value, target: m.target, unit: m.unit, updatedAt: m.updatedAt });
      if (d.hasChildren || n.standing || !isOpen) continue;
      openCount++;
      if (!d.dueDate) continue;
      if (d.dueDate < opts.today) overdueCount++;
      if (d.dueDate <= until) due.push(item(n, d));
    }
    const q = (c: NodeComment): NowQuestion => ({ commentId: c.id, nodeId: c.nodeId, nodeTitle: store.get(c.nodeId)?.title ?? '', projectId: project.id, projectName: project.name, author: c.author, body: c.body, createdAt: c.createdAt });
    const live = src.comments.filter((c) => store.live(c.nodeId));
    waitingForOwner.push(...waitingFor(live, 'owner').map(q));
    waitingForClaude.push(...waitingFor(live, 'claude').map(q));
    for (const c of src.changes) if (c.status === 'pending' && store.live(c.nodeId)) pending.push({ ...pendingDigest(c, store), projectId: project.id, projectName: project.name });
    projects.push({ id: project.id, name: project.name, nodes: store.all().length, open: openCount, overdue: overdueCount, focus: focusCount, digest: `digest/${project.id}` });
  }

  const byDue = (a: NowItem, b: NowItem) => (a.dueDate ?? '9999').localeCompare(b.dueDate ?? '9999') || a.priority - b.priority;
  focus.sort((a, b) => a.priority - b.priority || byDue(a, b));
  due.sort(byDue);
  const byTime = (a: NowQuestion, b: NowQuestion) => (a.createdAt < b.createdAt ? -1 : 1);
  waitingForOwner.sort(byTime);
  waitingForClaude.sort(byTime);
  projects.sort((a, b) => a.name.localeCompare(b.name));

  const lib = opts.library ?? [];
  const library: NowDigest['library'] = {
    knowledge: lib.filter((e) => e.type === 'knowledge').length,
    minutes: lib.filter((e) => e.type === 'minutes').length,
    recent: [...lib].sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1)).slice(0, 10).map((e) => ({ id: e.id, type: e.type, title: e.title, date: e.date, updatedAt: e.updatedAt })),
  };

  const body = { kind: 'now-digest' as const, v: DIGEST_VERSION, today: opts.today, projects, focus, waitingForOwner, waitingForClaude, pending, due: due.slice(0, 80), standing, metrics, library, guide: opts.guide ?? 'meta/guide' };
  return { ...body, hash: digestHash(JSON.stringify(body)), generatedAt: opts.now, updatedAt: opts.now };
}
