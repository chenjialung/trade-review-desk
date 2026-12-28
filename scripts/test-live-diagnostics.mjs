/**
 * 实时行情诊断日志 + worker 超时/卡死/退出/错误回复 记录 —— 单元测试（不需要 MT5 / 网络）。
 * 运行：node scripts/test-live-diagnostics.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WorkerHandle, LiveService } from '../live_service.mjs';

const python = process.env.PYTHON_PATH || 'python';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'live-diag-test-'));
const fake = path.join(tmp, 'fake_worker.py');
fs.writeFileSync(fake, [
  'import json, sys, time',
  'for line in sys.stdin:',
  '    line = line.strip()',
  '    if not line: continue',
  '    req = json.loads(line)',
  '    rid = req.get("id"); cmd = req.get("cmd", "")',
  '    if cmd == "ok":',
  '        print(json.dumps({"id": rid, "ok": True, "data": {"cmd": "ok"}}), flush=True)',
  '    elif cmd == "slow":',
  '        time.sleep(0.8)',
  '        print(json.dumps({"id": rid, "ok": True, "data": {"cmd": "slow"}}), flush=True)',
  '    elif cmd == "fail":',
  '        print(json.dumps({"id": rid, "ok": False, "error": "MT5 终端与券商连接已断开，正在等待终端自动重连（FAKE 15m 暂无新 K 线）"}, ensure_ascii=False), flush=True)',
  '    elif cmd == "hang":',
  '        time.sleep(30)',
  '    elif cmd == "crash":',
  '        sys.stderr.write("fake worker boom\\n"); sys.stderr.flush(); sys.exit(3)',
  '    else:',
  '        print(json.dumps({"id": rid, "ok": True, "data": {"cmd": cmd}}), flush=True)',
  '',
].join('\n'), 'utf8');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log(`PASS  ${name}`); }
  catch (error) { results.push({ name, ok: false }); console.log(`FAIL  ${name}\n      ${error?.message || error}`); }
}

try {
  await check('1_worker 启动与错误回复写日志；同一错误 15 秒内只记一次，错误原文完整保留', async () => {
    const logs = [];
    const handle = new WorkerHandle('mt5', python, { workerScript: fake, log: (line) => logs.push(String(line)) });
    try {
      const ok = await handle.request('ok', {}, 3000);
      assert.equal(ok.cmd, 'ok');
      assert.ok(logs.some((l) => l.includes('worker started') && l.includes('restarts=1')), '应有 worker started');
      for (let i = 0; i < 3; i += 1) await assert.rejects(() => handle.request('fail', {}, 3000), /终端与券商连接已断开/);
      await wait(60);
      const errLogs = logs.filter((l) => l.includes('request error cmd=fail'));
      assert.equal(errLogs.length, 1, '三次相同错误只应记录一次');
      assert.ok(errLogs[0].includes('终端与券商连接已断开'), '日志应带错误原文');
    } finally { handle.kill(); }
  });

  await check('2_请求超时写日志（cmd/超时毫秒），慢回复后 worker 仍存活并继续服务', async () => {
    const logs = [];
    const handle = new WorkerHandle('mt5', python, { workerScript: fake, log: (line) => logs.push(String(line)) });
    try {
      await assert.rejects(() => handle.request('slow', {}, 200), /请求超时/);
      await wait(40);
      assert.ok(logs.some((l) => l.includes('request timeout cmd=slow') && l.includes('timeoutMs=200')), '应有 request timeout 日志');
      assert.ok(handle.child, '单次超时不应杀 worker');
      const ok = await handle.request('ok', {}, 3000);
      assert.equal(ok.cmd, 'ok');
      assert.ok(!logs.some((l) => l.includes('worker stuck')), '未卡死不应记 stuck');
    } finally { handle.kill(); }
  });

  await check('3_worker 真卡死：超过宽限期记录 stuck 并回收，不误记正常退出', async () => {
    const logs = [];
    const handle = new WorkerHandle('mt5', python, { workerScript: fake, stuckKillMs: 600, log: (line) => logs.push(String(line)) });
    try {
      await assert.rejects(() => handle.request('hang', {}, 150), /请求超时/);
      assert.ok(handle.child, '刚超时不应立刻杀');
      await wait(1000);
      assert.equal(handle.child, null, '超过宽限期应被回收');
      assert.ok(logs.some((l) => l.includes('worker stuck') && l.includes('killing')), '应有 stuck/killing 日志');
      assert.ok(!logs.some((l) => l.includes('worker exited')), '主动回收不应记成异常退出');
    } finally { handle.kill(); }
  });

  await check('4_worker 异常退出记录退出码与 stderr；下次请求自动重启并记录 restarts=2', async () => {
    const logs = [];
    const handle = new WorkerHandle('mt5', python, { workerScript: fake, log: (line) => logs.push(String(line)) });
    try {
      assert.equal((await handle.request('ok', {}, 3000)).cmd, 'ok');
      await assert.rejects(() => handle.request('crash', {}, 3000), /code=3|boom|退出/);
      await wait(150);
      const exitLog = logs.find((l) => l.includes('worker exited'));
      assert.ok(exitLog && exitLog.includes('code=3') && exitLog.includes('fake worker boom'), `退出日志应含 code=3 与 stderr：${exitLog}`);
      assert.equal((await handle.request('ok', {}, 3000)).cmd, 'ok');
      assert.equal(logs.filter((l) => l.includes('worker started')).length, 2);
      assert.ok(logs.some((l) => l.includes('worker started') && l.includes('restarts=2')));
    } finally { handle.kill(); }
  });

  await check('5_LiveService 诊断文件：自动建目录、带 ISO 时间戳、过滤换行；超过 512KB 轮转为 .old；null 可关闭', async () => {
    const dir = path.join(tmp, 'nested', 'logs');
    const file = path.join(dir, 'live-diagnostics.log');
    const svc = new LiveService({ idleMs: 60_000, diagnosticsFile: file });
    try {
      svc.diag('[mt5] first line\r\nsecond line');
      let text = fs.readFileSync(file, 'utf8');
      assert.match(text, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z \[mt5\] first line second line\n$/, '格式应为 ISO 时间 + 单行内容');
      fs.writeFileSync(file, 'x'.repeat(600 * 1024), 'utf8');
      svc.diag('[mt5] after rotate');
      text = fs.readFileSync(file, 'utf8');
      assert.ok(text.length < 300 && text.includes('after rotate') && text.includes('[mt5] after rotate'), '轮转后当前文件只应包含新行');
      assert.ok(fs.existsSync(`${file}.old`), '旧日志应轮转为 .old');
    } finally { svc.stop(); }
    const off = path.join(tmp, 'disabled.log');
    const svcOff = new LiveService({ idleMs: 60_000, diagnosticsFile: null });
    try { svcOff.diag('should not write'); assert.equal(fs.existsSync(off), false); } finally { svcOff.stop(); }
  });
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length) process.exit(1);
