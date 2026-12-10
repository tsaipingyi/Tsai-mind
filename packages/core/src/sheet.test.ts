import { describe, expect, it } from 'vitest';
import {
  TreeStore,
  addComment,
  buildNowDigest,
  buildProjectDigest,
  computeCriticalPath,
  computeRollup,
  computeToday,
  inboxStatus,
  newComment,
  parseOutline,
  planInboxOp,
  planOps,
  recordMetric,
  resolveComment,
  serializeOutline,
  threadOf,
  trimComments,
  utf8Bytes,
  waitingFor,
  MAX_COMMENTS,
  MAX_COMMENTS_BYTES,
  MAX_METRIC_HISTORY,
} from './index.js';
import type { InboxContext, NewNodeInput, NodeComment, Op, Project, TNode } from './index.js';

const T0 = '2026-12-01T00:00:00.000Z';
const T1 = '2026-12-02T00:00:00.000Z';
let seq = 0;
const base = (at = T0) => ({ opId: `op${seq++}`, clientId: 't', projectId: 'p', actor: 'user' as const, at });
const mk = (store: TreeStore, n: Partial<NewNodeInput> & { id: string; parentId: string | null }) => {
  const kids = store.children(n.parentId);
  const rank = String.fromCharCode(66 + kids.length);
  const r = store.apply({ ...base(), type: 'create_node', node: { projectId: 'p', rank, title: n.id, ...n } });
  if (!r.ok) throw new Error(r.message);
  return store.get(n.id)!;
};
const upd = (store: TreeStore, id: string, patch: Record<string, unknown>, at = T1) => store.apply({ ...base(at), type: 'update_node', nodeId: id, patch } as Op, at);

function tree() {
  const s = new TreeStore();
  mk(s, { id: 'root', parentId: null, kind: 'goal' });
  mk(s, { id: 'a', parentId: 'root', dueDate: '2026-12-05' });
  mk(s, { id: 'b', parentId: 'root', dueDate: '2026-12-20' });
  return s;
}

describe('goal sheet fields', () => {
  it('stay absent until they hold something', () => {
    const s = tree();
    const a = s.get('a')!;
    expect('doneCriteria' in a).toBe(false);
    expect('focus' in a).toBe(false);
    expect('metrics' in a).toBe(false);
  });

  it('stamps 现状 when it is written and keeps the stamp for other edits', () => {
    const s = tree();
    expect(upd(s, 'a', { currentState: '等报价' }).ok).toBe(true);
    expect(s.get('a')!.currentStateAt).toBe(T1);
    upd(s, 'a', { title: 'A2' }, '2026-12-03T00:00:00.000Z');
    expect(s.get('a')!.currentStateAt).toBe(T1);
    upd(s, 'a', { currentState: '等报价' }, '2026-12-04T00:00:00.000Z'); // same text: not a new update
    expect(s.get('a')!.currentStateAt).toBe(T1);
  });

  it('undo restores an absent field and the previous stamp', () => {
    const s = tree();
    const op1 = { ...base(T1), type: 'update_node', nodeId: 'a', patch: { currentState: 'x', focus: true, links: [{ title: 't', href: 'https://e.x' }] } } as Op;
    const inv1 = s.inverseOf(op1)!;
    // the inverse must survive a JSON round trip (it is stored in the op log)
    const stored = JSON.parse(JSON.stringify(inv1)) as Op;
    s.apply(op1, T1);
    expect(s.get('a')!.focus).toBe(true);
    expect(s.apply(stored, '2026-12-09T00:00:00.000Z').ok).toBe(true);
    const a = s.get('a')!;
    expect(a.currentState).toBe('');
    expect(a.currentStateAt).toBeNull();
    expect(a.focus).toBe(false);
    expect(a.links).toEqual([]);
  });

  it('undo of an owner change still writes null back', () => {
    const s = tree();
    const op = { ...base(T1), type: 'update_node', nodeId: 'a', patch: { ownerId: 'c1' } } as Op;
    const inv = JSON.parse(JSON.stringify(s.inverseOf(op))) as Op & { patch: Record<string, unknown> };
    expect(inv.patch).toHaveProperty('ownerId', null);
  });

  it('rejects malformed sheet values', () => {
    const s = tree();
    expect(upd(s, 'a', { focus: 'yes' }).ok).toBe(false);
    expect(upd(s, 'a', { links: [{ title: 'x' }] }).ok).toBe(false);
    expect(upd(s, 'a', { metrics: [{ id: 'm', name: '', unit: null, target: null, value: null, updatedAt: null, history: [] }] }).ok).toBe(false);
    expect(upd(s, 'a', { doneCriteria: 'x'.repeat(9000) }).ok).toBe(false);
    expect(upd(s, 'a', { doneCriteria: '样机到手\n测完续航' }).ok).toBe(true);
  });
});

