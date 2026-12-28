// 成交量显隐（图表右键菜单 + 记忆）专项回归
import { chromium } from 'playwright-core';
const BASE = process.env.REVIEW_DESK_URL || 'http://127.0.0.1:4173/';
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${detail === undefined ? '' : JSON.stringify(detail)}`);
};
const ev = (fn, arg) => page.evaluate(fn, arg);
const rightClick = async () => {
  const box = await page.locator('#live-chart-host').boundingBox();
  await page.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.45, { button: 'right' });
  await page.waitForTimeout(220);
};
const clickItem = async (text) => {
  await page.locator('.tcw-context-menu [role=menuitem], .tcw-context-menu [role=menuitemcheckbox]').filter({ hasText: text }).first().click();
  await page.waitForTimeout(220);
};
try {
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__reviewDesk?.chart, null, { timeout: 25000 });
  await page.evaluate(() => localStorage.removeItem('trade-review-desk:live:ui:volume-visible-v1'));
  await page.click('#btn-live');
  await page.waitForFunction(() => window.__liveDesk?.chart && window.__liveDesk.chart.getData().length > 100, null, { timeout: 30000 });
  await page.waitForTimeout(400);
  check('1_默认显示成交量', await ev(() => window.__liveDesk.chart.isVolumeVisible()) === true);

  await rightClick(); await clickItem('隐藏成交量');
  const off = await ev(() => ({ visible: window.__liveDesk.chart.isVolumeVisible(), saved: localStorage.getItem('trade-review-desk:live:ui:volume-visible-v1') }));
  check('2_右键菜单可隐藏成交量并记忆', off.visible === false && off.saved === '0', off);

  await rightClick(); await clickItem('显示成交量');
  const on = await ev(() => ({ visible: window.__liveDesk.chart.isVolumeVisible(), saved: localStorage.getItem('trade-review-desk:live:ui:volume-visible-v1') }));
  check('3_右键菜单可恢复成交量', on.visible === true && on.saved === '1', on);

  await rightClick(); await clickItem('隐藏成交量');
  await page.click('#live-close'); await page.waitForTimeout(300);
  await page.click('#btn-live');
  await page.waitForFunction(() => window.__liveDesk?.chart && window.__liveDesk.chart.getData().length > 100, null, { timeout: 30000 });
  await page.waitForTimeout(300);
  const reopened = await ev(() => window.__liveDesk.chart.isVolumeVisible());
  check('4_关闭重开保留隐藏成交量', reopened === false, { visible: reopened });
  check('5_无页面错误', errors.length === 0, errors);
} finally {
  await browser.close();
}
const bad = results.filter((r) => !r.ok);
console.log(`\n结果：${results.length - bad.length}/${results.length} 通过`);
if (bad.length) process.exitCode = 1;
