#!/usr/bin/env node
// Apply a list of edits to one cloud project document and print the updated document — for the things
// an outline cannot carry: 现状, 完成标准, the ★ / ∞ flags, comments, metrics, links.
// Usage: node scripts/cloud-edit.mjs project.json ops.json [contacts.json]
//          [--comments <dir>/comments/<projectId>.json] [--comments-out comments.json] > updated.json
// Comments are their own document (comments/<projectId>): comment / reply / resolve ops need
// --comments-out (and --comments when that document exists); write the file it produces with
// write_db set, collection "comments", doc_id = project id.
// ops.json is a JSON array in the inbox format (see the guide in meta/guide, or docs/mcp-tools.md §8):
//   [{"op":"update_node","nodeId":"…","patch":{"currentState":"…","focus":true}},
//    {"op":"create_node","parentId":"…","title":"…","dueDate":"2026-12-20","ref":"a"},
//    {"op":"comment","nodeId":"$a","body":"…","needsReply":true},
//    {"op":"reply","commentId":"…","body":"…"}, {"op":"metric","nodeId":"…","name":"GMV","value":1.8},
//    {"op":"link","nodeId":"…","title":"…","href":"…"}]
// Edits apply directly (there is no 待确认 step on this path): confirm deletes with the owner first.
// Write the result back with the Artifact tool: write_db set, collection "projects", doc_id = project id.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { TreeStore, addComment, planInboxOp, resolveComment, toISODate } from '../packages/core/dist/index.js';
import { flag, unwrap } from './lib/cloud-docs.mjs';

const argv = process.argv.slice(2);
const commentsFile = flag(argv, '--comments');
const commentsOut = flag(argv, '--comments-out');
const positional = argv.filter((a, i) => !a.startsWith('--') && !(i > 0 && (argv[i - 1] === '--comments' || argv[i - 1] === '--comments-out')));
const [docFile, opsFile, contactsFile] = positional;
if (!docFile || !opsFile) {
  console.error('usage: node scripts/cloud-edit.mjs project.json ops.json [contacts.json] [--comments comments.json] [--comments-out out.json] > updated.json');
  process.exit(1);
}
const doc = unwrap(JSON.parse(readFileSync(docFile, 'utf8')));
const ops = JSON.parse(readFileSync(opsFile, 'utf8'));
if (!Array.isArray(ops)) {
  console.error('ops.json must be a JSON array of ops');
  process.exit(1);
}
const contacts = contactsFile ? (unwrap(JSON.parse(readFileSync(contactsFile, 'utf8'))).contacts ?? []) : [];
const now = new Date().toISOString();
const pid = doc.project.id;
const store = new TreeStore(doc.nodes);
const storedComments = commentsFile && existsSync(commentsFile) ? unwrap(JSON.parse(readFileSync(commentsFile, 'utf8')))?.comments : null;
let comments = Array.isArray(storedComments) ? [...storedComments] : [];
const commentsBefore = JSON.stringify(comments);
let seq = Number(doc.serverSeq ?? 0);
let actId = Math.max(1000, ...(doc.activity ?? []).map((a) => Number(a.id) || 0));
const opLog = [...(doc.opLog ?? [])];
const activity = [...(doc.activity ?? [])];
const brief = (v) => (typeof v === 'string' && v.length > 160 ? `${v.slice(0, 159)}…` : Array.isArray(v) && v.some((x) => x && typeof x === 'object') ? `${v.length} 项` : v);
const log = (kind, nodeId, payload) => activity.push({ actor: 'claude', createdAt: now, id: ++actId, kind, nodeId, payload: { projectId: pid, ...payload } });

const ctx = {
  locate: (id) => (store.live(id) ? { projectId: pid, store, node: store.live(id) } : null),
  projectRoot: (id) => (id === pid && store.live(doc.project.rootNodeId) ? { projectId: pid, store, node: store.live(doc.project.rootNodeId) } : null),
  findComment: (id) => {
    const c = comments.find((x) => x.id === id);
    return c ? { projectId: pid, comment: c } : null;
  },
  contacts,
  refs: new Map(),
  requestId: `edit-${randomUUID().slice(0, 8)}`,
  now,
  today: toISODate(new Date()),
  actor: 'claude',
  clientId: 'claude-code',
};

let done = 0;
let failed = 0;
ops.forEach((raw, i) => {
  const a = planInboxOp(raw, i, ctx);
  const fail = (m) => {
    failed++;
    console.error(`op ${i} (${raw?.op}): ${m}`);
  };
  if (a.kind === 'error') return fail(a.message);
  if (a.kind === 'create_project') return fail('create_project is not an edit of this document: use scripts/cloud-project.mjs');
  if ((a.kind === 'comment' || a.kind === 'resolve') && !commentsOut) return fail('comments are their own document: pass --comments-out <file> (and --comments <dir>/comments/<projectId>.json when it exists), or send this through the inbox');
  if (a.kind === 'comment') {
    comments = addComment(comments, a.comment);
    log('commented', a.comment.nodeId, { title: store.get(a.comment.nodeId)?.title, body: brief(a.comment.body), needsReply: a.comment.needsReply, reply: !!a.comment.replyTo });
    done++;
    return;
  }
  if (a.kind === 'resolve') {
    comments = resolveComment(comments, a.commentId, now);
    done++;
    return;
  }
  const op = { ...a.op, opId: randomUUID() };
  const targetId = op.type === 'create_node' ? op.node.id : op.nodeId;
  const before = op.type === 'create_node' ? null : { ...store.get(targetId) };
  const inverse = store.inverseOf(op);
  const r = store.apply(op, now);
  if (!r.ok) return fail(r.message);
  seq += 1;
  opLog.push({ op, inverse: inverse ? { ...inverse, opId: `${op.opId}:undo` } : null, receivedAt: now, serverSeq: seq, undoneBy: null });
  if (op.type === 'create_node') log('node_created', targetId, { parentId: op.node.parentId, title: op.node.title });
  else if (op.type === 'update_node') {
    const fields = {};
    for (const [k, v] of Object.entries(op.patch)) fields[k] = { from: brief(before?.[k] ?? null), to: brief(v) };
    log('field_changed', targetId, { title: before?.title, fields });
  } else if (op.type === 'move_node') log('moved', targetId, { title: before?.title, to: op.parentId });
  else if (op.type === 'delete_node') log('deleted', targetId, { title: before?.title, count: r.changed.length });
  done++;
});

const cutoff = Date.now() - 30 * 86400000;
const nodes = [...store.nodes.values()].filter((n) => !n.deletedAt || Date.parse(n.deletedAt) > cutoff);
const out = { ...doc, nodes, opLog: opLog.slice(-100), activity: activity.slice(-200), serverSeq: seq, updatedAt: new Date().toISOString() };
console.error(`applied ${done} of ${ops.length} op(s)${failed ? `, ${failed} failed` : ''}; serverSeq ${doc.serverSeq ?? 0} → ${seq}`);
if (commentsOut && JSON.stringify(comments) !== commentsBefore) {
  writeFileSync(commentsOut, JSON.stringify({ projectId: pid, comments, updatedAt: new Date().toISOString() }, null, 1));
  console.error(`comments changed: write ${commentsOut} with write_db set, collection "comments", doc_id "${pid}"`);
}
process.stdout.write(JSON.stringify(out, null, 1));
if (failed) process.exitCode = 2;
