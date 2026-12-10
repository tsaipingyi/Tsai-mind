// Version skew against the previous cloud build, on one shared store:
//   1. documents written by the previous page load in this build with the same nodes, rollup and 今天
//   2. merely opening this build rewrites no plan document (it only adds digest/* and meta/guide)
//   3. a page still running the previous build keeps the new node fields when it writes a project
//      whole, and cannot touch comments (they live in comments/<projectId>)
// Usage (from apps/web, after `pnpm build:cloud`):
//   node e2e/upgrade.mjs <path to the previous build's dist-cloud/index.html>
import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { fakeClaude } from './fakeClaude.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const oldPath = process.argv[2];
if (!oldPath) {
  console.error('usage: node e2e/upgrade.mjs <previous dist-cloud/index.html>');
  process.exit(1);
}
const newHtml = readFileSync(resolve(here, '../dist-cloud/index.html'));
const oldHtml = readFileSync(resolve(oldPath));

const assert = (cond, msg) => {
  if (!cond) throw new Error('ASSERT: ' + msg);
  console.log('ok  ', msg);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const server = createServer((req, res) => {
  if (req.url === '/favicon.ico') {
    res.writeHead(204).end();
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(req.url.startsWith('/old.html') ? oldHtml : newHtml);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const ORIGIN = `http://127.0.0.1:${server.address().port}`;
const OLD = `${ORIGIN}/old.html`;
const NEW = `${ORIGIN}/index.html`;

const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium' });
const consoleErrors = [];
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
await context.addInitScript(fakeClaude, { db: true });
const page = await context.newPage();
page.on('console', (m) => {
  if (m.type() === 'error' && !/fonts\.(googleapis|gstatic)\.com/.test(m.location()?.url ?? '')) consoleErrors.push(`${m.text()} @ ${m.location()?.url ?? ''}`);
});
page.on('pageerror', (e) => consoleErrors.push('pageerror: ' + e.message));

const waitReady = async (timeout = 15000) => {
  const t0 = Date.now();
  for (;;) {
    const s = await page.evaluate(() => window.tsaimindCloud?.status().state).catch(() => undefined);
    if (s === 'ready') return;
    if (Date.now() - t0 > timeout) throw new Error(`cloud state is ${s}, wanted ready`);
    await sleep(100);
  }
};
const settled = async () => {
  await sleep(900);
  await waitReady(5000);
};
const open = async (url) => {
  await page.goto(url);
  await waitReady();
  await sleep(600);
};
// the page's own REST surface (fetch is routed to the in-page server)
const api = async (method, url, body) => {
  const r = await page.evaluate(
    async ({ method, url, body }) => {
      const res = await fetch(url, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
      const t = await res.text();
      try {
        return { ok: res.ok, status: res.status, body: JSON.parse(t) };
      } catch {
        return { ok: res.ok, status: res.status, body: t };
      }
    },
    { method, url, body },
  );
  if (!r.ok) throw new Error(`${method} ${url} → ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`);
  return r.body;
};
const docs = () => page.evaluate(() => JSON.parse(JSON.stringify(window.__fakeDb.docs)));
const op = (projectId, type, rest) => ({ opId: randomUUID(), clientId: 'upgrade-test', projectId, actor: 'user', at: new Date().toISOString(), type, ...rest });
const applyOps = async (projectId, ops) => {
  const out = await api('POST', `/api/projects/${projectId}/ops`, { ops });
  const bad = out.results.filter((r) => !r.ok);
  if (bad.length) throw new Error('op failed: ' + JSON.stringify(bad).slice(0, 400));
  return out;
};
const view = async (projectId) => {
  const d = await api('GET', `/api/projects/${projectId}`);
  const today = await api('GET', '/api/today');
  const ids = (list) => list.map((i) => i.node.id).sort();
  return { detail: d, today: { overdue: ids(today.overdue), dueToday: ids(today.dueToday), dueTomorrow: ids(today.dueTomorrow), pending: today.pending.map((c) => c.id).sort() } };
};
const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

try {
  // ---------- 1. the previous build writes a realistic store ----------
  await open(OLD);
  await api('POST', '/api/contacts', { name: '王芳', company: '供应商A', email: 'wang@example.com' });
  await api('POST', '/api/contacts', { name: '陈小明' });
  const outline = [
    `- 平台对接 @王芳 ${day(-6)}–${day(4)} in_progress`,
    `  - 账号权限交接 @陈小明 ${day(-6)}–${day(-2)}`,
    `  - 广告报表口径确认 ${day(-1)}–${day(0)} in_progress 40%`,
    `  - 定价规则梳理 ${day(1)}–${day(4)}`,
    `- ◆ 年末大促上线 ${day(12)}`,
    `- 素材准备 ${day(2)}–${day(9)}`,
    `  - 主图重拍 @王芳 ${day(2)}–${day(6)}`,
    `  - A+ 页面文案 ${day(5)}–${day(9)}`,
    `- § 交接时前任留下的注意事项`,
  ].join('\n');
  const made = await api('POST', '/api/projects', { name: '日本站运营接手', outline });
  const pid = made.project?.id ?? made.id;
  let before = await view(pid);
  const byTitle = (d, t) => d.nodes.find((n) => n.title === t);
  const milestone = byTitle(before.detail, '年末大促上线');
  const pricing = byTitle(before.detail, '定价规则梳理');
  const handover = byTitle(before.detail, '账号权限交接');
  const copy = byTitle(before.detail, 'A+ 页面文案');
  const report = byTitle(before.detail, '广告报表口径确认');
  assert(milestone && pricing && handover && copy && report && byTitle(before.detail, '主图重拍').ownerId, 'the previous build created the project from an outline (owners, dates, a milestone)');
  await api('POST', '/api/dependencies', { fromNode: byTitle(before.detail, '主图重拍').id, toNode: copy.id });
  await applyOps(pid, [
    op(pid, 'update_node', { nodeId: handover.id, patch: { status: 'done' } }),
    op(pid, 'update_node', { nodeId: pricing.id, patch: { anchorId: milestone.id, offsetDays: 5 } }),
    op(pid, 'update_node', { nodeId: report.id, patch: { description: '口径以 Seller Central 的下载报表为准。', tags: ['广告'], priority: 1 } }),
    op(pid, 'delete_node', { nodeId: byTitle(before.detail, '交接时前任留下的注意事项').id }),
  ]);
  // the in-page assistant proposes a due-date change: a pending change and a chat document
  const session = await api('POST', '/api/assistant/sessions', { projectId: pid });
  await api('POST', `/api/assistant/sessions/${session.id}/messages`, { text: '把第一个任务顺延一下', projectId: pid });
  await settled();
  before = await view(pid);
  const stored = await docs();
  const planPaths = Object.keys(stored).filter((k) => /^(projects|chats)\//.test(k) || k === 'meta/contacts');
  assert(before.today.pending.length === 1 && Object.keys(stored).some((k) => k.startsWith('chats/')), 'the previous build stored a pending change and a chat');
  assert(byTitle(before.detail, '定价规则梳理').anchorId === milestone.id && before.detail.dependencies.length === 1, 'the previous build stored a milestone-relative date and a dependency');
  assert(!Object.keys(stored).some((k) => /^(digest|comments|library|inbox)\//.test(k) || k === 'meta/guide'), 'the previous build wrote none of the new collections');

  // ---------- 2. this build opens the same store ----------
  await open(NEW);
  const after = await view(pid);
  const oldNodes = before.detail.nodes;
  const sameNodes = oldNodes.every((o) => {
    const n = after.detail.nodes.find((x) => x.id === o.id);
    return n && Object.keys(o).every((k) => same(o[k], n[k]));
  });
  assert(after.detail.nodes.length === oldNodes.length && sameNodes, 'every node reads back the same, field for field');
  assert(same(before.detail.derived, after.detail.derived) && same(before.detail.criticalPath, after.detail.criticalPath), 'rollup (progress, dates, status) and the critical path are unchanged');
  assert(same(before.detail.dependencies, after.detail.dependencies) && same(before.detail.pendingChanges, after.detail.pendingChanges), 'dependencies and pending changes are unchanged');
  assert(same(before.today, after.today), '今天 lists the same overdue / due / pending items');
  assert((await api('GET', '/api/projects')).length === 2 && (await api('GET', '/api/contacts')).length === 2, 'both projects and both contacts are there');
  // digests are debounced a few seconds behind
  await sleep(6500);
  await waitReady(5000);
  let now = await docs();
  assert(planPaths.every((k) => same(stored[k], now[k])), 'opening this build rewrote no project, chat or contacts document');
  assert(now['digest/now']?.kind === 'now-digest' && now[`digest/${pid}`]?.kind === 'project-digest' && typeof now['meta/guide']?.text === 'string', 'it added digest/now, a digest per project and meta/guide');
  assert(now['digest/now'].pending.length === 1 && now['digest/now'].due.length >= 3, 'the digest of the old data carries the pending change and the due list');

  // ---------- 3. new fields, a comment and a library entry ----------
  await applyOps(pid, [
    op(pid, 'update_node', {
      nodeId: report.id,
      patch: {
        focus: true,
        doneCriteria: '三张报表的口径写成一页，双方确认',
        currentState: '已对齐两张',
        links: [{ title: '口径文档', href: 'https://example.com/doc' }],
        metrics: [{ id: 'm1', name: 'ACOS', unit: '%', target: 18, value: 22.5, updatedAt: new Date().toISOString(), history: [{ date: day(0), value: 22.5 }] }],
      },
    }),
    op(pid, 'update_node', { nodeId: byTitle(after.detail, '素材准备').id, patch: { standing: true } }),
  ]);
  const comment = await api('POST', `/api/nodes/${report.id}/comments`, { body: '第三张报表按哪个口径？', needsReply: true });
  const entry = await api('POST', '/api/library', { type: 'knowledge', title: '报表口径', body: '以 Seller Central 下载报表为准。', nodeId: report.id, projectId: pid });
  await settled();
  now = await docs();
  const storedReport = () => now[`projects/${pid}`].nodes.find((n) => n.id === report.id);
  assert(storedReport().focus === true && storedReport().metrics[0].value === 22.5 && !('comments' in now[`projects/${pid}`]), 'the new fields are stored on the node; the project document carries no comments');
  assert(now[`comments/${pid}`]?.comments.length === 1 && now[`library/${entry.id}`]?.title === '报表口径', 'the comment and the library entry are documents of their own');
  const commentsDoc = now[`comments/${pid}`];
  const libraryDoc = now[`library/${entry.id}`];

  // ---------- 4. a page still on the previous build edits the same project ----------
  await open(OLD);
  const seenByOld = await view(pid);
  assert(seenByOld.detail.nodes.length === after.detail.nodes.length && byTitle(seenByOld.detail, '广告报表口径确认').focus === true, 'the previous build loads the newer documents');
  await applyOps(pid, [
    op(pid, 'update_node', { nodeId: report.id, patch: { status: 'done', title: '广告报表口径确认（完成）' } }),
    op(pid, 'update_node', { nodeId: copy.id, patch: { priority: 2 } }),
  ]);
  await api('PATCH', `/api/contacts/${(await api('GET', '/api/contacts'))[0].id}`, { notes: '周五前回报价' });
  await settled();
  now = await docs();
  const r = storedReport();
  assert(r.title === '广告报表口径确认（完成）' && r.status === 'done', 'the previous build wrote its edit');
  assert(r.focus === true && r.doneCriteria.includes('三张报表') && r.currentState === '已对齐两张' && r.links.length === 1 && r.metrics[0].history.length === 1, 'the node it edited kept 现在该做, 完成标准, 现状, the link and the metric');
  assert(now[`projects/${pid}`].nodes.find((n) => n.title === '素材准备').standing === true, 'a node it did not touch kept its flag');
  assert(same(now[`comments/${pid}`], commentsDoc) && same(now[`library/${entry.id}`], libraryDoc) && typeof now['meta/guide']?.text === 'string', 'comments, the library and the guide were left alone');

  // ---------- 5. back on this build ----------
  await open(NEW);
  const final = await view(pid);
  assert(final.detail.comments.some((c) => c.id === comment.id && c.needsReply && !c.resolvedAt), 'the open question is still there');
  const questions = await api('GET', '/api/today');
  assert(questions.focus.length === 0 && questions.questions.forClaude.length === 1, '今天: the finished node left 现在该做; the question handed to Claude is still open');
  await sleep(5500);
  now = await docs();
  assert(now[`digest/${pid}`].outline.includes('广告报表口径确认（完成）') && now['digest/now'].waitingForClaude.length === 1, 'the digests follow the edit made by the previous build');

  assert(consoleErrors.length === 0, `zero console errors on either build (${consoleErrors.join(' | ') || 'clean'})`);
  console.log('\nUPGRADE E2E PASSED');
} catch (e) {
  console.error('\nUPGRADE E2E FAILED:', e.message);
  if (consoleErrors.length) console.error('console errors:', consoleErrors.join('\n'));
  process.exitCode = 1;
} finally {
  await browser.close();
  server.close();
}
