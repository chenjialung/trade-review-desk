// 价格警报端到端自测（临时服务 4176 + 临时 userdata + 本地 Mock 微信推送服务）
// 覆盖：顶栏入口、弹层布局、Server酱/PushPlus 保存/打码/测试推送、桌面提醒测试、规则增改启停删、应用内提示卡片、关闭实时看盘后后台继续监控。
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';

const ROOT = path.resolve('.');
const PORT = 4176;
const BASE = `http://127.0.0.1:${PORT}/`;
const ART = path.join(ROOT, 'artifacts');
fs.mkdirSync(ART, { recursive: true });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'review-alerts-ui-'));
const configPath = path.join(tmp, 'alerts.json');
const channelsPath = path.join(tmp, 'alert-channels.json');

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === undefined ? '' : '  ' + JSON.stringify(detail)}`);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(fn, timeout = 12000, interval = 200) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try { last = await fn(); if (last) return last; } catch { /* retry */ }
    await sleep(interval);
  }
  return last;
}
const api = async (pathname, init) => {
  const res = await fetch(BASE + pathname, init);
  return res.json();
};

// 本地 Mock 微信推送服务：同时模拟 Server酱（/{SendKey}.send 表单）和 PushPlus（/send JSON）
const pushes = [];
const pushServer = http.createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    let parsed = null;
    const contentType = String(req.headers['content-type'] || '');
    try { parsed = contentType.includes('x-www-form-urlencoded') ? Object.fromEntries(new URLSearchParams(body)) : JSON.parse(body); } catch { /* ignore */ }
    pushes.push({ url: req.url, contentType, body: parsed, raw: body });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (String(req.url).endsWith('.send')) res.end(JSON.stringify({ code: 0, message: '', data: { errno: 0, error: 'SUCCESS' } }));
    else res.end(JSON.stringify({ code: 200, msg: '请求成功', data: 'ok' }));
  });
});
await new Promise((resolve) => pushServer.listen(0, '127.0.0.1', resolve));
const pushPort = pushServer.address().port;
const mockPushBase = `http://127.0.0.1:${pushPort}`;
const sctKey = 'SCTuitestkey987654321';
const ppToken = 'uitest1234567890uitest1234567890';

