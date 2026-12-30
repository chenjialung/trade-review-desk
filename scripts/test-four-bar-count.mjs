// 「每4根计数」重置规则回归：分钟按日、小时按周、日线按年（Asia/Shanghai）。
import assert from 'node:assert/strict';
import { computeFourBarMarks, fourBarPeriodKey, fourBarResetMode } from '../src/live/four-bar-number-indicator.ts';

const bj = (s) => Date.parse(s.replace(' ', 'T') + '+08:00');

assert.equal(fourBarResetMode('1m'), 'day');
assert.equal(fourBarResetMode('5m'), 'day');
assert.equal(fourBarResetMode('15m'), 'day');
assert.equal(fourBarResetMode('30m'), 'day');
assert.equal(fourBarResetMode('1h'), 'week');
assert.equal(fourBarResetMode('4h'), 'week');
assert.equal(fourBarResetMode('1d'), 'year');

// 分钟：12-28 日内第4根 -> 4；12-29 第一根重新从1数，该日第4根再次标4。
const five = ['2026-12-28 09:30', '2026-12-28 09:35', '2026-12-28 09:40', '2026-12-28 09:45', '2026-12-28 09:50',
  '2026-12-29 09:30', '2026-12-29 09:35', '2026-12-29 09:40', '2026-12-29 09:45'].map((s) => ({ time: bj(s) }));
const m5 = computeFourBarMarks(five, '5m');
assert.deepEqual(m5.map((x) => [x.index, x.count, x.periodKey]), [[3, 4, '2026-12-28'], [8, 4, '2026-12-29']]);

// 美盘常规时段跨北京时间零点：同一个交易时段不能在北京 00:00 误重置；下一段开盘才重新数。
const usSession = [];
for (let i = 0; i < 11; i += 1) usSession.push({ time: bj('2026-12-28 22:30') + i * 15 * 60_000 });
for (let i = 0; i < 4; i += 1) usSession.push({ time: bj('2026-12-29 22:30') + i * 15 * 60_000 });
const mus = computeFourBarMarks(usSession, '15m');
assert.deepEqual(mus.map((x) => [x.index, x.count]), [[3, 4], [7, 8], [14, 4]]);

// 小时：周一 00:00（北京）属于新的一周；周一 00–07 标 4、8；下周一第一根重新数。
const hourly = [];
for (let h = 0; h < 8; h += 1) hourly.push({ time: bj('2026-12-28 00:00') + h * 3600_000 });
for (let h = 0; h < 4; h += 1) hourly.push({ time: bj('2027-01-04 00:00') + h * 3600_000 });
assert.equal(fourBarPeriodKey(bj('2026-12-28 00:00'), 'week'), 'W2026-12-28');
const mh = computeFourBarMarks(hourly, '1h');
assert.deepEqual(mh.map((x) => [x.index, x.count, x.periodKey]), [[3, 4, 'W2026-12-28'], [7, 8, 'W2026-12-28'], [11, 4, 'W2027-01-04']]);

// 日线：2025 年不串到 2026；2026 第 4 个交易日标4。
const daily = ['2025-12-29', '2025-12-30', '2025-12-31', '2026-01-01', '2026-01-02', '2026-01-05', '2026-01-06', '2026-01-07']
  .map((d) => ({ time: bj(d + ' 00:00') }));
assert.deepEqual(computeFourBarMarks(daily, '1d').map((x) => [x.index, x.count, x.periodKey]), [[6, 4, '2026']]);

// 会话市场当前窗口没有休市缺口，跨北京零点仍属于同一 session。
const truncatedSession = ['2026-12-28 23:50', '2026-12-28 23:55', '2026-12-29 00:00', '2026-12-29 00:05']
  .map((s) => ({ time: bj(s) }));
assert.deepEqual(computeFourBarMarks(truncatedSession, '5m', 'session').map((x) => [x.index, x.count]), [[3, 4]]);

// 24/7 市场午夜前普通缺数不是休市：跨北京零点仍按自然日重置。
const continuous = [];
for (let i = 0; i < 40; i += 1) {
  if (i === 10 || i === 11) continue;
  continuous.push({ time: bj('2026-12-28 23:00') + i * 5 * 60_000 });
}
const continuousMarks = computeFourBarMarks(continuous, '5m', 'continuous');
assert.ok(continuousMarks.some((x) => x.periodKey === '2026-12-29' && x.count === 4), '连续市场缺数后仍应在跨日第4根标4');

// 滚动窗口左缘向右移动：同一根K续接旧序号，不因截断重新从1数。
const rolling = [];
for (let i = 0; i < 12; i += 1) rolling.push({ time: bj('2026-12-28 22:30') + i * 5 * 60_000 });
const shifted = rolling.slice(4);
const shiftedMarks = computeFourBarMarks(shifted, '5m', 'session', { firstCount: 5, firstPeriodKey: '2026-12-28' });
assert.deepEqual(shiftedMarks.map((x) => [x.index, x.count]), [[3, 8], [7, 12]]);

console.log('FOUR_BAR_COUNT_PASS: 分钟按日重置、小时按周重置、日线按年重置，Asia/Shanghai 边界正确');