describe('常驻目标 (standing)', () => {
  it('does not hold back or complete its parent, and is never done', () => {
    const s = tree();
    mk(s, { id: 'auto', parentId: 'root', kind: 'goal', standing: true });
    mk(s, { id: 'auto1', parentId: 'auto', dueDate: '2026-11-20', status: 'done' });
    upd(s, 'a', { status: 'done' });
    upd(s, 'b', { status: 'done' });
    const d = computeRollup(s);
    expect(d.get('root')!.status).toBe('done');
    expect(d.get('root')!.leafCount).toBe(2);
    expect(d.get('auto')!.status).toBe('in_progress');
    // only open work gives a standing goal its dates
    expect(d.get('auto')!.dueDate).toBeNull();
    mk(s, { id: 'auto2', parentId: 'auto', dueDate: '2026-12-30' });
    expect(computeRollup(s).get('auto')!.dueDate).toBe('2026-12-30');
    expect(computeRollup(s).get('root')!.status).toBe('done');
  });

  it('is skipped by the critical path and is not itself a to-do', () => {
    const s = tree();
    mk(s, { id: 'auto', parentId: 'root', standing: true, dueDate: '2027-06-01' });
    const d = computeRollup(s);
    expect(computeCriticalPath(s, d)).toEqual(['root', 'b']);
    const t = computeToday(s, d, [], { today: '2027-07-01' });
    expect(t.overdue.map((i) => i.node.id)).toEqual(['a', 'b']);
  });
});

describe('现在该做 (focus)', () => {
  it('lists open focused nodes at any level, most important first', () => {
    const s = tree();
    mk(s, { id: 'b1', parentId: 'b', dueDate: '2026-12-18', focus: true, priority: 2 });
    upd(s, 'a', { focus: true });
    upd(s, 'b', { focus: true, priority: 1 });
    mk(s, { id: 'n', parentId: 'root', kind: 'note', focus: true });
    let t = computeToday(s, computeRollup(s), [], { today: '2026-12-10' });
    expect(t.focus.map((i) => i.node.id)).toEqual(['b', 'b1', 'a']);
    expect(t.focus.find((i) => i.node.id === 'a')!.daysOverdue).toBe(5);
    upd(s, 'a', { status: 'done' });
    t = computeToday(s, computeRollup(s), [], { today: '2026-12-10' });
    expect(t.focus.map((i) => i.node.id)).toEqual(['b', 'b1']);
  });
});

describe('outline markers', () => {
  it('writes ★ and ∞ and reads them back', () => {
    const s = tree();
    upd(s, 'a', { focus: true });
    mk(s, { id: 'auto', parentId: 'root', standing: true });
    const text = serializeOutline(s, 'root', { contacts: [], year: 2026 });
    expect(text).toContain('- ★ a [a]');
    expect(text).toContain('- ∞ auto [auto]');
    const parsed = parseOutline('- ★ ∞ ◆ 新目标 12/24\n- 普通任务\n- ★重点（没有空格是标题的一部分）', { year: 2026 });
    expect(parsed.roots[0]).toMatchObject({ title: '新目标', focus: true, standing: true, kind: 'milestone', dueDate: '2026-12-24' });
    expect(parsed.roots[1]).toMatchObject({ title: '普通任务', focus: false, standing: false });
    expect(parsed.roots[2]).toMatchObject({ title: '★重点（没有空格是标题的一部分）', focus: false });
  });

  it('sets flags through a plan but never clears them', () => {
    const s = tree();
    upd(s, 'a', { focus: true });
    const plan = planOps(s, parseOutline('- a [a]\n- ★ b [b]\n- ∞ 巡检', { year: 2026 }), { projectId: 'p', parentId: 'root', mode: 'sync', contacts: [], newId: () => 'new1', opBase: { clientId: 't', actor: 'user', at: T1 } });
    const updates = plan.ops.filter((o) => o.type === 'update_node') as Extract<Op, { type: 'update_node' }>[];
    expect(updates).toHaveLength(1);
    expect(updates[0]!.nodeId).toBe('b');
    expect(updates[0]!.patch).toEqual({ focus: true });
    const created = plan.ops.find((o) => o.type === 'create_node') as Extract<Op, { type: 'create_node' }>;
    expect(created.node.standing).toBe(true);
  });
});

