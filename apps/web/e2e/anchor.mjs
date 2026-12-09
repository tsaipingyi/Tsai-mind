// Relative scheduling (D-n) check against the single-file demo build, like e2e/demo.mjs.
// Usage (from apps/web, after `pnpm build:demo`): node e2e/anchor.mjs [url]
import { chromium } from '@playwright/test';

const URL_ = process.argv[2] ?? 'http://127.0.0.1:8765/index.html';
const assert = (cond, msg) => {
  if (!cond) throw new Error('ASSERT: ' + msg);
  console.log('ok  ', msg);
};
const addDays = (iso, n) => {
  const t = new Date(iso + 'T00:00:00Z');
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
};

const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium' });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
page.on('console', (m) => {
  if (m.type() === 'error' && !/fonts\.(googleapis|gstatic)\.com/.test(m.location()?.url ?? '')) errors.push(m.text());
});
const sidebar = page.getByTestId('sidebar');
const dueInput = () => sidebar.locator('input[type=date]').nth(1);
const select = async (id) => {
  await page.locator(`.mm-node[data-node-id="${id}"]`).click();
  await page.waitForTimeout(150);
};

try {
  await page.goto(URL_ + '#/projects');
  await page.getByRole('cell', { name: /官网改版/ }).click();
  await page.locator('.mm-node').first().waitFor();

  await select('p1_launch');
  const launchDue = await dueInput().inputValue();
  await select('p1_regress');
  const regressDue = await dueInput().inputValue();
  const offset = Math.round((Date.parse(launchDue) - Date.parse(regressDue)) / 86400000);

  await sidebar.getByTestId('anchor-pick').click();
  const opts = await sidebar.getByTestId('anchor-select').locator('option').allInnerTexts();
  assert(opts.some((o) => o.startsWith('上线')), 'picker lists the 上线 milestone');
  assert(!opts.some((o) => o.startsWith('回归测试')), 'picker does not list the node itself');
  await sidebar.getByTestId('anchor-select').selectOption('p1_launch');
  await page.waitForTimeout(200);
  assert((await sidebar.getByTestId('anchor-block').innerText()).includes('跟随「上线」'), 'sidebar shows the anchor');
  assert((await sidebar.getByTestId('anchor-days').inputValue()) === String(offset), `offset is ${offset} days (date unchanged)`);
  assert((await dueInput().inputValue()) === regressDue, 'pinning keeps the due date');
  const chip = await page.locator('.mm-node[data-node-id="p1_regress"] .anchor-chip').innerText();
  assert(chip === `D-${offset}`, `map card shows chip ${chip}`);

  // move the milestone a week later → pinned task follows
  await select('p1_launch');
  assert((await sidebar.getByTestId('anchor-followers').innerText()).includes('1 件任务'), 'milestone says 1 task follows it');
  await dueInput().fill(addDays(launchDue, 7));
  await page.waitForTimeout(300);
  assert((await page.locator('.toast').allInnerTexts()).some((t) => t.includes('已连动 1 件任务')), 'cascade toast shown');
  await select('p1_regress');
  assert((await dueInput().inputValue()) === addDays(regressDue, 7), 'pinned task moved +7 days');

  // change D-n directly → date recomputed from the anchor
  await sidebar.getByTestId('anchor-days').fill('3');
  await sidebar.getByTestId('anchor-days').press('Enter');
  await page.waitForTimeout(200);
  assert((await dueInput().inputValue()) === addDays(launchDue, 4), 'D-3 puts due 3 days before the new launch date');

  // editing the pinned task's own date keeps the pin, recomputes the offset
  await dueInput().fill(addDays(launchDue, 0));
  await page.waitForTimeout(200);
  assert((await sidebar.getByTestId('anchor-days').inputValue()) === '7', 'direct date edit recomputes offset to 7');

  // undo with ⌘Z / Ctrl+Z restores the previous date and offset
  await page.locator('.mindmap').click({ position: { x: 5, y: 5 } }).catch(() => {});
  await select('p1_regress');
  await page.keyboard.press('Control+z');
  await page.waitForTimeout(300);
  await select('p1_regress');
  assert((await sidebar.getByTestId('anchor-days').inputValue()) === '3', 'undo restores offset 3');

  // unpin keeps the date
  const before = await dueInput().inputValue();
  await sidebar.getByRole('button', { name: '解除连动' }).click();
  await page.waitForTimeout(200);
  assert((await dueInput().inputValue()) === before, 'unpin keeps the date');
  assert((await page.locator('.mm-node[data-node-id="p1_regress"] .anchor-chip').count()) === 0, 'chip gone after unpin');

  // outline shows the chip too
  await select('p1_launch');
  await select('p1_regress');
  await sidebar.getByTestId('anchor-pick').click();
  await sidebar.getByTestId('anchor-select').selectOption('p1_launch');
  await page.screenshot({ path: process.env.SHOT ?? '/tmp/anchor-map.png' });
  assert(errors.length === 0, `no console errors ${errors.join(' | ')}`);
  console.log('\nANCHOR E2E PASSED');
} catch (e) {
  console.error(e);
  await page.screenshot({ path: '/tmp/anchor-fail.png' });
  process.exitCode = 1;
} finally {
  await browser.close();
}
