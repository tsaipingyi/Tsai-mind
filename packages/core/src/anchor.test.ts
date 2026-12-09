import { describe, expect, it } from 'vitest';
import {
  TreeStore,
  computeRollup,
  parseOutline,
  planOps,
  serializeOutline,
  anchoredTo,
  offsetLabel,
  splitPatch,
  type NewNodeInput,
  type NodePatch,
  type Op,
} from './index.js';

const NOW = '2027-01-05T08:00:00.000Z';
let seq = 0;
const base = () => ({ opId: `a${seq++}`, clientId: 't', projectId: 'p', actor: 'user' as const, at: NOW });
const create = (node: NewNodeInput): Op => ({ ...base(), type: 'create_node', node });
const update = (nodeId: string, patch: NodePatch): Op => ({ ...base(), type: 'update_node', nodeId, patch });

/** One product: a pre-order milestone with tasks pinned at D-14 / D-7 / D-0 and one fixed-date task. */
function launch() {
  const s = new TreeStore();
  const add = (n: Omit<NewNodeInput, 'projectId'>) => {
    const r = s.apply(create({ projectId: 'p', ...n }));
    if (!r.ok) throw new Error(r.message);
  };
  add({ id: 'root', parentId: null, rank: 'V', title: '新品上市' });
  add({ id: 'pre', parentId: 'root', rank: 'V', title: 'Pre-Order', kind: 'milestone', dueDate: '2027-02-18' });
  add({ id: 'asin', parentId: 'root', rank: 'k', title: 'ASIN Creation', startDate: '2027-01-30', dueDate: '2027-02-04', anchorId: 'pre' });
  add({ id: 'promo', parentId: 'root', rank: 's', title: 'Promotion', dueDate: '2027-02-11', anchorId: 'pre' });
  add({ id: 'po', parentId: 'root', rank: 'x', title: 'Issue PO', dueDate: '2027-02-18', anchorId: 'pre' });
  add({ id: 'fixed', parentId: 'root', rank: 'z', title: '展会', dueDate: '2027-02-10' });
  return s;
}
const due = (s: TreeStore, id: string) => s.get(id)!.dueDate;

