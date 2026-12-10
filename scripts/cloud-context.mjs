#!/usr/bin/env node
// Everything known about one node before working on it: the chain of goals above it (with their
// 完成标准 and 现状), its own sheet, its children, the conversation on it, and the knowledge and
// minutes filed under it. Read this instead of asking the owner for background.
// Usage: node scripts/cloud-context.mjs <dir> <nodeId>
//        node scripts/cloud-context.mjs <dir> --find "标题里的词"     (lists matching nodes with ids)
import { formatMetric, serializeOutline, threadOf } from '../packages/core/dist/index.js';
import { loadDir, md, nameOf } from './lib/cloud-docs.mjs';

const [dir, a, b] = process.argv.slice(2);
if (!dir || !a) {
  console.error('usage: node scripts/cloud-context.mjs <dir> <nodeId> | --find "text"');
  process.exit(1);
}
const data = loadDir(dir);

if (a === '--find') {
  const q = String(b ?? '').toLowerCase();
  const hits = [];
  for (const p of data.projects) for (const n of p.store.all()) if (n.title.toLowerCase().includes(q) || (n.description ?? '').toLowerCase().includes(q)) hits.push(`- ${n.title}（${[p.project.name, ...p.store.path(n.id).slice(1)].join(' / ')}）[${n.id}]`);
  console.log(hits.length ? hits.join('\n') : '没有匹配的节点。');
  process.exit(0);
}

const home = data.projects.find((p) => p.store.live(a));
if (!home) {
  console.error(`node ${a} not found in ${data.projects.length} project(s)`);
  process.exit(2);
}
const { store, derived, project } = home;
const node = store.live(a);
const d = derived.get(a);
const out = [];
const sheet = (n, { withDescription = true } = {}) => {
  const lines = [];
  if (withDescription && n.description?.trim()) lines.push(`说明：${n.description.trim()}`);
  if (n.doneCriteria?.trim()) lines.push(`完成标准：\n${n.doneCriteria.trim()}`);
  if (n.currentState?.trim()) lines.push(`现状${n.currentStateAt ? `（${n.currentStateAt.slice(0, 10)}）` : ''}：${n.currentState.trim()}`);
  for (const m of n.metrics ?? []) lines.push(`指标 ${m.name}：${formatMetric(m.value, m.target == null ? m.unit : null)}${m.target != null ? ' / ' + formatMetric(m.target, m.unit) : ''}${m.updatedAt ? `（${m.updatedAt.slice(0, 10)}）` : ''}`);
  for (const l of n.links ?? []) lines.push(`成果物：${l.title ? l.title + ' ' : ''}${l.href}`);
  return lines;
};

out.push(`# ${node.title}`, `项目：${project.name} [${project.id}] · 节点 [${node.id}] · 版本 ${node.version}`);
out.push(`状态 ${d.status} · 进度 ${d.progress}% · 负责人 ${nameOf(data.contacts, node.ownerId)}${d.dueDate ? ` · 截止 ${d.dueDate}` : ''}${node.focus ? ' · ★ 现在该做' : ''}${node.standing ? ' · ∞ 常驻目标' : ''}`);
const own = sheet(node);
if (own.length) out.push('', ...own);

const chain = store.ancestors(a).reverse();
if (chain.length) {
  out.push('', '## 上级目标（从最上层开始）');
  for (const n of chain) {
    out.push(`- ${n.title} [${n.id}]`);
    for (const l of sheet(n, { withDescription: n.parentId === null })) out.push(`  ${l.replace(/\n/g, '\n  ')}`);
  }
}

const kids = store.children(a);
if (kids.length) {
  const deps = new Map();
  for (const x of home.deps) deps.set(x.toNode, [...(deps.get(x.toNode) ?? []), x.fromNode]);
  const outline = serializeOutline(store, a, { contacts: data.contacts, year: new Date().getFullYear(), derived, deps }).split('\n').slice(1).map((l) => l.slice(2));
  out.push('', `## 下面的节点（${store.descendants(a).length}）`, ...outline);
}

const before = home.deps.filter((x) => x.toNode === a).map((x) => store.get(x.fromNode)?.title ?? x.fromNode);
const after = home.deps.filter((x) => x.fromNode === a).map((x) => store.get(x.toNode)?.title ?? x.toNode);
if (before.length) out.push('', `前置任务：${before.join('、')}`);
if (after.length) out.push(`后续任务：${after.join('、')}`);

const thread = threadOf(home.comments, a);
if (thread.length) {
  out.push('', '## 评论');
  for (const c of thread) {
    const who = c.author === 'user' ? '主人' : c.author === 'claude' ? 'Claude' : '自动';
    const state = c.needsReply ? (c.resolvedAt ? '（已结）' : c.author === 'user' ? '（等 Claude 处理）' : '（等主人回复）') : '';
    out.push(`${c.replyTo ? '  ↳ ' : '- '}${who} ${md(c.createdAt.slice(0, 10))}${state}：${c.body} [comment ${c.id}]`);
  }
}

const pending = home.changes.filter((c) => c.status === 'pending' && c.nodeId === a);
if (pending.length) out.push('', '## 待确认', ...pending.map((c) => `- ${c.field} ${JSON.stringify(c.oldValue)} → ${JSON.stringify(c.newValue)}${c.reason ? '，理由：' + c.reason : ''}`));

const ids = new Set([a, ...chain.map((n) => n.id)]);
const filed = data.library.filter((e) => e.nodeId && ids.has(e.nodeId));
if (filed.length) {
  out.push('', '## 归在这里（或上级目标）的知识和纪要');
  for (const e of filed) out.push(`### ${e.type === 'minutes' ? '纪要' : '知识'}：${e.title}${e.date ? `（${e.date}）` : ''} [library ${e.id}]`, (e.body ?? '').trim().slice(0, 1500));
}
console.log(out.join('\n'));
