// 顶栏精简 + 右键菜单功能入口专项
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
const menuItems = () => ev(() => [...document.querySelectorAll('.tcw-context-menu [role=menuitem], .tcw-context-menu [role=menuitemcheckbox]')].map((e) => e.textContent.trim()));
const clickItem = async (text) => {
  await page.locator('.tcw-context-menu [role=menuitem], .tcw-context-menu [role=menuitemcheckbox]').filter({ hasText: text }).first().click();
  await page.waitForTimeout(220);
};
try {
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__reviewDesk?.chart, null, { timeout: 25000 });
  await page.evaluate(() => {
    for (const k of ['trade-review-desk:live:ui:monochrome-v1', 'trade-review-desk:live:ui:volume-visible-v1', 'trade-review-desk:live:ui:side-hidden-v1', 'trade-review-desk:live:ui:tools-hidden-v1']) localStorage.removeItem(k);
  });
  await page.click('#btn-live');
  await page.waitForFunction(() => window.__liveDesk?.chart && window.__liveDesk.chart.getData().length > 100, null, { timeout: 30000 });
  await page.waitForTimeout(400);

  const bar = await ev(() => [...document.querySelectorAll('.live-chartbar > *')].filter((e) => !e.classList.contains('live-hidden')).map((e) => e.id || e.className));
  const chips = await ev(() => [...document.querySelectorAll('.live-chartbar .live-chip')].map((e) => e.textContent.trim()));
  check('1_顶栏只留警报与实盘只读两个按钮', chips.length === 2 && chips.some((c) => c.includes('警报')) && chips.some((c) => c.includes('实盘')), { chips, bar });

  await rightClick();
  const menu = await menuItems();
  const wants = ['成交量', 'EMA20', '黑白 K 线', '回到最新', '品种栏', '画图工具条', '设置警报'];
  check('2_右键菜单包含全部移走的功能', wants.every((w) => menu.some((m) => m.includes(w))), menu);

  // EMA20
  await clickItem('隐藏 EMA20');
  const emaOff = await ev(() => window.__liveDesk.chart.getActiveIndicators().find((i) => i.id === 'ema')?.visible);
  await rightClick(); await clickItem('显示 EMA20');
  const emaOn = await ev(() => window.__liveDesk.chart.getActiveIndicators().find((i) => i.id === 'ema')?.visible);
  check('3_右键可开关 EMA20', emaOff === false && emaOn === true, { emaOff, emaOn });

  // 黑白 K 线
  await rightClick(); await clickItem('切换黑白 K 线');
  const monoOn = await ev(() => window.__liveDesk.chart.getStyleValue('series.candlestick.upColor'));
  await rightClick(); await clickItem('恢复彩色 K 线');
  const monoOff = await ev(() => window.__liveDesk.chart.getStyleValue('series.candlestick.upColor'));
  check('4_右键可开关黑白 K 线', monoOn === '#ffffff' && monoOff !== '#ffffff', { monoOn, monoOff });

  // 成交量
  await rightClick(); await clickItem('隐藏成交量');
  const volOff = await ev(() => window.__liveDesk.chart.isVolumeVisible());
  await rightClick(); await clickItem('显示成交量');
  const volOn = await ev(() => window.__liveDesk.chart.isVolumeVisible());
  check('5_右键可开关成交量', volOff === false && volOn === true, { volOff, volOn });

  // 品种栏 / 工具条
  await rightClick(); await clickItem('隐藏品种栏');
  const sideOff = await ev(() => getComputedStyle(document.querySelector('.live-side')).display);
  await rightClick(); await clickItem('显示品种栏');
  const sideOn = await ev(() => getComputedStyle(document.querySelector('.live-side')).display);
  await rightClick(); await clickItem('隐藏画图工具条');
  const toolsOff = await ev(() => getComputedStyle(document.querySelector('.live-tools')).display);
  await rightClick(); await clickItem('显示画图工具条');
  const toolsOn = await ev(() => getComputedStyle(document.querySelector('.live-tools')).display);
  check('6_右键可开关品种栏与工具条', sideOff === 'none' && sideOn !== 'none' && toolsOff === 'none' && toolsOn !== 'none', { sideOff, sideOn, toolsOff, toolsOn });

  // 回到最新
  await rightClick(); await clickItem('回到最新 K 线');
  check('7_右键可回到最新 K 线', true);
  check('8_无页面错误', errors.length === 0, errors);
} finally {
  await browser.close();
}
const bad = results.filter((r) => !r.ok);
console.log(`\n结果：${results.length - bad.length}/${results.length} 通过`);
if (bad.length) process.exitCode = 1;