describe('metrics', () => {
  const ctx = (today: string) => ({ now: `${today}T01:00:00.000Z`, today, newId: () => 'm1' });
  it('creates, updates by name and keeps one point per day', () => {
    let m = recordMetric(undefined, { name: 'GMV', value: 1.2, unit: 'M', target: 2 }, ctx('2026-12-01'));
    m = recordMetric(m, { name: ' gmv ', value: 1.5 }, ctx('2026-12-01'));
    m = recordMetric(m, { name: 'GMV', value: 1.8 }, ctx('2026-12-02'));
    expect(m).toHaveLength(1);
    expect(m[0]).toMatchObject({ id: 'm1', name: 'GMV', unit: 'M', target: 2, value: 1.8 });
    expect(m[0]!.history).toEqual([
      { date: '2026-12-01', value: 1.5 },
      { date: '2026-12-02', value: 1.8 },
    ]);
  });
  it('a backfilled day does not replace the latest value, and history is capped', () => {
    let m = recordMetric(undefined, { name: '销量', value: 100 }, ctx('2026-12-10'));
    m = recordMetric(m, { name: '销量', value: 40, date: '2026-12-01' }, ctx('2026-12-10'));
    expect(m[0]!.value).toBe(100);
    for (let i = 0; i < MAX_METRIC_HISTORY + 5; i++) m = recordMetric(m, { name: '销量', value: i, date: `2027-01-${String((i % 28) + 1).padStart(2, '0')}` }, ctx('2027-02-01'));
    expect(m[0]!.history.length).toBeLessThanOrEqual(MAX_METRIC_HISTORY);
    expect(() => recordMetric(m, { name: '', value: 1 }, ctx('2027-02-01'))).toThrow();
  });
  it('is accepted by the store as a node patch', () => {
    const s = tree();
    const metrics = recordMetric(undefined, { name: '在库率', value: 73.95, unit: '%', target: 90 }, ctx('2026-12-08'));
    expect(upd(s, 'a', { metrics }).ok).toBe(true);
    expect(s.get('a')!.metrics![0]!.value).toBe(73.95);
  });
});

describe('comments', () => {
  const c = (id: string, author: NodeComment['author'], extra: Partial<NodeComment> = {}, at = T0) => ({ ...newComment({ id, nodeId: 'a', author, body: `body ${id}`, ...extra }, at) });
  it('a reply from the other side closes the question', () => {
    let list = addComment([], c('q1', 'claude', { needsReply: true }));
    expect(waitingFor(list, 'owner').map((x) => x.id)).toEqual(['q1']);
    expect(waitingFor(list, 'claude')).toEqual([]);
    list = addComment(list, c('r1', 'claude', { replyTo: 'q1' }, T1)); // same side: still open
    expect(waitingFor(list, 'owner')).toHaveLength(1);
    list = addComment(list, c('r2', 'user', { replyTo: 'q1' }, T1));
    expect(waitingFor(list, 'owner')).toEqual([]);
    expect(list.find((x) => x.id === 'q1')!.resolvedAt).toBe(T1);
    expect(threadOf(list, 'a').map((x) => x.id)).toEqual(['q1', 'r1', 'r2']);
    expect(addComment(list, c('r2', 'user'))).toBe(list); // same id twice is a no-op
  });
  it('requests for Claude are tracked the other way round', () => {
    let list = addComment([], c('u1', 'user', { needsReply: true }));
    expect(waitingFor(list, 'claude').map((x) => x.id)).toEqual(['u1']);
    list = resolveComment(list, 'u1', T1);
    expect(waitingFor(list, 'claude')).toEqual([]);
  });
  it('trims settled comments first and keeps open questions', () => {
    let list: NodeComment[] = [c('open', 'claude', { needsReply: true })];
    for (let i = 0; i < MAX_COMMENTS + 20; i++) list.push(c(`x${i}`, 'user'));
    list = trimComments(list);
    expect(list).toHaveLength(MAX_COMMENTS);
    expect(list[0]!.id).toBe('open');
    expect(() => newComment({ id: 'e', nodeId: 'a', author: 'user', body: '   ' }, T0)).toThrow();
  });
  it('keeps the list small enough for one document', () => {
    const long = '字'.repeat(1900);
    const list: NodeComment[] = [];
    for (let i = 0; i < 60; i++) list.push(c(`s${i}`, 'user', { body: long }));
    list.push(c('open', 'claude', { needsReply: true, body: long }));
    expect(utf8Bytes(JSON.stringify(list))).toBeGreaterThan(MAX_COMMENTS_BYTES);
    const out = trimComments(list);
    expect(utf8Bytes(JSON.stringify(out))).toBeLessThanOrEqual(MAX_COMMENTS_BYTES);
    // the oldest settled comments went; the newest and the open question stayed
    expect(out[0]!.id).not.toBe('s0');
    expect(out.some((x) => x.id === 's59') && out.some((x) => x.id === 'open')).toBe(true);
    // open questions alone can be too many: then the oldest go
    const opens = Array.from({ length: 60 }, (_, i) => c(`o${i}`, 'claude', { needsReply: true, body: long }));
    const kept = trimComments(opens);
    expect(utf8Bytes(JSON.stringify(kept))).toBeLessThanOrEqual(MAX_COMMENTS_BYTES);
    expect(kept.length).toBeGreaterThan(20);
    expect(kept[kept.length - 1]!.id).toBe('o59');
    // a short list is returned as it is
    const short = [c('a1', 'user')];
    expect(trimComments(short)).toBe(short);
  });
});

