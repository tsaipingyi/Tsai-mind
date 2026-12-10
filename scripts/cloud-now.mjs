#!/usr/bin/env node
// What matters now, across every project, as plain Markdown — the first thing to read before asking
// the owner anything. Built from the full documents with the real date (the app's own digest/now
// document carries the same lists, as of the last time the page was open).
// Usage: node scripts/cloud-now.mjs <dir> [--date YYYY-MM-DD] [--json]
import { addDays, buildNowDigest, formatMetric } from '../packages/core/dist/index.js';
import { flag, loadDir, md } from './lib/cloud-docs.mjs';

const [dir, ...flags] = process.argv.slice(2);
if (!dir) {
  console.error('usage: node scripts/cloud-now.mjs <dir> [--date YYYY-MM-DD] [--json]');
  process.exit(1);
}
const data = loadDir(dir, { date: flag(flags, '--date') });
const now = buildNowDigest(data.projects, { contacts: data.contacts, today: data.today, now: new Date().toISOString(), library: data.library });
const queued = data.inbox.filter((r) => !r.status || r.status === 'queued');
if (flags.includes('--json')) {
  process.stdout.write(JSON.stringify({ ...now, queuedInbox: queued.map((r) => ({ id: r.id, note: r.note ?? null, ops: (r.ops ?? []).length })) }, null, 1));
  process.exit(0);
}

const tomorrow = addDays(data.today, 1);
const where = (i) => `${i.projectName}${i.path ? ' / ' + i.path : ''}`;
const dueText = (i) => {
  if (!i.dueDate) return '';
  if (i.dueDate < data.today) return ` · ${md(i.dueDate)} 已逾期`;
  if (i.dueDate === data.today) return ' · 今天到期';
  if (i.dueDate === tomorrow) return ' · 明天到期';
  return ` · ${md(i.dueDate)}`;
};
const item = (i) => `- ${i.title}（${where(i)}）· ${i.owner}${dueText(i)} [${i.id}]`;
const out = [`# Tsai Mind · ${data.today}（${data.tz}）`];
const section = (title, lines) => {
  if (lines.length) out.push('', `## ${title}（${lines.length}）`, ...lines);
};
section('现在该做', now.focus.map(item));
section('等主人回复（Claude 提的问题）', now.waitingForOwner.map((q) => `- ${q.nodeTitle}（${q.projectName}）：${q.body} [comment ${q.commentId}]`));
section('主人交给 Claude 的', now.waitingForClaude.map((q) => `- ${q.nodeTitle}（${q.projectName}）：${q.body} [comment ${q.commentId} · node ${q.nodeId}]`));
section('待确认的改动', now.pending.map((p) => `- ${p.nodeTitle}（${p.projectName}）：${p.field} ${JSON.stringify(p.oldValue)} → ${JSON.stringify(p.newValue)}${p.reason ? '，理由：' + p.reason : ''}`));
section('已逾期', now.due.filter((i) => i.dueDate < data.today).map(item));
section('今天到期', now.due.filter((i) => i.dueDate === data.today).map(item));
section('明天到期', now.due.filter((i) => i.dueDate === tomorrow).map(item));
section('14 天内到期', now.due.filter((i) => i.dueDate > tomorrow).map(item));
section('常驻目标', now.standing.map((s) => `- ${s.title}（${s.projectName}）· 未完成的子任务 ${s.openChildren} [${s.id}]`));
section('指标', now.metrics.map((m) => `- ${m.name}：${formatMetric(m.value, m.target == null ? m.unit : null)}${m.target != null ? ' / ' + formatMetric(m.target, m.unit) : ''}（${m.projectName} / ${m.nodeTitle}）`));
section('还没被页面处理的 inbox 请求', queued.map((r) => `- ${r.id}：${r.note ?? ''}（${(r.ops ?? []).length} 条 op）`));
out.push('', `## 项目（${now.projects.length}）`, ...now.projects.map((p) => `- ${p.name}：未完成 ${p.open}，逾期 ${p.overdue}，现在该做 ${p.focus} [${p.id}]`));
out.push('', `资料库：知识 ${now.library.knowledge} 条，纪要 ${now.library.minutes} 条。`);
if (now.focus.length + now.due.length + now.waitingForOwner.length + now.waitingForClaude.length + now.pending.length === 0) out.push('', '没有标出来的急事，也没有 14 天内到期的任务。');
console.log(out.join('\n'));