describe('relative scheduling (anchors)', () => {
  it('pinning computes D-n from the current dates', () => {
    const s = launch();
    expect(s.get('asin')!.offsetDays).toBe(14);
    expect(s.get('promo')!.offsetDays).toBe(7);
    expect(s.get('po')!.offsetDays).toBe(0);
    expect(s.get('fixed')!.anchorId).toBeNull();
    expect(s.get('fixed')!.offsetDays).toBeNull();
    expect(anchoredTo(s, 'pre').map((n) => n.id).sort()).toEqual(['asin', 'po', 'promo']);
  });

  it('moving the anchor moves every pinned task by the same days, keeps D-n and duration', () => {
    const s = launch();
    const r = s.apply(update('pre', { dueDate: '2027-03-04' })); // +14
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.changed.map((n) => n.id).sort()).toEqual(['asin', 'po', 'pre', 'promo']);
    expect(due(s, 'asin')).toBe('2027-02-18');
    expect(s.get('asin')!.startDate).toBe('2027-02-13');
    expect(due(s, 'promo')).toBe('2027-02-25');
    expect(due(s, 'po')).toBe('2027-03-04');
    expect(s.get('asin')!.offsetDays).toBe(14);
    expect(due(s, 'fixed')).toBe('2027-02-10');
    expect(s.get('asin')!.version).toBe(2);
  });

  it('moving earlier works across month and year boundaries', () => {
    const s = launch();
    s.apply(update('pre', { dueDate: '2027-01-02' })); // −47
    expect(due(s, 'asin')).toBe('2026-12-19');
    expect(due(s, 'po')).toBe('2027-01-02');
  });

  it('chains: a task pinned to a pinned task follows too, each node once', () => {
    const s = launch();
    s.apply(create({ id: 'review', projectId: 'p', parentId: 'root', rank: 'y', title: 'Review', dueDate: '2027-02-02', anchorId: 'asin' }));
    expect(s.get('review')!.offsetDays).toBe(2);
    const r = s.apply(update('pre', { dueDate: '2027-02-25' })); // +7
    expect(due(s, 'review')).toBe('2027-02-09');
    if (r.ok) expect(r.changed.filter((n) => n.id === 'review')).toHaveLength(1);
  });

  it('editing a pinned task directly re-measures its D-n instead of fighting it', () => {
    const s = launch();
    s.apply(update('asin', { dueDate: '2027-02-08' }));
    expect(s.get('asin')!.offsetDays).toBe(10);
    s.apply(update('pre', { dueDate: '2027-02-19' }));
    expect(due(s, 'asin')).toBe('2027-02-09');
  });

  it('setting D-n moves the task (duration kept); pinning with D-n sets the date', () => {
    const s = launch();
    s.apply(update('asin', { offsetDays: 21 }));
    expect(due(s, 'asin')).toBe('2027-01-28');
    expect(s.get('asin')!.startDate).toBe('2027-01-23');
    s.apply(update('fixed', { anchorId: 'pre', offsetDays: 3 }));
    expect(due(s, 'fixed')).toBe('2027-02-15');
    expect(s.get('fixed')!.offsetDays).toBe(3);
    s.apply(update('promo', { offsetDays: -2 })); // two days AFTER
    expect(due(s, 'promo')).toBe('2027-02-20');
    expect(offsetLabel(-2)).toBe('D+2');
    expect(offsetLabel(14)).toBe('D-14');
    expect(offsetLabel(0)).toBe('D-0');
  });

  it('unpinning keeps the dates and stops following', () => {
    const s = launch();
    s.apply(update('asin', { anchorId: null }));
    expect(s.get('asin')!.offsetDays).toBeNull();
    s.apply(update('pre', { dueDate: '2027-03-18' }));
    expect(due(s, 'asin')).toBe('2027-02-04');
  });

  it('undo through inverseOf puts every moved task back', () => {
    const s = launch();
    const op = update('pre', { dueDate: '2027-03-18' });
    const inv = s.inverseOf(op)!;
    s.apply(op);
    s.apply(inv);
    expect(due(s, 'pre')).toBe('2027-02-18');
    expect(due(s, 'asin')).toBe('2027-02-04');
    expect(s.get('asin')!.startDate).toBe('2027-01-30');
    expect(due(s, 'po')).toBe('2027-02-18');
  });

  it('undo of pinning-with-D-n restores the old fixed date', () => {
    const s = launch();
    const op = update('fixed', { anchorId: 'pre', offsetDays: 3 });
    const inv = s.inverseOf(op)!;
    s.apply(op);
    s.apply(inv);
    expect(due(s, 'fixed')).toBe('2027-02-10');
    expect(s.get('fixed')!.anchorId).toBeNull();
    expect(s.get('fixed')!.offsetDays).toBeNull();
  });

  it('undo of a D-n edit restores date and D-n', () => {
    const s = launch();
    const op = update('asin', { offsetDays: 30 });
    const inv = s.inverseOf(op)!;
    s.apply(op);
    s.apply(inv);
    expect(due(s, 'asin')).toBe('2027-02-04');
    expect(s.get('asin')!.offsetDays).toBe(14);
  });

  it('refuses loops and missing anchors', () => {
    const s = launch();
    expect(s.apply(update('asin', { anchorId: 'asin' }))).toMatchObject({ ok: false, error: 'cycle' });
    expect(s.apply(update('pre', { anchorId: 'asin' }))).toMatchObject({ ok: false, error: 'cycle' });
    expect(s.apply(update('asin', { anchorId: 'nope' }))).toMatchObject({ ok: false, error: 'not_found' });
    expect(s.apply(update('asin', { offsetDays: 1.5 }))).toMatchObject({ ok: false, error: 'invalid' });
    expect(s.apply(update('asin', { offsetDays: 99999 }))).toMatchObject({ ok: false, error: 'invalid' });
    // nothing changed by the refused ops
    expect(s.get('pre')!.anchorId).toBeNull();
    expect(s.get('asin')!.anchorId).toBe('pre');
  });

  it('a deleted anchor stops moving things; restoring it brings the link back', () => {
    const s = launch();
    s.apply({ ...base(), type: 'delete_node', nodeId: 'pre' });
    expect(s.get('asin')!.anchorId).toBe('pre');
    expect(anchoredTo(s, 'pre')).toHaveLength(3); // the tasks are still live
    s.apply({ ...base(), type: 'restore_node', nodeId: 'pre' });
    s.apply(update('pre', { dueDate: '2027-02-19' }));
    expect(due(s, 'asin')).toBe('2027-02-05');
  });

  it('nodes stored before anchors existed load and behave as fixed dates', () => {
    const old = { ...launch().get('fixed')! };
    delete (old as Record<string, unknown>).anchorId;
    delete (old as Record<string, unknown>).offsetDays;
    const s = new TreeStore([old]);
    const r = s.apply(update('fixed', { dueDate: '2027-02-12' }));
    expect(r.ok).toBe(true);
    expect(s.get('fixed')!.anchorId).toBeNull();
  });

  it("Claude's anchor and D-n edits are held for confirmation like due-date edits", () => {
    const { direct, guarded } = splitPatch({ anchorId: 'pre', offsetDays: 3, title: 'x' }, 'claude');
    expect(guarded).toEqual({ anchorId: 'pre', offsetDays: 3 });
    expect(direct).toEqual({ title: 'x' });
    const off = splitPatch({ offsetDays: 3 }, 'claude', { requireConfirmation: true, keyFields: ['ownerId'] });
    expect(off.direct).toEqual({ offsetDays: 3 });
    expect(splitPatch({ offsetDays: 3 }, 'user').direct).toEqual({ offsetDays: 3 });
  });
});