describe('digests', () => {
  const project: Project = { id: 'p', name: '音频', rootNodeId: 'root', createdAt: T0, archivedAt: null };
  const src = () => {
    const s = tree();
    upd(s, 'a', { focus: true, doneCriteria: '样机到手', currentState: '等报价', links: [{ title: '方案', href: 'https://example.com/x' }] });
    upd(s, 'b', { description: '背景说明'.repeat(400) });
    mk(s, { id: 'auto', parentId: 'root', standing: true });
    mk(s, { id: 'auto1', parentId: 'auto', dueDate: '2026-12-12' });
    upd(s, 'root', { metrics: recordMetric(undefined, { name: 'GMV', value: 1.2, target: 2, unit: 'M' }, { now: T1, today: '2026-12-02', newId: () => 'm1' }) });
    const comments = [newComment({ id: 'q', nodeId: 'a', author: 'claude', body: '按 5% 还是固定金额？', needsReply: true }, T1), newComment({ id: 'u', nodeId: 'b', author: 'user', body: '帮我拆一下', needsReply: true }, T1)];
    return { project, store: s, deps: [], changes: [], comments };
  };

  it('a project digest carries the outline, the sheets and the open questions', () => {
    const d = buildProjectDigest(src(), { contacts: [], year: 2026, now: T1 });
    expect(d.outline).toContain('★ a [a]');
    expect(d.outline).toContain('∞ auto [auto]');
    const a = d.sheets.find((x) => x.id === 'a')!;
    expect(a).toMatchObject({ doneCriteria: '样机到手', currentState: '等报价', focus: true, path: ['root'] });
    expect(d.sheets.find((x) => x.id === 'b')!.description!.length).toBeLessThanOrEqual(1200);
    expect(d.comments.map((c) => c.id).sort()).toEqual(['q', 'u']);
    // same content → same hash, whatever the clock says
    expect(buildProjectDigest(src(), { contacts: [], year: 2026, now: '2027-01-01T00:00:00.000Z' }).hash).toBe(d.hash);
    const small = buildProjectDigest(src(), { contacts: [], year: 2026, now: T1, maxBytes: 1500 });
    expect(small.sheets.find((x) => x.id === 'b')).toBeUndefined();
    expect(small.sheets.find((x) => x.id === 'a')!.currentState).toBe('等报价');
  });

  it('the now digest lists focus, due work, both waiting lists, standing goals and metrics', () => {
    const n = buildNowDigest([src()], { contacts: [], today: '2026-12-10', now: T1, library: [{ id: 'k1', type: 'knowledge', title: 'Deal 规则', date: null, updatedAt: T1 }] });
    expect(n.focus.map((i) => i.id)).toEqual(['a']);
    expect(n.due.map((i) => i.id)).toEqual(['a', 'auto1', 'b']);
    expect(n.waitingForOwner.map((q) => q.commentId)).toEqual(['q']);
    expect(n.waitingForClaude.map((q) => q.commentId)).toEqual(['u']);
    expect(n.standing).toEqual([{ id: 'auto', title: 'auto', projectId: 'p', projectName: '音频', openChildren: 1 }]);
    expect(n.metrics[0]).toMatchObject({ name: 'GMV', value: 1.2, target: 2 });
    expect(n.projects[0]).toMatchObject({ id: 'p', open: 3, overdue: 1, focus: 1, digest: 'digest/p' });
    expect(n.library).toMatchObject({ knowledge: 1, minutes: 0 });
  });
});

