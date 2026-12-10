// Smoke check for the single-file cloud build (dist-cloud/index.html): the page is served by a tiny
// static server and gets a fake `window.claude` (db persisted to localStorage, a scripted `sample`,
// a recording `downloads`) via page.addInitScript — the same shapes the artifact runtime provides.
// Usage (from apps/web, after `pnpm build:cloud`): node e2e/cloud.mjs
import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fakeClaude } from './fakeClaude.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(resolve(here, '../dist-cloud/index.html'));

const assert = (cond, msg) => {
  if (!cond) throw new Error('ASSERT: ' + msg);
  console.log('ok  ', msg);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- static server ----
const server = createServer((req, res) => {
  if (req.url === '/favicon.ico') {
    res.writeHead(204).end();
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const URL_ = `http://127.0.0.1:${server.address().port}/index.html`;

// ---- helpers ----
const cloudState = (page) => page.evaluate(() => window.tsaimindCloud?.status().state).catch(() => undefined); // undefined while the page navigates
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
  // wait for pending writes to land (debounce 400 ms + fake latency)
  await sleep(700);
  await waitState(page, 'ready', 5000);
};
const badgeCount = async (page) => {
  const t = (await page.getByTestId('pending-toggle').innerText()).replace(/\s+/g, '');
  const m = /待确认(\d+)/.exec(t);
  return m ? Number(m[1]) : 0;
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

let context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
await context.addInitScript(fakeClaude, { db: true });
let page = await context.newPage();
attach(page);

try {
  // ---- first run: empty store → starter project, status ready, no demo banner ----
  await page.goto(URL_);
  await waitState(page, 'ready');
  assert(true, 'status reaches ready');
  await page.getByRole('heading', { name: '今天', exact: true }).waitFor({ timeout: 15000 });
  assert(!(await page.locator('.demo-banner').isVisible().catch(() => false)), 'demo banner hidden in cloud mode');
  const pill = page.locator('[data-testid="cloud-status"]').first();
  assert(await pill.isVisible(), `status pill visible: ${(await pill.innerText()).trim()}`);
  await settled(page);
  const writes = await page.evaluate(() => window.__dbWrites.map((w) => w.path));
  assert(writes.includes('meta/account') && writes.some((p) => p.startsWith('projects/')), `first run wrote meta/account + a project doc (${writes.join(', ')})`);
  const accountDoc = await page.evaluate(() => window.__fakeDb.docs['meta/account']);
  assert(accountDoc.firstRun === true && accountDoc.account?.name === '蔡', 'meta/account has firstRun=true and the seed name');

  await page.getByRole('link', { name: '项目' }).click();
  await page.getByText('我的第一个项目').first().waitFor();
  assert(true, 'project list shows the starter project 我的第一个项目');
  await page.getByText('我的第一个项目').first().click();
  await page.locator('.mm-node').first().waitFor();
  await page.waitForTimeout(300);
  const nodesBefore = await page.locator('.mm-node').count();
  assert(nodesBefore === 4, `starter project has root + 3 nodes (${nodesBefore})`);
  const projectId = /projects\/([^/?#]+)/.exec(page.url())?.[1];
  assert(!!projectId, `project id from url: ${projectId}`);

  // ---- create a node via Tab, then reload → persisted ----
  await page.locator('.mm-node').nth(1).click();
  await page.keyboard.press('Tab');
  await page.waitForTimeout(150);
  assert((await page.locator('.mm-node').count()) === nodesBefore + 1, 'Tab created a child node');
  await page.keyboard.type('云端节点');
  await page.keyboard.press('Enter');
  await settled(page);
  assert(await page.evaluate(() => JSON.stringify(window.__fakeDb.docs).includes('云端节点')), 'new node title is in the persisted project doc');
  const firstRunAfter = await page.evaluate(() => window.__fakeDb.docs['meta/account'].firstRun);
  assert(firstRunAfter === false, 'firstRun flipped to false after the first edit');

  await page.reload();
  await waitState(page, 'ready');
  await page.locator('.mm-node').first().waitFor({ timeout: 15000 });
  await page.waitForTimeout(300);
  assert((await page.locator('.mm-node').count()) === nodesBefore + 1, 'after reload the created node is still there (persistence)');
  assert(await page.locator('.mm-node', { hasText: '云端节点' }).first().isVisible(), 'node title survived the reload');
  const writesAfterReload = await page.evaluate(() => window.__dbWrites.length);
  await sleep(900);
  assert((await page.evaluate(() => window.__dbWrites.length)) === writesAfterReload, 'a plain reload writes nothing back (no-op writes skipped)');

  // ---- Claude via sample: streams, tool chip, pending change, approve ----
  const badgeBefore = await badgeCount(page);
  await page.getByTestId('chat-toggle').click();
  const panel = page.getByTestId('chat-panel');
  await panel.waitFor();
  await panel.getByText('claude.ai 内置').waitFor({ timeout: 10000 });
  assert(true, 'assistant status shows the claude.ai model label');
  await panel.getByLabel('消息').fill('把第一个任务延后一周');
  await panel.getByLabel('消息').press('Enter');
  await panel.getByTestId('tool-chip').waitFor({ timeout: 15000 });
  const chipLabel = await panel.locator('.tool-chip-label').first().innerText();
  assert(chipLabel.includes('update_node') && chipLabel.includes('待确认'), `tool chip: ${chipLabel}`);
  await page.waitForTimeout(800);
  const reply = await panel.locator('.chat-md').last().innerText();
  assert(reply.includes('截止日'), `streamed reply rendered: ${reply.slice(0, 40)}…`);
  const call = await page.evaluate(() => window.__sampleCalls[0]);
  assert(call.cache === false && call.modelTier === 'default' && call.tools.includes('get_tree') && call.tools.includes('update_node'), `sample called with cache:false, tools (${call.tools.length})`);
  assert(Array.isArray(call.input) && call.input[0].role === 'user' && call.input[0].content.includes('今天是') && call.input[0].content.includes('我的第一个项目'), 'leading user turn carries instructions + outline');
  assert(call.input[call.input.length - 1].content === '把第一个任务延后一周', 'last turn is the new user message');
  const toolResult = await page.evaluate(() => window.__lastToolResult);
  assert(toolResult && toolResult.status === 'pending', `update_node result is pending: ${JSON.stringify(toolResult).slice(0, 80)}`);
  const badgeAfter = await badgeCount(page);
  assert(badgeAfter === badgeBefore + 1, `待确认 badge incremented to ${badgeAfter}`);
  await settled(page);
  const chatDocs = await page.evaluate(() => Object.keys(window.__fakeDb.docs).filter((k) => k.startsWith('chats/')));
  assert(chatDocs.length === 1, 'chat session persisted as chats/<id>');
  const chatDoc = await page.evaluate((k) => window.__fakeDb.docs[k], chatDocs[0]);
  assert(chatDoc.messages.length === 2 && chatDoc.messages[1].toolCalls?.length === 1, 'user + assistant messages (with the tool call) stored in the chat doc');
  await page.screenshot({ path: 'e2e/out/cloud-chat.png' });
  await page.keyboard.press('Escape');

  // approve from the pending panel → change applied, badge decremented
  await page.getByTestId('pending-toggle').click();
  const pp = page.getByTestId('pending-panel');
  await pp.waitFor();
  await pp.getByRole('button', { name: '确认', exact: true }).first().click();
  await page.getByText('已确认 1 项').waitFor({ timeout: 5000 });
  await page.waitForTimeout(400);
  assert((await badgeCount(page)) === badgeAfter - 1, '待确认 badge decremented after approval');
  await pp.getByRole('button', { name: '关闭' }).click();
  await settled(page);
  const pdoc = await page.evaluate((id) => window.__fakeDb.docs['projects/' + id], projectId);
  assert(pdoc.changes.some((c) => c.status === 'approved') && pdoc.nodes.some((n) => n.dueDate), 'approved change + due date persisted in the project doc');
  assert(Array.isArray(pdoc.opLog) && pdoc.opLog.length > 0 && pdoc.opLog.every((e) => 'inverse' in e), 'opLog with inverses persisted');

  // ---- export → downloads.save ----
  const exported = await page.evaluate((id) => window.tsaimindCloud.exportOutline(id), projectId);
  const dl = await page.evaluate(() => window.__downloads);
  assert(exported === true && dl.length === 1 && dl[0].filename === '我的第一个项目.md' && dl[0].size > 20, `export called downloads.save(${dl[0]?.filename}, ${dl[0]?.size} chars)`);

  // ---- cross-device: a confirmed newer snapshot replaces the in-memory project ----
  await page.evaluate(() => {
    window.__events = [];
    window.addEventListener('tsaimind:project-changed', (e) => window.__events.push(e.detail));
  });
  await page.evaluate((id) => {
    const d = JSON.parse(JSON.stringify(window.__fakeDb.docs['projects/' + id]));
    const n = d.nodes.find((x) => x.title === '云端节点');
    n.title = '另一台设备改的';
    n.version += 1;
    d.serverSeq += 1;
    d.updatedAt = new Date(Date.now() + 1000).toISOString();
    window.__fakeDb.externalSet('projects/' + id, d);
  }, projectId);
  await page.locator('.mm-node', { hasText: '另一台设备改的' }).first().waitFor({ timeout: 5000 });
  const events = await page.evaluate(() => window.__events);
  assert(events.length === 1 && events[0].projectId === projectId, 'tsaimind:project-changed fired once and the map shows the remote edit');

  await page.getByTitle('适应窗口').click();
  await page.waitForTimeout(300);
  await page.screenshot({ path: 'e2e/out/cloud.png' });

  // settings → PATCH /api/me → meta/account written
  await page.getByRole('link', { name: '设置' }).click();
  await page.getByTestId('settings').waitFor();
  await page.getByTestId('settings').getByLabel('名字').fill('蔡先生');
  await page.getByRole('button', { name: '保存' }).click();
  await page.getByText('设置已保存').waitFor();
  await settled(page);
  assert((await page.evaluate(() => window.__fakeDb.docs['meta/account'].account.name)) === '蔡先生', 'PATCH /api/me persisted to meta/account');

  await page.close();
  await context.close();

  // ---- no artifact db (a static host like Vercel): data is kept in this browser's localStorage ----
  context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addInitScript(fakeClaude, { db: false });
  page = await context.newPage();
  attach(page);
  await page.goto(URL_);
  await waitState(page, 'local');
  const off = await page.evaluate(() => window.tsaimindCloud.status());
  assert(off.message && off.message.includes('这个浏览器'), `local message: ${off.message}`);
  const pillText = (await page.locator('[data-testid="cloud-status"]').first().innerText()).trim();
  assert(/本机/.test(pillText), `status pill says local: ${pillText}`);
  await page.getByRole('link', { name: '项目' }).click();
  await page.getByText('我的第一个项目').first().click();
  await page.locator('.mm-node').first().waitFor();
  await page.waitForTimeout(300);
  const offBefore = await page.locator('.mm-node').count();
  await page.locator('.mm-node').nth(1).click();
  await page.keyboard.press('Tab');
  await page.waitForTimeout(150);
  assert((await page.locator('.mm-node').count()) === offBefore + 1, 'local: editing works');
  await page.waitForTimeout(250);
  await page.keyboard.type('本机节点');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(300);
  assert((await page.locator('.mm-node').count()) === offBefore + 1, 'local: titled node committed with Enter');
  await page.waitForTimeout(800);
  await page.reload();
  await waitState(page, 'local');
  await page.getByRole('link', { name: '项目' }).click();
  await page.getByText('我的第一个项目').first().click();
  await page.locator('.mm-node').first().waitFor();
  await page.waitForTimeout(300);
  assert((await page.locator('.mm-node').count()) === offBefore + 1, 'local: the new node survived a reload (localStorage)');
  assert(await page.evaluate(() => !!localStorage.getItem('tsaimind.localdb')), 'local: localStorage holds the data');
  await page.getByTestId('chat-toggle').click();
  await page.getByTestId('chat-panel').getByLabel('消息').fill('你好');
  await page.getByTestId('chat-panel').getByLabel('消息').press('Enter');
  await page.getByTestId('chat-panel').getByTestId('tool-chip').waitFor({ timeout: 15000 });
  assert(true, 'local: Claude (sample) still answers');
  await page.screenshot({ path: 'e2e/out/cloud-offline.png' });

  // ---- page lock: set a password in 设置, reload → the lock screen, wrong then right password ----
  await page.getByRole('link', { name: '设置' }).click();
  await page.getByLabel('页面密码', { exact: true }).fill('测试密码 1');
  await page.getByLabel('再输一次页面密码').fill('测试密码 1');
  await page.getByRole('button', { name: '开启页面密码' }).click();
  await page.getByRole('button', { name: '更改密码' }).waitFor();
  assert(true, 'lock: password enabled in settings');
  await page.waitForTimeout(800);
  // a reload keeps the tab unlocked (sessionStorage); a new tab is a fresh open and must ask
  await page.reload();
  await waitState(page, 'local');
  assert((await page.getByTestId('lock-screen').count()) === 0, 'lock: the same tab stays unlocked across a reload');
  await page.close();
  page = await context.newPage();
  attach(page);
  await page.goto(URL_);
  await page.getByTestId('lock-screen').waitFor();
  assert((await page.locator('.mm-node, [data-testid="settings"]').count()) === 0, 'lock: nothing else is rendered behind the lock screen');
  await page.getByLabel('页面密码').fill('错的');
  await page.getByRole('button', { name: '解锁' }).click();
  await page.getByText('密码不对').waitFor();
  assert(true, 'lock: a wrong password is refused');
  await page.getByLabel('页面密码').fill('测试密码 1');
  await page.getByRole('button', { name: '解锁' }).click();
  await page.getByTestId('lock-screen').waitFor({ state: 'detached' });
  await waitState(page, 'local');
  assert((await page.getByTestId('lock-screen').count()) === 0, 'lock: the right password opens the page');
  await page.getByRole('button', { name: '锁定' }).click();
  await page.getByTestId('lock-screen').waitFor();
  assert(true, 'lock: 锁定 asks for the password again');
  await page.getByLabel('页面密码').fill('测试密码 1');
  await page.getByRole('button', { name: '解锁' }).click();
  await page.getByTestId('lock-screen').waitFor({ state: 'detached' });
  await page.getByRole('link', { name: '设置' }).click();
  await page.getByLabel('当前密码').fill('测试密码 1');
  await page.getByRole('button', { name: '取消密码' }).click();
  await page.getByRole('button', { name: '开启页面密码' }).waitFor();
  await page.waitForTimeout(800);
  await page.reload();
  await waitState(page, 'local');
  assert((await page.getByTestId('lock-screen').count()) === 0, 'lock: after 取消密码 the page opens without asking');


  // ---- db permission switched off in the viewer: offline, explained, and a button to the Permissions panel ----
  context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addInitScript(fakeClaude, { db: 'denied' });
  page = await context.newPage();
  attach(page);
  await page.goto(URL_);
  await waitState(page, 'offline');
  const denied = await page.evaluate(() => window.tsaimindCloud.status());
  assert(/权限/.test(denied.message ?? ''), `denied: the message names the permission: ${denied.message}`);
  const deniedPill = page.locator('[data-testid="cloud-status"]').first();
  assert(/离线/.test((await deniedPill.innerText()).trim()), 'denied: the pill says 离线');
  const fixBtn = page.getByRole('button', { name: '打开权限设置' });
  await fixBtn.waitFor({ timeout: 5000 });
  assert(true, 'denied: a toast offers 打开权限设置');
  assert((await page.evaluate(() => window.__permCalls.map((c) => c[0]))).join(',') === 'state', 'denied: only permissions.state was called (no request, no nagging)');
  await fixBtn.click();
  // the fake panel re-allows db; the page re-checks, sees granted, and reloads into a working store
  await waitState(page, 'ready', 15000);
  assert(true, 'denied: after the panel closes with db allowed, the page reloads and reaches ready');
  await page.getByRole('heading', { name: '今天', exact: true }).waitFor({ timeout: 15000 });

  // ---- db needs allowing: the page asks once at boot, and a grant takes effect on the reload ----
  context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addInitScript(fakeClaude, { db: 'prompt' });
  page = await context.newPage();
  attach(page);
  await page.goto(URL_);
  await waitState(page, 'ready', 15000);
  assert(true, 'prompt: request → granted → reload → ready');
  assert(await page.evaluate(() => localStorage.getItem('fake.granted') === '1'), 'prompt: the grant was asked for through permissions.request');

  // ---- granted but the module never loaded: offline with a reload offer ----
  context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addInitScript(fakeClaude, { db: 'broken' });
  page = await context.newPage();
  attach(page);
  await page.goto(URL_);
  await waitState(page, 'offline');
  const broken = await page.evaluate(() => window.tsaimindCloud.status());
  assert(/刷新/.test(broken.message ?? ''), `broken: the message suggests a reload: ${broken.message}`);
  await page.getByRole('button', { name: '刷新页面' }).waitFor({ timeout: 5000 });
  assert(true, 'broken: a toast offers 刷新页面');
  // clicking the pill re-checks: still granted-but-absent, so the page reloads and explains again
  await page.evaluate(() => localStorage.setItem('fake.before', '1'));
  await page.locator('[data-testid="cloud-status"]').first().click();
  await waitState(page, 'offline', 15000);
  await page.getByRole('button', { name: '刷新页面' }).waitFor({ timeout: 5000 });
  assert(await page.evaluate(() => window.__permCalls.map((c) => c[0]).join(',')) === 'state', 'broken: clicking the pill reloaded the page (fresh runtime, one state check) and the offer is back');

  assert(consoleErrors.length === 0, `zero console errors (${consoleErrors.length ? consoleErrors.join(' | ') : 'clean'})`);
  console.log('\nCLOUD SMOKE PASSED');

} catch (e) {
  await page.screenshot({ path: 'e2e/out/cloud-failure.png' }).catch(() => undefined);
  console.error('\nCLOUD SMOKE FAILED:', e.message);
  if (consoleErrors.length) console.error('console errors:', consoleErrors);
  process.exitCode = 1;
} finally {
  await browser.close();
  server.close();
}
