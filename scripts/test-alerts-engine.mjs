// 价格警报后端引擎单元/集成自测（不联网、不弹真实通知、不写真实 userdata）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AlertService } from '../alert_service.mjs';

process.env.ALERT_NOTIFY_DISABLED = '1';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'review-alerts-test-'));
const configPath = path.join(tmp, 'alerts.json');
const channelsPath = path.join(tmp, 'alert-channels.json');

let now = 1_800_000_000_000;
const world = { quotes: new Map(), errors: {} };
let quoteCalls = 0;
const liveService = {
  async quotes(ids) {
    quoteCalls += 1;
    return {
      ok: true,
      quotes: ids.map((id) => world.quotes.get(id)).filter(Boolean),
      errors: { ...world.errors },
    };
  },
};
const pushCalls = [];
let pushMode = 'ok';
const fakeFetch = async (url, options) => {
  const contentType = String(options.headers?.['Content-Type'] || '');
  const isForm = contentType.includes('x-www-form-urlencoded');
  const body = isForm ? Object.fromEntries(new URLSearchParams(options.body)) : JSON.parse(options.body);
  pushCalls.push({ url, body, isForm, at: now });
  if (pushMode === 'fail-once') { pushMode = 'ok'; throw new Error('network down'); }
  if (pushMode === 'biz-error') return { ok: true, status: 200, text: async () => JSON.stringify({ code: 905, msg: '用户未实名' }) };
  if (url.endsWith('.send')) return { ok: true, status: 200, text: async () => JSON.stringify({ code: 0, message: '', data: { errno: 0, error: 'SUCCESS' } }) };
  return { ok: true, status: 200, text: async () => JSON.stringify({ code: 200, msg: '请求成功', data: 'ok' }) };
};
const quietLogger = { warn() {}, error() {}, log() {} };

function setQuote(id, price, ts = now, extra = {}) {
  world.quotes.set(id, { id, symbol: id.split(':')[1], price, ts, ...extra });
}