describe('inbox planning', () => {
  const setup = () => {
    const s = tree();
    let comments: NodeComment[] = [newComment({ id: 'u', nodeId: 'b', author: 'user', body: '帮我拆一下', needsReply: true }, T0)];
    const ctx: InboxContext = {
      locate: (id) => (s.live(id) ? { projectId: 'p', store: s, node: s.live(id)! } : null),
      projectRoot: (pid) => (pid === 'p' ? { projectId: 'p', store: s, node: s.get('root')! } : null),
      findComment: (id) => {
        const c = comments.find((x) => x.id === id);
        return c ? { projectId: 'p', comment: c } : null;
      },
      contacts: [{ id: 'c1', name: '陈小明', company: null, email: null, phone: null, notes: null, archivedAt: null }],
      refs: new Map(),
      requestId: 'req1',
      now: T1,
      today: '2026-12-02',
      actor: 'claude',
      clientId: 'claude',
    };
    const run = (op: Parameters<typeof planInboxOp>[0], i: number) => {
      const a = planInboxOp(op, i, ctx);
      if (a.kind === 'op') {
        const r = s.apply(a.op, T1);
        if (!r.ok) throw new Error(r.message);
      } else if (a.kind === 'comment') comments = addComment(comments, a.comment);
      return a;
    };
    return { s, ctx, run, comments: () => comments };
  };

  it('creates with a ref, then edits the new node by "$ref"', () => {
    const { s, run } = setup();
    const a = run({ op: 'create_node', projectId: 'p', title: '续签 SSO', focus: true, owner: '陈小明', dueDate: '2026-12-03', ref: 'sso' }, 0);
    expect(a.kind).toBe('op');
    const created = s.get('req1-n0') as TNode;
    expect(created).toMatchObject({ parentId: 'root', title: '续签 SSO', focus: true, ownerId: 'c1' });
    run({ op: 'update_node', nodeId: '$sso', patch: { current_state: '已提交申请', done_criteria: '新证书生效' } }, 1);
    expect(s.get('req1-n0')).toMatchObject({ currentState: '已提交申请', doneCriteria: '新证书生效' });
    run({ op: 'metric', nodeId: '$sso', name: '剩余天数', value: 3, unit: '天' }, 2);
    run({ op: 'link', nodeId: '$sso', title: '申请单', href: 'https://example.com/t/1' }, 3);
    run({ op: 'link', nodeId: '$sso', href: 'https://example.com/t/1', title: '申请单（已批）' }, 4);
    expect(s.get('req1-n0')!.metrics![0]).toMatchObject({ id: 'req1-m2', name: '剩余天数', value: 3 });
    expect(s.get('req1-n0')!.links).toEqual([{ title: '申请单（已批）', href: 'https://example.com/t/1' }]);
  });

  it('comments, replies and reports what it cannot do', () => {
    const { run, comments, ctx } = setup();
    run({ op: 'comment', nodeId: 'a', body: '价格按 5% 还是固定金额？', needsReply: true }, 0);
    run({ op: 'reply', commentId: 'u', body: '拆成了 3 个子任务' }, 1);
    expect(waitingFor(comments(), 'owner').map((c) => c.id)).toEqual(['req1-c0']);
    expect(waitingFor(comments(), 'claude')).toEqual([]);
    expect(planInboxOp({ op: 'update_node', nodeId: 'nope', patch: { title: 'x' } }, 2, ctx)).toMatchObject({ kind: 'error' });
    expect(planInboxOp({ op: 'update_node', nodeId: 'a', patch: { colour: 'red' } }, 3, ctx)).toMatchObject({ kind: 'error' });
    expect(planInboxOp({ op: 'create_node', parentId: 'a', title: 'x', owner: '不存在' }, 4, ctx)).toMatchObject({ kind: 'error' });
    expect(planInboxOp({ op: 'fly' } as never, 5, ctx)).toMatchObject({ kind: 'error' });
    expect(inboxStatus([{ index: 0, ok: true, status: 'applied' }, { index: 1, ok: false, status: 'error' }])).toBe('partial');
  });
});