// 临时复盘台服务（不碰真实 userdata、不碰 4173）
let serverLog = '';
const child = spawn(process.execPath, ['server.mjs'], {
  cwd: ROOT,
  env: {
    ...process.env,
    PORT: String(PORT),
    REVIEW_DB_PATH: path.join(tmp, 'test.db'),
    REVIEW_CHARTS_DIR: path.join(tmp, 'charts'),
    ALERT_CONFIG_PATH: configPath,
    ALERT_CHANNELS_PATH: channelsPath,
    ALERT_SERVERCHAN_BASE: mockPushBase,
    ALERT_PUSHPLUS_BASE: mockPushBase,
    LIVE_IDLE_MS: '60000',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
});
child.stdout.on('data', (d) => { serverLog += String(d); });
child.stderr.on('data', (d) => { serverLog += String(d); });

let browser = null;
try {
  const healthy = await waitFor(async () => (await api('api/health')).ok === true, 15000);
  check('00_临时服务启动成功', healthy === true, healthy ? '' : serverLog.slice(-500));
  if (!healthy) throw new Error('server not healthy');

  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  const badResponses = [];
  page.on('pageerror', (e) => errors.push('[pageerror] ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('[console.error] ' + m.text()); });
  page.on('response', (res) => { if (res.url().includes('/api/alerts/') && res.status() >= 400) badResponses.push({ url: res.url(), status: res.status() }); });
  page.on('dialog', (dialog) => void dialog.accept());
  let injectEvent = false;
  await page.route('**/api/alerts/status', async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    if (injectEvent && json && Array.isArray(json.events)) {
      const now = Date.now();
      json.events.unshift({
        id: 'ev_fake_ui_1', ruleId: 'al_fake', symbolId: 'mt5:XAUUSD', symbol: 'XAUUSD', display: 'XAUUSD', direction: 'above',
        target: 9999, price: 9999.5, digits: 2, note: '界面提示测试', ts: now, triggeredAt: now,
        message: 'XAUUSD 上破 9999.00｜现价 9999.50｜界面提示测试', desktop: true, push: true,
        channels: { desktop: { status: 'sent' }, wechat: { status: 'sent' } },
      });
    }
    await route.fulfill({ response, json });
  });

  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__reviewDesk && window.__reviewDesk.chart, null, { timeout: 30000 });
  await page.click('#btn-live');
  await page.waitForSelector('#live-overlay', { timeout: 15000 });
  await page.waitForFunction(() => window.__liveDesk && window.__liveDesk.chart && window.__liveDesk.chart.getData().length > 100, null, { timeout: 30000 });
  await page.waitForTimeout(1500);

  const initial = await page.evaluate(() => ({
    btn: !!document.getElementById('live-alert-btn'), badgeHidden: document.getElementById('live-alert-badge')?.classList.contains('live-hidden'),
    panelHidden: document.getElementById('live-alert-panel')?.classList.contains('live-hidden'),
    docOverflow: document.documentElement.scrollWidth - window.innerWidth,
    barOverflow: (() => { const el = document.querySelector('#live-overlay .live-chartbar'); return el ? el.scrollWidth - el.clientWidth : 0; })(),
  }));
  check('01_顶栏有警报入口且初始无徽标、弹层默认隐藏', initial.btn && initial.badgeHidden && initial.panelHidden && initial.docOverflow <= 1, initial);

  await page.click('#live-alert-btn');
  await page.waitForSelector('#live-alert-panel:not(.live-hidden)', { timeout: 5000 });
  await page.waitForTimeout(500);
  const opened = await page.evaluate(() => {
    const panel = document.getElementById('live-alert-panel');
    const r = panel.getBoundingClientRect();
    const sel = document.getElementById('live-alert-symbol');
    const wrap = document.querySelector('.live-chart-wrap').getBoundingClientRect();
    return {
      w: Math.round(r.width), h: Math.round(r.height), rightGap: Math.round(wrap.right - r.right), topGap: Math.round(r.top - wrap.top),
      symbolValue: sel.value, symbolOptions: sel.options.length, direction: document.getElementById('live-alert-direction').value,
      engineText: document.getElementById('live-alert-engine').textContent,
      docOverflow: document.documentElement.scrollWidth - window.innerWidth,
      sectionCount: panel.querySelectorAll('.la-section').length,
      rulesEmpty: panel.querySelector('#live-alert-rules')?.textContent,
    };
  });
  check('02_弹层在图表区右上角打开且默认选中当前品种', opened.w >= 380 && opened.rightGap === 12 && opened.topGap === 8 && opened.symbolValue === 'mt5:XAUUSD' && opened.symbolOptions >= 2 && opened.direction === 'above' && opened.docOverflow <= 1, opened);
  check('03_弹层包含新增/规则/微信推送/桌面/记录五个区块并显示待命状态', opened.sectionCount === 5 && opened.engineText.includes('待命中') && opened.rulesEmpty.includes('还没有警报'), { sections: opened.sectionCount, engine: opened.engineText });
  await page.screenshot({ path: path.join(ART, 'alerts-panel-dark.png') });

  // Server酱 Turbo：保存 → 打码 → 测试
  await page.fill('#live-alert-push-token', sctKey);
  await page.click('#live-alert-push-save');
  await page.waitForFunction(() => document.getElementById('live-alert-push-state')?.textContent.includes('已配置'), null, { timeout: 6000 });
  const saved = await page.evaluate(() => ({
    state: document.getElementById('live-alert-push-state').textContent,
    input: document.getElementById('live-alert-push-token').value,
    msg: document.getElementById('live-alert-push-msg').textContent,
    clearVisible: !document.getElementById('live-alert-push-clear').classList.contains('live-hidden'),
    provider: document.getElementById('live-alert-push-provider').value,
  }));
  check('04_保存Server酱SendKey后打码显示并清空输入框', saved.state.includes('Server酱') && saved.state.includes('****4321') && !saved.state.includes(sctKey) && saved.input === '' && saved.clearVisible && saved.msg.includes('已保存') && saved.provider === 'serverchan', saved);
  const statusAfterSave = await api('api/alerts/status');
  check('05_状态接口不回显推送密钥明文', statusAfterSave.channels.wechat.configured && statusAfterSave.channels.wechat.provider === 'serverchan' && statusAfterSave.channels.wechat.masked === '****4321' && !JSON.stringify(statusAfterSave).includes(sctKey) && fs.readFileSync(channelsPath, 'utf8').includes(sctKey), statusAfterSave.channels.wechat);

  // 发送测试
  await page.click('#live-alert-push-test');
  const gotPush = await waitFor(() => pushes.length >= 1, 8000);
  await page.waitForFunction(() => document.getElementById('live-alert-push-msg')?.textContent.includes('已发送'), null, { timeout: 6000 });
  const channelMsg = await page.locator('#live-alert-push-msg').textContent();
  check('06_Server酱测试推送以表单提交到达Mock且界面提示成功', gotPush && pushes.length === 1 && pushes[0].url === `/${sctKey}.send` && pushes[0].contentType.includes('x-www-form-urlencoded') && pushes[0].body?.title === '复盘台推送测试' && pushes[0].body?.desp?.includes('推送测试') && channelMsg.includes('测试消息已发送'), { pushes: pushes.length, channelMsg, push: pushes[0] });

  // 切到 PushPlus 推送加：保存 → 打码 → 测试
  await page.selectOption('#live-alert-push-provider', 'pushplus');
  await page.fill('#live-alert-push-token', ppToken);
  await page.click('#live-alert-push-save');
  await page.waitForFunction(() => document.getElementById('live-alert-push-state')?.textContent.includes('PushPlus'), null, { timeout: 6000 });
  const savedPp = await page.evaluate(() => ({
    state: document.getElementById('live-alert-push-state').textContent,
    input: document.getElementById('live-alert-push-token').value,
    placeholder: document.getElementById('live-alert-push-token').placeholder,
    label: document.getElementById('live-alert-push-token-label').textContent,
    msg: document.getElementById('live-alert-push-msg').textContent,
  }));
  await page.click('#live-alert-push-test');
  const gotSecond = await waitFor(() => pushes.length >= 2, 8000);
  await page.waitForFunction(() => document.getElementById('live-alert-push-msg')?.textContent.includes('已发送'), null, { timeout: 6000 });
  const statusAfterPp = await api('api/alerts/status');
  check('06b_切换PushPlus保存后打码并清空输入框', savedPp.state.includes('PushPlus') && savedPp.state.includes('****7890') && !savedPp.state.includes(ppToken) && savedPp.input === '' && savedPp.label.includes('Token') && savedPp.placeholder.includes('已保存') && savedPp.msg.includes('已保存'), savedPp);
  check('06c_PushPlus测试推送以JSON到达Mock且配置已替换', gotSecond && pushes[1].url === '/send' && pushes[1].contentType.includes('application/json') && pushes[1].body?.token === ppToken && pushes[1].body?.template === 'txt' && pushes[1].body?.title === '复盘台推送测试' && pushes[1].body?.content?.includes('推送测试') && statusAfterPp.channels.wechat.provider === 'pushplus' && statusAfterPp.channels.wechat.masked === '****7890' && fs.readFileSync(channelsPath, 'utf8').includes(ppToken) && !fs.readFileSync(channelsPath, 'utf8').includes(sctKey), { pushes: pushes.length, push: pushes[1], status: statusAfterPp.channels.wechat });

  // 桌面提醒测试（真实调用原生通知助手，只弹一次测试通知）
  await page.click('#live-alert-test-desktop');
  await page.waitForFunction(() => document.getElementById('live-alert-desktop-msg')?.textContent.includes('已发出测试提醒'), null, { timeout: 12000 });
  const desktopMsg = await page.locator('#live-alert-desktop-msg').textContent();
  check('07_桌面提醒测试成功并提示检查勿扰与音量', desktopMsg.includes('右下角'), desktopMsg);

  // 新增规则（远低于现价的下破目标，仅进入待命不会真的触发）
  await page.selectOption('#live-alert-direction', 'below');
  await page.fill('#live-alert-price', '1');
  await page.fill('#live-alert-note', 'UI自动化测试-不触发');
  await page.click('#live-alert-submit');
  await page.waitForFunction(() => document.querySelectorAll('#live-alert-rules .la-rule').length === 1, null, { timeout: 8000 });
  const addedStatus = await waitFor(async () => { const s = await api('api/alerts/status'); return s.rules.length === 1 && s.rules[0].state === 'armed' ? s : null; }, 10000);
  check('08_界面新增规则并保存到后端、行情就绪后进入监控中', !!addedStatus && addedStatus.rules[0].direction === 'below' && addedStatus.rules[0].price === 1 && addedStatus.rules[0].note === 'UI自动化测试-不触发' && addedStatus.rules[0].desktop === true && addedStatus.rules[0].push === true, addedStatus?.rules?.[0]);
  await page.waitForFunction(() => document.querySelector('#live-alert-rules .la-rule')?.textContent.includes('监控中'), null, { timeout: 8000 });
  const afterAddUi = await page.evaluate(() => ({
    ruleText: document.querySelector('#live-alert-rules .la-rule')?.textContent,
    badge: document.getElementById('live-alert-badge').textContent, badgeHidden: document.getElementById('live-alert-badge').classList.contains('live-hidden'),
    btnHas: document.getElementById('live-alert-btn').classList.contains('has-rules'),
    price: document.getElementById('live-alert-price').value, note: document.getElementById('live-alert-note').value,
    ruleCount: document.getElementById('live-alert-count').textContent,
  }));
  check('09_新增后表单清空、徽标显示启用数量、规则行显示状态', afterAddUi.ruleText.includes('XAUUSD') && afterAddUi.ruleText.includes('下破 1.00') && afterAddUi.ruleText.includes('监控中') && afterAddUi.badge === '1' && !afterAddUi.badgeHidden && afterAddUi.btnHas && afterAddUi.price === '' && afterAddUi.note === '' && afterAddUi.ruleCount.includes('启用 1'), afterAddUi);
  check('10_规则已落盘到临时警报配置文件', fs.readFileSync(configPath, 'utf8').includes('UI自动化测试-不触发'));

  // 编辑
  await page.click('#live-alert-rules [data-alert-action="edit"]');
  await page.waitForTimeout(200);
  const editing = await page.evaluate(() => ({
    price: document.getElementById('live-alert-price').value, note: document.getElementById('live-alert-note').value,
    direction: document.getElementById('live-alert-direction').value, submit: document.getElementById('live-alert-submit').textContent,
    mode: document.getElementById('live-alert-form-mode').textContent, cancelVisible: !document.getElementById('live-alert-cancel-edit').classList.contains('live-hidden'),
  }));
  check('11_点编辑回填表单并切换为保存修改', editing.price === '1' && editing.note === 'UI自动化测试-不触发' && editing.direction === 'below' && editing.submit === '保存修改' && editing.mode.includes('正在编辑') && editing.cancelVisible, editing);
  await page.fill('#live-alert-price', '2');
  await page.fill('#live-alert-note', '改到 2.00');
  await page.click('#live-alert-submit');
  const edited = await waitFor(async () => { const s = await api('api/alerts/status'); return s.rules.length === 1 && s.rules[0].price === 2 && s.rules[0].note === '改到 2.00' ? s : null; }, 8000);
  check('12_编辑保存后后端规则更新', !!edited, edited?.rules?.[0]);
  await page.waitForFunction(() => document.getElementById('live-alert-submit')?.textContent === '添加警报' && document.getElementById('live-alert-form-mode')?.textContent === '', null, { timeout: 5000 });

  // 停用 / 启用
  await page.click('#live-alert-rules [data-alert-action="toggle"]');
  const disabled = await waitFor(async () => { const s = await api('api/alerts/status'); return s.rules.length === 1 && s.rules[0].enabled === false ? s : null; }, 8000);
  const badgeOff = await (await page.waitForFunction(() => {
    const rule = document.querySelector('#live-alert-rules .la-rule');
    const hidden = document.getElementById('live-alert-badge')?.classList.contains('live-hidden');
    return rule && rule.textContent.includes('已停用') && hidden ? { hidden, text: rule.textContent } : null;
  }, null, { timeout: 8000 })).jsonValue();
  check('13_停用后徽标隐藏且规则行显示已停用', !!disabled && badgeOff.hidden && badgeOff.text.includes('已停用'), { enabled: disabled?.rules?.[0]?.enabled, badgeHidden: badgeOff.hidden });
  await page.click('#live-alert-rules [data-alert-action="toggle"]');
  const reenabled = await waitFor(async () => { const s = await api('api/alerts/status'); return s.rules.length === 1 && s.rules[0].enabled === true && s.rules[0].state === 'armed' ? s : null; }, 10000);
  check('14_重新启用后回到监控中', !!reenabled, reenabled?.rules?.[0]?.state);

  // 应用内提示卡片（拦截状态响应注入一条新事件，验证前端提示与最近触发列表）
  injectEvent = true;
  await page.waitForSelector('#live-alert-toast:not(.live-hidden)', { timeout: 6000 });
  const toast = await page.evaluate(() => ({
    text: document.getElementById('live-alert-toast').textContent,
    rect: (() => { const r = document.getElementById('live-alert-toast').getBoundingClientRect(); return { right: Math.round(window.innerWidth - r.right), bottom: Math.round(window.innerHeight - r.bottom), w: Math.round(r.width) }; })(),
    events: document.getElementById('live-alert-events').textContent,
  }));
  const toastCompact = toast.text.replace(/,/g, '');
  check('15_新触发事件弹出右下角应用内提示卡片并写入最近触发', toastCompact.includes('XAUUSD 上破 9999.00') && toastCompact.includes('现价 9999.50') && toast.text.includes('界面提示测试') && toast.rect.right <= 24 && toast.rect.bottom <= 24 && toast.events.includes('已送达'), toast);
  await page.screenshot({ path: path.join(ART, 'alerts-toast-dark.png') });
  await page.click('.la-toast-close');
  await page.waitForFunction(() => document.getElementById('live-alert-toast')?.classList.contains('live-hidden'), null, { timeout: 3000 });
  check('16_关闭按钮可收起应用内提示卡片', await page.evaluate(() => document.getElementById('live-alert-toast').classList.contains('live-hidden')));

  // 删除
  await page.click('#live-alert-rules [data-alert-action="delete"]');
  const deleted = await waitFor(async () => { const s = await api('api/alerts/status'); return s.rules.length === 0 ? s : null; }, 8000);
  await page.waitForFunction(() => document.querySelectorAll('#live-alert-rules .la-rule').length === 0 && document.getElementById('live-alert-badge')?.classList.contains('live-hidden'), null, { timeout: 6000 });
  check('17_删除后后端规则清空、界面回到空状态', !!deleted && (await page.locator('#live-alert-rules').textContent()).includes('还没有警报'), deleted?.rules?.length);

  // 图表右键 → 在鼠标所在位置的价格设置警报（图表右键菜单追加项）
  const chartPoint = async (fractionFromBottom) => page.evaluate((frac) => {
    const chart = window.__liveDesk.chart;
    const host = document.getElementById('live-chart-host');
    const hr = host.getBoundingClientRect();
    const st = chart.viewport.getState();
    const cr = st.chartRect;
    const x = cr.x + cr.width * 0.42;
    const y = cr.y + cr.height * (1 - frac);
    return {
      x: hr.left + x, y: hr.top + y,
      expectedPrice: Number((st.priceRange.min + (st.priceRange.max - st.priceRange.min) * frac).toFixed(2)),
      range: st.priceRange,
    };
  }, fractionFromBottom);
  const rightClickAndPick = async (fraction) => {
    const pt = await chartPoint(fraction);
    await page.mouse.click(pt.x, pt.y, { button: 'right' });
    const item = page.getByText('在此价格设置警报').first();
    await item.waitFor({ state: 'visible', timeout: 6000 });
    const label = (await item.textContent()) || '';
    await item.click();
    await page.waitForSelector('#live-alert-panel:not(.live-hidden)', { timeout: 4000 });
    await page.waitForTimeout(250);
    const state = await page.evaluate(() => ({
      symbol: document.getElementById('live-alert-symbol')?.value,
      direction: document.getElementById('live-alert-direction')?.value,
      price: document.getElementById('live-alert-price')?.value,
      note: document.getElementById('live-alert-note')?.value,
      mode: document.getElementById('live-alert-form-mode')?.textContent || '',
      submit: document.getElementById('live-alert-submit')?.textContent || '',
      current: document.getElementById('live-price')?.textContent || '',
    }));
    return { pt, label, state };
  };
  const high = await rightClickAndPick(0.86);
  const currentHigh = Number(high.state.current.replace(/,/g, ''));
  const spanHigh = high.pt.range.max - high.pt.range.min;
  check('17a_图表右键菜单出现「在此价格设置警报」并填入鼠标位置价格与上破方向', high.label.includes('在此价格设置警报') && high.label.replace(/,/g, '').includes(Number(high.state.price).toFixed(2)) && high.state.symbol === 'mt5:XAUUSD' && high.state.direction === 'above' && Math.abs(Number(high.state.price) - high.pt.expectedPrice) <= spanHigh * 0.01 && high.state.mode.includes('右键位置') && high.state.mode.includes('向上突破') && high.state.submit === '添加警报' && Number(high.state.price) > currentHigh, { label: high.label, state: high.state, expected: high.pt.expectedPrice, tolerance: spanHigh * 0.01, currentHigh });
  const low = await rightClickAndPick(0.14);
  const currentLow = Number(low.state.current.replace(/,/g, ''));
  const spanLow = low.pt.range.max - low.pt.range.min;
  check('17b_在现价下方右键自动填入向下跌破方向与对应价格', low.label.replace(/,/g, '').includes(Number(low.state.price).toFixed(2)) && low.state.direction === 'below' && Math.abs(Number(low.state.price) - low.pt.expectedPrice) <= spanLow * 0.01 && low.state.mode.includes('向下跌破') && Number(low.state.price) < currentLow, { label: low.label, state: low.state, expected: low.pt.expectedPrice, tolerance: spanLow * 0.01, currentLow });
  await page.screenshot({ path: path.join(ART, 'alerts-rightclick-prefill.png') });

  // 再建一条并关闭实时看盘：后台应继续监控
  await page.selectOption('#live-alert-direction', 'below');
  await page.fill('#live-alert-price', '1');
  await page.click('#live-alert-submit');
  await page.waitForFunction(() => document.querySelectorAll('#live-alert-rules .la-rule').length === 1, null, { timeout: 8000 });
  await waitFor(async () => { const s = await api('api/alerts/status'); return s.rules.length === 1 && s.rules[0].state === 'armed' ? s : null; }, 10000);
  const beforeClose = await api('api/alerts/status');
  await page.keyboard.press('Escape'); // 先关弹层
  await page.waitForFunction(() => document.getElementById('live-alert-panel')?.classList.contains('live-hidden'), null, { timeout: 3000 });
  const overlayStill = await page.evaluate(() => !!document.getElementById('live-overlay'));
  await page.click('#live-close');
  await page.waitForFunction(() => !document.getElementById('live-overlay'), null, { timeout: 5000 });
  await sleep(2600);
  const afterClose = await api('api/alerts/status');
  check('18_Esc先关弹层不关看盘面板', overlayStill === true);
  check('19_关闭实时看盘后后端警报引擎继续轮询监控', afterClose.rules.length === 1 && afterClose.rules[0].enabled === true && afterClose.engine.activeSources.includes('mt5') && afterClose.engine.lastSuccessAt > beforeClose.engine.lastSuccessAt && afterClose.rules[0].lastQuoteAt != null, { before: beforeClose.engine.lastSuccessAt, after: afterClose.engine.lastSuccessAt, rule: afterClose.rules[0] });
  const afterCloseBad = afterClose.rules[0]?.state;
  check('20_关闭后规则仍为监控中', afterCloseBad === 'armed', afterCloseBad);

  const relevantErrors = errors.filter((e) => !e.includes('favicon'));
  check('21_全程无控制台错误与警报接口错误', relevantErrors.length === 0 && badResponses.length === 0, { errors: relevantErrors.slice(0, 5), badResponses: badResponses.slice(0, 5) });
} catch (error) {
  check('FATAL', false, error?.stack || String(error));
  console.log(error?.stack || error);
} finally {
  try { if (browser) await browser.close(); } catch { /* ignore */ }
  try { child.kill(); } catch { /* ignore */ }
  try { pushServer.close(); } catch { /* ignore */ }
  await sleep(500);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
}
const failed = results.filter((r) => !r.ok);
console.log(`\n==== ${results.length - failed.length}/${results.length} passed ====`);
if (failed.length) { console.log('FAILED:', failed.map((f) => f.name).join(', ')); process.exitCode = 1; }