describe('relative scheduling in the outline Claude reads and writes', () => {
  it('shows D-n after the dates and round-trips without touching titles', () => {
    const s = launch();
    const text = serializeOutline(s, 'root', { contacts: [], year: 2027, derived: computeRollup(s) });
    expect(text).toContain('- ASIN Creation [asin] 1/30–2/4 D-14');
    expect(text).toContain('- Issue PO [po] 2/18 D-0');
    expect(text).toMatch(/- 展会 \[fixed\] 2\/10$/m); // fixed dates: no D-n
    const r = parseOutline(text, { year: 2027 });
    expect(r.errors).toEqual([]);
    const asin = r.roots[0]!.children.find((l) => l.id === 'asin')!;
    expect(asin).toMatchObject({ title: 'ASIN Creation', dueDate: '2027-02-04' });
  });

  it('moving only the launch date in the outline moves the pinned tasks once', () => {
    const s = launch();
    const text = serializeOutline(s, 'root', { contacts: [], year: 2027, derived: computeRollup(s) }).replace(
      '◆ Pre-Order [pre] 2/18',
      '◆ Pre-Order [pre] 2/25',
    );
    const plan = planOps(s, parseOutline(text, { year: 2027 }), {
      projectId: 'p',
      parentId: 'root',
      mode: 'sync',
      contacts: [],
      newId: () => 'x',
      opBase: { clientId: 'claude', actor: 'user', at: NOW },
    });
    expect(plan.errors).toEqual([]);
    expect(plan.ops).toHaveLength(1);
    for (const op of plan.ops) expect(s.apply(op).ok).toBe(true);
    expect(due(s, 'asin')).toBe('2027-02-11');
    expect(due(s, 'po')).toBe('2027-02-25');
  });
});