const service = new AlertService({ liveService, configPath, channelsPath, fetchImpl: fakeFetch, now: () => now, pollMs: 999999, logger: quietLogger });
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === undefined ? '' : '  ' + JSON.stringify(detail)}`);
}
const flush = () => new Promise((resolve) => setTimeout(resolve, 25));

try {
  // 1. 校验与新增
  let bad = '';
  try { service.addRule({ symbolId: 'bad', direction: 'above', price: 1 }); } catch (e) { bad = e.message; }
  check('01_拒绝非法品种', bad.includes('品种格式'), bad);
  bad = '';
  try { service.addRule({ symbolId: 'mt5:XAUUSD', direction: 'above', price: -1 }); } catch (e) { bad = e.message; }
  check('02_拒绝非正目标价', bad.includes('目标价'), bad);
  const r1 = service.addRule({ symbolId: 'mt5:XAUUSD', display: 'XAUUSD', digits: 2, direction: 'above', price: 3400, note: '压力位', once: true, desktop: true, push: true });
  check('03_新增只提醒一次的警报', r1.id.startsWith('al_') && r1.enabled && r1.once && r1.state === 'pending' && service.rules.length === 1, r1);

  // 2. 初始基准：现价在下方 → 待命；不触发
  setQuote('mt5:XAUUSD', 3398.5);
  await service.tick(); await flush();
  let st = service.status();
  check('04_现价在目标下方进入待命', st.rules[0].state === 'armed' && st.rules[0].lastPrice === 3398.5 && st.events.length === 0, { state: st.rules[0].state, events: st.events.length });
  // 未到目标不触发
  setQuote('mt5:XAUUSD', 3399.9);
  await service.tick(); await flush();
  check('05_未到目标不触发', service.events.length === 0 && service.status().rules[0].state === 'armed', { events: service.events.length });

  // 3. 触及 → 触发一次、自动停用、记录事件
  setQuote('mt5:XAUUSD', 3400.12);
  await service.tick(); await flush();
  st = service.status();
  const ev1 = st.events[0];
  check('06_上破触发并自动停用', st.events.length === 1 && st.rules[0].state === 'triggered' && st.rules[0].enabled === false && st.rules[0].triggerCount === 1, { event: ev1?.message, rule: st.rules[0] });
  check('07_事件文案与价格格式', ev1 && ev1.message.includes('XAUUSD 上破 3400.00') && ev1.message.includes('现价 3400.12') && ev1.message.includes('压力位') && ev1.price === 3400.12 && ev1.target === 3400, ev1?.message);
  check('08_桌面通知在禁用测试模式记为已发送_未配置微信推送记为跳过', ev1?.channels.desktop.status === 'sent' && ev1?.channels.wechat.status === 'skipped', ev1?.channels);
  // 已停用不再触发
  setQuote('mt5:XAUUSD', 3390); await service.tick();
  setQuote('mt5:XAUUSD', 3410); await service.tick(); await flush();
  check('09_停用后再次穿越不再触发', service.events.length === 1 && service.status().rules[0].triggerCount === 1, { events: service.events.length });

  // 4. 每次穿越都提醒：回落到目标下方重新待命后再触发
  const r2 = service.addRule({ symbolId: 'mt5:XAUUSD', display: 'XAUUSD', digits: 2, direction: 'above', price: 3400, note: '', once: false, desktop: false, push: false });
  setQuote('mt5:XAUUSD', 3395); await service.tick(); await flush();
  check('10_重复规则初始在下方进入待命', service.publicRule(service.rules.find((r) => r.id === r2.id)).state === 'armed');
  setQuote('mt5:XAUUSD', 3401); await service.tick(); await flush();
  let r2pub = service.publicRule(service.rules.find((r) => r.id === r2.id));
  check('11_重复规则首次触发后保持启用并等待回落', r2pub.state === 'triggered' && r2pub.enabled === true && service.events.length === 2, r2pub);
  setQuote('mt5:XAUUSD', 3402); await service.tick(); await flush();
  check('12_触发后未回落不重复提醒', service.events.length === 2, { events: service.events.length });
  setQuote('mt5:XAUUSD', 3399.5); await service.tick(); await flush();
  r2pub = service.publicRule(service.rules.find((r) => r.id === r2.id));
  check('13_回落到目标下方后重新待命', r2pub.state === 'armed' && service.events.length === 2, r2pub.state);
  setQuote('mt5:XAUUSD', 3400.5); await service.tick(); await flush();
  r2pub = service.publicRule(service.rules.find((r) => r.id === r2.id));
  check('14_第二次穿越再次提醒', service.events.length === 3 && r2pub.triggerCount === 2, { events: service.events.length, state: r2pub.state });

  // 5. 创建时现价已在目标另一侧 → 已越过，不立刻补发
  const r3 = service.addRule({ symbolId: 'binance:BTCUSDT', display: 'BTC/USDT', digits: 1, direction: 'below', price: 80000, once: true, desktop: false, push: false });
  setQuote('binance:BTCUSDT', 79000); await service.tick(); await flush();
  let r3pub = service.publicRule(service.rules.find((r) => r.id === r3.id));
  check('15_下破规则现价已在目标下方时标为已越过不触发', r3pub.state === 'already' && r3pub.enabled === true && service.events.length === 3, r3pub.state);
  setQuote('binance:BTCUSDT', 80500); await service.tick(); await flush();
  r3pub = service.publicRule(service.rules.find((r) => r.id === r3.id));
  check('16_价格回到目标上方后自动进入待命', r3pub.state === 'armed', r3pub.state);
  setQuote('binance:BTCUSDT', 79999.9); await service.tick(); await flush();
  r3pub = service.publicRule(service.rules.find((r) => r.id === r3.id));
  check('17_下破触发', service.events.length === 4 && r3pub.state === 'triggered' && service.events[0].message.includes('BTC/USDT 下破 80000.0') && service.events[0].price === 79999.9, service.events[0]);

  // 6. 陈旧报价（MT5 休市/断线）不触发；恢复后第一笔只重建基准
  const r4 = service.addRule({ symbolId: 'mt5:EURUSD', display: 'EURUSD', digits: 5, direction: 'above', price: 1.085, once: true, desktop: false, push: false });
  setQuote('mt5:EURUSD', 1.0840, now); await service.tick(); await flush();
  check('18_新规则基准待命', service.publicRule(service.rules.find((r) => r.id === r4.id)).state === 'armed');
  const beforeStale = service.events.length;
  setQuote('mt5:EURUSD', 1.0860, now - 120_000); await service.tick(); await flush();
  let r4pub = service.publicRule(service.rules.find((r) => r.id === r4.id));
  check('19_陈旧报价不触发并显示行情陈旧', service.events.length === beforeStale && r4pub.state === 'stale' && r4pub.lastError.includes('陈旧'), r4pub);
  setQuote('mt5:EURUSD', 1.0865, now); await service.tick(); await flush();
  r4pub = service.publicRule(service.rules.find((r) => r.id === r4.id));
  check('20_断线恢复第一笔新鲜报价只重建基准不补发', service.events.length === beforeStale && r4pub.state === 'already', { ev: service.events.length, state: r4pub.state });
  setQuote('mt5:EURUSD', 1.0845, now); await service.tick(); await flush();
  setQuote('mt5:EURUSD', 1.0852, now); await service.tick(); await flush();
  r4pub = service.publicRule(service.rules.find((r) => r.id === r4.id));
  check('21_恢复后重新穿越正常触发', service.events.length === beforeStale + 1 && r4pub.state === 'triggered' && service.events[0].message.includes('EURUSD 上破 1.08500'), service.events[0]?.message);

  // 7. 行情源报错
  const r5 = service.addRule({ symbolId: 'binance:ETHUSDT', display: 'ETH/USDT', digits: 2, direction: 'above', price: 3000, once: true, desktop: false, push: false });
  setQuote('binance:ETHUSDT', 2990); await service.tick();
  const beforeErr = service.events.length;
  world.errors = { binance: '连接失败' };
  await service.tick(); await flush();
  let r5pub = service.publicRule(service.rules.find((r) => r.id === r5.id));
  check('22_行情源报错时规则显示错误且不误触发', r5pub.state === 'error' && r5pub.lastError.includes('连接失败') && service.events.length === beforeErr && service.status().engine.lastError.includes('binance'), r5pub);
  world.errors = {};
  setQuote('binance:ETHUSDT', 3010); await service.tick(); await flush();
  r5pub = service.publicRule(service.rules.find((r) => r.id === r5.id));
  check('23_报错恢复第一笔不补发', service.events.length === beforeErr && r5pub.state === 'already', { events: service.events.length, state: r5pub.state });

  // 8. 微信推送配置（Server酱 Turbo / PushPlus）、打码、测试推送、警报推送
  bad = '';
  try { service.configureChannels({ provider: 'serverchan', token: 'abc' }); } catch (e) { bad = e.message; }
  check('24_拒绝格式不正确的推送密钥与未知服务', bad.includes('SCT') && !service.channels.wechat.token, bad);
  const sctKey = 'SCTtestkey1234567890';
  const ppToken = 'abcdef1234567890abcdef1234567890';
  const strict = new AlertService({ liveService, configPath: path.join(tmp, 'strict-alerts.json'), channelsPath: path.join(tmp, 'strict-channels.json'), fetchImpl: fakeFetch, now: () => now, pollMs: 999999, logger: quietLogger });
  const sctStatus = strict.configureChannels({ provider: 'serverchan', token: sctKey });
  check('25_配置Server酱后只返回服务名与打码密钥', sctStatus.channels.wechat.configured && sctStatus.channels.wechat.provider === 'serverchan' && sctStatus.channels.wechat.providerLabel.includes('Server酱') && sctStatus.channels.wechat.masked === '****7890' && !JSON.stringify(sctStatus).includes(sctKey), sctStatus);
  const strictFile = fs.readFileSync(path.join(tmp, 'strict-channels.json'), 'utf8');
  check('26_推送密钥原文只落盘本机配置文件', strictFile.includes(sctKey) && !JSON.stringify(strict.status()).includes(sctKey));
  const sctTest = await strict.testWechat();
  check('27_Server酱测试推送使用表单title与desp并返回成功', sctTest.ok && pushCalls.length === 1 && pushCalls[0].url === `https://sctapi.ftqq.com/${sctKey}.send` && pushCalls[0].isForm && pushCalls[0].body.title === '复盘台推送测试' && pushCalls[0].body.desp.includes('推送测试'), pushCalls[0]);
  const ppStatus = strict.configureChannels({ provider: 'pushplus', token: ppToken });
  const ppTest = await strict.testWechat();
  check('28_切换PushPlus后测试推送使用JSON与txt模板', ppStatus.channels.wechat.providerLabel.includes('PushPlus') && ppTest.ok && pushCalls.length === 2 && pushCalls[1].url === 'https://www.pushplus.plus/send' && !pushCalls[1].isForm && pushCalls[1].body.token === ppToken && pushCalls[1].body.template === 'txt' && pushCalls[1].body.content.includes('推送测试'), pushCalls[1]);

  // 真实引擎上的警报推送（使用 PushPlus JSON 接口）
  service.configureChannels({ provider: 'pushplus', token: ppToken });
  const r6 = service.addRule({ symbolId: 'binance:SOLUSDT', display: 'SOL/USDT', digits: 2, direction: 'above', price: 150, note: '放量突破', once: true, desktop: true, push: true });
  setQuote('binance:SOLUSDT', 149); await service.tick(); await flush();
  const callsBefore = pushCalls.length;
  pushMode = 'fail-once';
  setQuote('binance:SOLUSDT', 150.25); await service.tick(); await flush();
  await new Promise((resolve) => setTimeout(resolve, 900));
  const ev6 = service.status().events[0];
  check('29_触发时同时记录桌面已发送与微信已发送（网络失败自动重试一次）', ev6.ruleId === r6.id && ev6.channels.desktop.status === 'sent' && ev6.channels.wechat.status === 'sent' && pushCalls.length === callsBefore + 2, { ch: ev6.channels, calls: pushCalls.length - callsBefore });
  const pushed = pushCalls[pushCalls.length - 1].body;
  check('30_微信消息标题与正文包含品种方向目标触发价备注与免责说明', pushed.title === 'SOL/USDT 上破 150.00' && pushed.content.includes('SOL/USDT 向上突破 150.00') && pushed.content.includes('触发价：150.25') && pushed.content.includes('放量突破') && pushed.content.includes('不会自动下单'), pushed);

  // 业务错误码（如未实名）→ 事件记为失败且不重试
  const r7 = service.addRule({ symbolId: 'binance:BNBUSDT', display: 'BNB/USDT', digits: 2, direction: 'above', price: 600, once: true, desktop: false, push: true });
  setQuote('binance:BNBUSDT', 599); await service.tick(); await flush();
  const callsBeforeErr = pushCalls.length;
  pushMode = 'biz-error';
  setQuote('binance:BNBUSDT', 601); await service.tick(); await flush();
  await new Promise((resolve) => setTimeout(resolve, 900));
  pushMode = 'ok';
  const ev7 = service.status().events[0];
  check('31_推送服务返回业务错误时记录失败原因且不重试', ev7.ruleId === r7.id && ev7.channels.wechat.status === 'error' && ev7.channels.wechat.error.includes('905') && ev7.channels.wechat.error.includes('未实名') && pushCalls.length === callsBeforeErr + 1, { ch: ev7.channels.wechat, calls: pushCalls.length - callsBeforeErr });

  // 9. 修改、停用/启用、删除
  const upd = service.updateRule({ id: r2.id, price: 3450, note: '改到更高目标' });
  check('32_修改目标价后重置为等待行情', upd.price === 3450 && upd.note === '改到更高目标' && upd.state === 'pending', { price: upd.price, state: upd.state });
  const off = service.toggleRule(r2.id, false);
  check('33_手动停用', off.enabled === false && off.state === 'disabled');
  const on = service.toggleRule(r2.id, true);
  check('34_重新启用后重新等待行情', on.enabled === true && on.state === 'pending');
  const del = service.deleteRule(r2.id);
  check('35_删除规则', del.ok && !service.rules.some((r) => r.id === r2.id));

  // 10. 持久化与重启恢复
  service.toggleRule(r5.id, false);
  const ruleCount = service.rules.length;
  const eventCount = service.events.length;
  const reloaded = new AlertService({ liveService, configPath, channelsPath, fetchImpl: fakeFetch, now: () => now, pollMs: 999999, logger: quietLogger });
  const rst = reloaded.status();
  check('36_重启后规则事件与微信推送配置恢复', rst.rules.length === ruleCount && rst.events.length === eventCount && rst.channels.wechat.configured && rst.channels.wechat.provider === 'pushplus' && reloaded.channels.wechat.token === ppToken, { rules: rst.rules.length, events: rst.events.length, provider: rst.channels.wechat.provider });
  check('37_重启后已停用的规则不参与监控', reloaded.activeSources().size === 0, [...reloaded.activeSources()]);
  // 11. activeSources
  reloaded.toggleRule(r3.id, true);
  check('38_activeSources只包含启用规则的数据源', [...reloaded.activeSources()].join(',') === 'binance', [...reloaded.activeSources()]);
  reloaded.stop();
} catch (error) {
  check('FATAL', false, error?.stack || String(error));
  console.log(error?.stack || error);
} finally {
  service.stop();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
}
const failed = results.filter((r) => !r.ok);
console.log(`\n==== ${results.length - failed.length}/${results.length} passed ====`);
if (failed.length) { console.log('FAILED:', failed.map((f) => f.name).join(', ')); process.exitCode = 1; }
