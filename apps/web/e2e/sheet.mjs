// Goal sheets, comments, the library, digests and the Claude inbox, against the single-file cloud build
// with the same fake `window.claude` as e2e/cloud.mjs.
// Usage (from apps/web, after `pnpm build:cloud`): node e2e/sheet.mjs
import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fakeClaude } from './fakeClaude.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(resolve(here, '../dist-cloud/index.html'));
mkdirSync(resolve(here, 'out'), { recursive: true });

const assert = (cond, msg) => {
  if (!cond) throw new Error('ASSERT: ' + msg);
  console.log('ok  ', msg);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = createServer((req, res) => {
  if (req.url === '/favicon.ico') {
    res.writeHead(204).end();
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const URL_ = `http://127.0.0.1:${server.address().port}/index.html`;

const cloudState = (page) => page.evaluate(() => window.tsaimindCloud?.status().state).catch(() => undefined);
const waitState = async (page, want, timeout = 15000) => {
  const t0 = Date.now();
  for (;;) {
    const s = await cloudState(page);
    if (s === want) return;
    if (Date.now() - t0 > timeout) throw new Error(`cloud state is ${s}, wanted ${want}`);
    await sleep(100);
  }
};
const settled = async (page) => {
  await sleep(700);
  await waitState(page, 'ready', 5000);
};
const docOf = (page, path) => page.evaluate((p) => window.__fakeDb.docs[p], path);
const docPaths = (page, prefix) => page.evaluate((p) => Object.keys(window.__fakeDb.docs).filter((k) => k.startsWith(p)), prefix);
const waitDoc = async (page, path, pred, what, timeout = 12000) => {
  const t0 = Date.now();
  for (;;) {
    const d = await docOf(page, path);
    if (d && (await pred(d))) return d;
    if (Date.now() - t0 > timeout) throw new Error(`ASSERT: ${what} (waited ${timeout} ms for ${path})`);
    await sleep(200);
  }
};

const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium' });
const consoleErrors = [];
const attach = (page) => {
  page.on('console', (m) => {
    if (m.type() === 'error' && !/fonts\.(googleapis|gstatic)\.com/.test(m.location()?.url ?? '')) consoleErrors.push(`${m.text()} @ ${m.location()?.url ?? ''}`);
  });
  page.on('pageerror', (e) => consoleErrors.push('pageerror: ' + e.message));
  page.on('requestfailed', (r) => {
    if (!/fonts\.(googleapis|gstatic)\.com/.test(r.url())) consoleErrors.push('requestfailed: ' + r.url());
  });
};

const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
await context.addInitScript(fakeClaude, { db: true });
const page = await context.newPage();
attach(page);

try {
  // ---------- first run, open the starter project ----------
  await page.goto(URL_);
  await waitState(page, 'ready');
  await page.getByRole('heading', { name: '今天', exact: true }).waitFor({ timeout: 15000 });
  assert((await page.getByTestId('focus-list').innerText()).includes('没有标为'), '今天 has an (empty) 现在该做 section');
  await page.getByRole('link', { name: '项目', exact: true }).click();
  await page.getByText('我的第一个项目').first().click();
  await page.locator('.mm-node').first().waitFor();
  const projectId = /projects\/([^/?#]+)/.exec(page.url())?.[1];
  await settled(page);
  let doc = await docOf(page, `projects/${projectId}`);
  const rootId = doc.project.rootNodeId;
  const kids = doc.nodes.filter((n) => n.parentId === rootId).sort((a, b) => (a.rank < b.rank ? -1 : 1));
  const [first, second, third] = kids;
  assert(kids.length === 3 && !('focus' in first) && !('comments' in doc), 'starter nodes carry no sheet fields; the project document carries no comments');
  const commentsOf = async () => (await docOf(page, `comments/${projectId}`))?.comments ?? [];
  const sidebar = page.getByTestId('sidebar');
  const select = async (id) => {
    await page.locator(`.mm-node[data-node-id="${id}"]`).click();
    await page.waitForTimeout(150);
  };
  const node = async (id) => (await docOf(page, `projects/${projectId}`)).nodes.find((n) => n.id === id);

  // ---------- flags ----------
  await select(first.id);
  await sidebar.getByTestId('flag-focus').click();
  await page.waitForTimeout(200);
  assert((await page.locator(`.mm-node[data-node-id="${first.id}"] .marks`).innerText()).includes('★'), 'the map card shows ★ once the node is 现在该做');
  await select(third.id);
  await sidebar.getByTestId('flag-standing').click();
  await page.waitForTimeout(200);
  assert((await page.locator(`.mm-node[data-node-id="${third.id}"]`).innerText()).includes('常驻'), 'a standing goal shows 常驻 instead of a progress ring');
  await settled(page);
  assert((await node(first.id)).focus === true && (await node(third.id)).standing === true, 'focus and standing are stored on the nodes');

  // ---------- 现状 / 完成标准 ----------
  await select(first.id);
  await sidebar.getByTestId('state-input').fill('等供应商报价，周五前给结果');
  await sidebar.getByTestId('criteria-input').fill('拿到两家报价\n选定一家并下单');
  await sidebar.getByLabel('标题').click(); // blur the textarea
  await page.waitForTimeout(250);
  assert((await sidebar.getByTestId('state-at').innerText()).includes('更新于'), 'the sidebar says when 现状 was written');
  await settled(page);
  let n1 = await node(first.id);
  assert(n1.currentState === '等供应商报价，周五前给结果' && typeof n1.currentStateAt === 'string' && n1.doneCriteria.includes('选定一家'), '现状 (with its time) and 完成标准 are stored');

  // ---------- metrics ----------
  await sidebar.getByTestId('metric-add').click();
  await sidebar.getByLabel('指标名').fill('报价数');
  await sidebar.getByLabel('目标值').fill('2');
  await sidebar.getByLabel('单位').fill('家');
  await sidebar.getByRole('button', { name: '添加', exact: true }).click();
  await sidebar.getByLabel('报价数 的值').fill('1');
  await sidebar.getByLabel('标题').click();
  await settled(page);
  n1 = await node(first.id);
  assert(n1.metrics?.length === 1 && n1.metrics[0].value === 1 && n1.metrics[0].target === 2 && n1.metrics[0].history.length === 1, 'a metric with target, value and one history point is stored');

  // ---------- deliverables ----------
  await sidebar.getByTestId('link-add').click();
  await sidebar.getByLabel('成果物名称').fill('报价对比表');
  await sidebar.getByLabel('链接或路径').fill('https://example.com/quotes');
  await sidebar.getByRole('button', { name: '添加', exact: true }).click();
  await sidebar.getByTestId('link-add').click();
  await sidebar.getByLabel('成果物名称').fill('工作文件夹');
  await sidebar.getByLabel('链接或路径').fill('C:\\Users\\sai\\メイン作業場\\projects\\quotes');
  await sidebar.getByRole('button', { name: '添加', exact: true }).click();
  await settled(page);
  n1 = await node(first.id);
  assert(n1.links?.length === 2 && n1.links[1].href.startsWith('C:\\'), 'a web link and a local folder path are stored');
  assert((await sidebar.locator('.links a.link-main').count()) === 1 && (await sidebar.locator('.links button.link-main.path').count()) === 1, 'only the https link is rendered as a link; the path is copyable text');

  // ---------- undo covers the new fields ----------
  await sidebar.getByTestId('flag-focus').click(); // off
  await page.waitForTimeout(300);
  await page.locator('.mm-node').first().click({ position: { x: 4, y: 4 } });
  await page.keyboard.press('Control+z');
  await page.waitForTimeout(900);
  await settled(page);
  assert((await node(first.id)).focus === true, 'undo brings the ★ back (the inverse op survives storage)');

  // ---------- comments: hand something to Claude ----------
  await select(second.id);
  await sidebar.getByTestId('comment-input').fill('帮我把这个拆成三步');
  await sidebar.getByTestId('comment-for-claude').check();
  await sidebar.getByTestId('comment-send').click();
  await page.waitForTimeout(300);
  assert((await sidebar.getByTestId('comments').innerText()).includes('已交给 Claude'), 'the thread marks the request as handed to Claude');
  await settled(page);
  doc = await docOf(page, `projects/${projectId}`);
  const ask = (await commentsOf()).find((c) => c.nodeId === second.id);
  assert(ask && ask.author === 'user' && ask.needsReply === true && ask.resolvedAt === null, 'the comment is stored as an open request from the owner');
  assert(!('comments' in doc) && (await docOf(page, `comments/${projectId}`)).projectId === projectId, 'comments are their own document, apart from the project');

  // ---------- digests + guide ----------
  const now1 = await waitDoc(page, 'digest/now', (d) => d.focus?.some((i) => i.id === first.id) && d.waitingForClaude?.length === 1, 'digest/now lists the focused node and the request for Claude');
  assert(now1.kind === 'now-digest' && now1.guide === 'meta/guide' && now1.standing.some((s) => s.id === third.id) && now1.metrics.some((m) => m.name === '报价数'), 'digest/now also carries standing goals and metrics');
  const pd = await waitDoc(page, `digest/${projectId}`, (d) => d.outline?.includes('★') && d.outline.includes('∞'), 'the project digest outline marks ★ and ∞');
  const sheet = pd.sheets.find((s) => s.id === first.id);
  assert(sheet && sheet.currentState.includes('报价') && sheet.doneCriteria.includes('下单') && sheet.links.length === 2 && pd.comments.some((c) => c.id === ask.id), 'the project digest carries the sheet and the open comment');
  const guide = await docOf(page, 'meta/guide');
  assert(guide && guide.text.includes('inbox') && guide.v >= 1, 'meta/guide is written for Claude sessions');
  const digestWrites = await page.evaluate(() => window.__dbWrites.filter((w) => w.path.startsWith('digest/')).length);
  await sleep(5200);
  assert((await page.evaluate(() => window.__dbWrites.filter((w) => w.path.startsWith('digest/')).length)) === digestWrites, 'digests are not rewritten while nothing changes');

  // ---------- inbox: a request from a Claude session outside the page ----------
  const due = new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10);
  const stamp = new Date().toISOString();
  await page.evaluate(
    ({ projectId, firstId, secondId, askId, due, stamp }) =>
      window.__fakeDb.externalSet('inbox/req1', {
        id: 'req1',
        from: 'claude',
        note: '晨间整理',
        createdAt: stamp,
        updatedAt: stamp,
        ops: [
          { op: 'create_node', projectId, title: 'SSO 证书三天后到期', focus: true, dueDate: due, doneCriteria: '新证书生效', ref: 'sso' },
          { op: 'comment', nodeId: '$sso', body: '续一年还是三年？', needsReply: true },
          { op: 'update_node', nodeId: firstId, patch: { current_state: '已收到第一家报价', due_date: due } },
          { op: 'reply', commentId: askId, body: '拆好了：询价、比价、下单' },
          { op: 'create_node', parentId: secondId, title: '询价', ref: 'a' },
          { op: 'metric', nodeId: firstId, name: '报价数', value: 2 },
          { op: 'update_node', nodeId: 'no-such-node', patch: { title: 'x' } },
        ],
      }),
    { projectId, firstId: first.id, secondId: second.id, askId: ask.id, due, stamp },
  );
  const receipt = await waitDoc(page, 'inbox/req1', (d) => d.status && d.status !== 'queued', 'the page applies the inbox request and writes a receipt');
  assert(receipt.status === 'partial' && receipt.results.length === 7, `receipt status is partial with a result per op (${receipt.status})`);
  assert(receipt.results[0].status === 'applied' && receipt.results[0].nodeId === 'req1-n0', 'create_node applied with a deterministic id');
  assert(receipt.results[2].status === 'pending' && receipt.results[2].changeIds?.length === 1, 'the due-date edit went to 待确认, the rest of that patch applied');
  assert(receipt.results[6].ok === false && /not found/.test(receipt.results[6].message), 'an op on a missing node is reported, not thrown');
  assert((await page.locator('.toast').allInnerTexts()).some((t) => t.includes('Claude 送来的改动')), 'a toast tells the owner what Claude sent');
  await settled(page);
  doc = await docOf(page, `projects/${projectId}`);
  const sso = doc.nodes.find((n) => n.id === 'req1-n0');
  assert(sso && sso.focus === true && sso.doneCriteria === '新证书生效' && sso.parentId === rootId, 'the new node is in the stored project, under the root');
  assert(doc.nodes.find((n) => n.id === first.id).currentState === '已收到第一家报价' && doc.nodes.find((n) => n.id === first.id).dueDate !== due, '现状 changed directly; the due date waits for confirmation');
  assert(doc.changes.some((c) => c.nodeId === first.id && c.field === 'dueDate' && c.status === 'pending'), 'a pending change exists for the due date');
  let comments = await commentsOf();
  assert(comments.find((c) => c.id === ask.id).resolvedAt && comments.some((c) => c.replyTo === ask.id && c.author === 'claude'), "Claude's reply closed the owner's request");
  assert(doc.nodes.find((n) => n.id === first.id).metrics[0].value === 2, 'the metric op recorded the new value');
  assert(doc.nodes.some((n) => n.id === 'req1-n4' && n.parentId === second.id), 'a child was created under an existing node');
  // the same request again (another device saw it at the same moment) changes nothing
  const nodesBefore = doc.nodes.length;
  const commentsBefore = comments.length;
  await page.evaluate((stamp) => window.__fakeDb.externalSet('inbox/req1', { ...window.__fakeDb.docs['inbox/req1'], status: 'queued', results: undefined, updatedAt: stamp }), new Date().toISOString());
  await sleep(1500);
  await page.reload();
  await waitState(page, 'ready');
  await sleep(1800);
  doc = await docOf(page, `projects/${projectId}`);
  assert(doc.nodes.length === nodesBefore && (await commentsOf()).length === commentsBefore, 'applying the same request twice does not duplicate nodes or comments');

  // ---------- 今天: 等我回复 + 现在该做 ----------
  await page.goto(URL_ + '#/');
  await page.getByRole('heading', { name: '今天', exact: true }).waitFor();
  const q = page.getByTestId('questions');
  await q.waitFor();
  assert((await q.innerText()).includes('续一年还是三年？'), "Claude's question shows under 等我回复");
  const focusText = await page.getByTestId('focus-list').innerText();
  assert(focusText.includes('SSO 证书三天后到期') && focusText.includes('想清楚这个项目要达成什么'), '现在该做 lists both focused nodes');
  await q.locator('textarea').fill('续三年');
  await q.getByRole('button', { name: '回复', exact: true }).click();
  await page.waitForTimeout(600);
  assert((await page.getByTestId('questions').count()) === 0, 'answering removes the card');
  await settled(page);
  comments = await commentsOf();
  const answer = comments.find((c) => c.body === '续三年');
  assert(answer && answer.author === 'user' && comments.find((c) => c.id === answer.replyTo).resolvedAt, 'the answer is stored and the question is closed');
  await waitDoc(page, 'digest/now', (d) => d.waitingForOwner.length === 0 && d.pending.length === 1 && d.focus.length === 2, 'digest/now follows: nothing waits for the owner, one change is pending');

  // ---------- library ----------
  await page.getByRole('link', { name: '资料库' }).click();
  await page.getByTestId('library').waitFor();
  await page.getByTestId('lib-new').click();
  await page.getByTestId('lib-editor').waitFor();
  await page.getByTestId('lib-title').fill('Deal 的冷却期规则');
  await page.getByTestId('lib-body').fill('同一商品两次 Deal 之间至少隔 14 天。\n折扣不超过上一档一半时可以只隔 7 天。');
  await page.getByTestId('lib-save').click();
  await settled(page);
  const libPaths = await docPaths(page, 'library/');
  assert(libPaths.length === 1, 'one library document was written');
  const k1 = await docOf(page, libPaths[0]);
  assert(k1.type === 'knowledge' && k1.title === 'Deal 的冷却期规则' && k1.body.includes('14 天') && k1.id === libPaths[0].split('/')[1], 'the library document is the entry itself (flat)');
  // Claude writes minutes straight into the collection (no updatedAt on purpose)
  await page.evaluate(
    ({ projectId, nodeId }) => window.__fakeDb.externalSet('library/ext-minutes-1', { id: 'ext-minutes-1', type: 'minutes', title: '供应商周会', body: '结论\n- 报价周五前给', date: '2026-12-09', tags: ['供应商'], people: '王芳、陈小明', nodeId, projectId, source: 'claude' }),
    { projectId, nodeId: first.id },
  );
  await page.getByTestId('lib-tab-minutes').click();
  await page.getByTestId('lib-row-ext-minutes-1').waitFor({ timeout: 5000 });
  assert((await page.getByTestId('lib-row-ext-minutes-1').innerText()).includes('经 Claude'), 'minutes written by Claude appear without a reload');
  await page.getByTestId('lib-row-ext-minutes-1').click();
  await page.getByText(/归在：/).waitFor();
  // the names load a moment after the entry opens
  const filedUnder = await page
    .locator('.lib-link', { hasText: '我的第一个项目' })
    .waitFor({ timeout: 5000 })
    .then(() => true, () => false);
  assert(filedUnder, 'the entry shows the node it is filed under');
  await page.getByTestId('lib-tab-metrics').click();
  assert((await page.getByTestId('lib-metrics').innerText()).includes('报价数'), 'the metrics tab collects KPIs from the projects');
  await waitDoc(page, 'digest/now', (d) => d.library.knowledge === 1 && d.library.minutes === 1, 'digest/now counts the library');
  // the node lists what is filed under it
  await page.goto(`${URL_}#/projects/${projectId}?node=${first.id}`);
  await page.getByTestId('lib-links').waitFor();
  await page.waitForTimeout(400);
  assert((await page.getByTestId('lib-links').innerText()).includes('供应商周会'), 'the node sidebar lists the minutes filed under it');
  await page.screenshot({ path: 'e2e/out/sheet-desktop.png' });

  // ---------- a project document from before this version still loads ----------
  await page.evaluate(() => {
    const now = new Date().toISOString();
    const n = (id, parentId, title, rank, extra = {}) => ({ id, projectId: 'old1', parentId, rank, title, description: '', kind: parentId ? 'task' : 'goal', ownerId: null, status: 'todo', progress: 0, progressMode: 'auto', startDate: null, dueDate: null, dateMode: 'auto', estimateHours: null, priority: 3, tags: [], lastNudgedAt: null, version: 1, createdAt: now, updatedAt: now, deletedAt: null, ...extra });
    window.__fakeDb.externalSet('projects/old1', { project: { id: 'old1', name: '旧版项目', rootNodeId: 'o_root', createdAt: now, archivedAt: null }, nodes: [n('o_root', null, '旧版项目', 'V'), n('o_a', 'o_root', '旧任务', 'V', { dueDate: '2026-01-05' }), n('o_c', 'o_root', '要删掉的一组', 'k'), n('o_d', 'o_c', '组里的任务', 'V')], dependencies: [], changes: [], batches: [], activity: [], opLog: [], serverSeq: 0, updatedAt: now });
  });
  await page.goto(`${URL_}#/projects/old1?node=o_a`);
  await page.locator('.mm-node[data-node-id="o_a"]').waitFor({ timeout: 8000 });
  await page.getByTestId('sidebar').getByTestId('flag-focus').click();
  await settled(page);
  const old = await docOf(page, 'projects/old1');
  assert(old.nodes.find((n) => n.id === 'o_a').focus === true && !('comments' in old), 'an old document loads, takes a new field and is written back');

  // ---------- deleting a branch asks inside the page (the artifact frame refuses window.confirm) ----------
  await page.evaluate(() => {
    window.confirm = () => false;
  });
  const liveOld = async (id) => {
    const n = (await docOf(page, 'projects/old1')).nodes.find((x) => x.id === id);
    return !!n && !n.deletedAt;
  };
  await page.locator('.mm-node[data-node-id="o_c"]').click();
  await page.keyboard.press('Delete');
  const delAsk = page.locator('.toast', { hasText: '要删掉的一组' });
  await delAsk.waitFor({ timeout: 3000 });
  await delAsk.getByRole('button', { name: '取消' }).click();
  await settled(page);
  assert(await liveOld('o_c'), '取消 keeps the branch');
  await page.locator('.mm-node[data-node-id="o_c"]').click();
  await page.keyboard.press('Delete');
  await page.locator('.toast', { hasText: '要删掉的一组' }).getByRole('button', { name: '删除' }).click();
  await settled(page);
  assert(!(await liveOld('o_c')) && !(await liveOld('o_d')), 'Delete on a branch asks in the page, and 删除 removes it with its children');

  // ---------- phone ----------
  const phone = await context.newPage();
  attach(phone);
  await phone.setViewportSize({ width: 390, height: 844 });
  await phone.goto(URL_);
  await phone.getByTestId('phone-today').waitFor({ timeout: 15000 });
  await phone.getByTestId('phone-focus').waitFor();
  assert((await phone.getByTestId('focus-label').innerText()).includes('现在该做 · 3'), 'phone 今天 lists the three focused nodes');
  assert((await phone.getByTestId('tabbar').innerText()).includes('资料'), 'the tab bar has the 资料 tab');
  await phone.getByTestId('focus-req1-n0').locator('button').first().click();
  await phone.getByTestId('phone-node').waitFor();
  assert((await phone.getByTestId('flag-focus').getAttribute('aria-pressed')) === 'true', 'the phone node page shows the ★ flag on');
  assert((await phone.getByTestId('comments').innerText()).includes('续三年'), 'the phone node page shows the thread');
  await phone.getByTestId('state-input').fill('已提交续签申请');
  await phone.getByTestId('node-title').click();
  await sleep(900);
  await phone.getByTestId('tab-资料').click();
  await phone.getByTestId('phone-library').waitFor();
  await phone.getByTestId('lib-row-' + libPaths[0].split('/')[1]).click();
  await phone.getByTestId('phone-library-entry').waitFor();
  assert((await phone.getByTestId('lib-title').inputValue()) === 'Deal 的冷却期规则', 'the phone opens a library entry');
  await phone.screenshot({ path: 'e2e/out/sheet-phone.png' });
  await sleep(1200);
  // each page has its own copy of the fake store: read the phone's
  assert((await docOf(phone, `projects/${projectId}`)).nodes.find((n) => n.id === 'req1-n0').currentState === '已提交续签申请', 'an edit made on the phone page is stored');

  assert(consoleErrors.length === 0, `zero console errors (${consoleErrors.join(' | ') || 'clean'})`);
  console.log('\nSHEET E2E PASSED');
} catch (e) {
  console.error('\nSHEET E2E FAILED:', e.message);
  if (consoleErrors.length) console.error('console errors:', consoleErrors.join('\n'));
  try {
    await page.screenshot({ path: 'e2e/out/sheet-failed.png' });
  } catch {
    /* ignore */
  }
  process.exitCode = 1;
} finally {
  await browser.close();
  server.close();
}
