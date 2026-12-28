/**
 * 实时行情 worker 抗卡顿回归测试（不需要 MT5 / 网络）。
 * 用一个假的 Python worker 模拟：单次请求超时但 worker 随后恢复；以及 worker 真卡死被回收。
 * 运行：node scripts/test-live-resilience.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WorkerHandle } from '../live_service.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'live-resilience-'));
const fake = path.join(tmp, 'fake_worker.py');
fs.writeFileSync(fake, [
  'import json, sys, time',
  'for line in sys.stdin:',
  '    line = line.strip()',
  '    if not line: continue',
  '    req = json.loads(line)',
  '    rid = req.get("id"); cmd = req.get("cmd", "")',
  '    if cmd == "slow":',
  '        time.sleep(0.9)',
  '        print(json.dumps({"id": rid, "ok": True, "data": {"cmd": "slow"}}), flush=True)',
  '    elif cmd == "fast":',
  '        print(json.dumps({"id": rid, "ok": True, "data": {"cmd": "fast"}}), flush=True)',
  '    elif cmd == "hang":',
  '        time.sleep(60)',
  '    else:',
  '        print(json.dumps({"id": rid, "ok": True, "data": {"cmd": cmd}}), flush=True)',
  '',
].join('\n'), 'utf8');

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log(`  PASS  ${name}`); }
  catch (error) { results.push({ name, ok: false }); console.log(`  FAIL  ${name}\n        ${error?.message || error}`); }
}

await check('单次请求超时：不立刻杀 worker；排队的后续请求在它缓过来后正常返回', async () => {
  const handle = new WorkerHandle('fake', 'python', { workerScript: fake, stuckKillMs: 5000 });
  try {
    const t0 = Date.now();
    await assert.rejects(() => handle.request('slow', {}, 250), /请求超时/);
    assert.ok(handle.child, '超时后 worker 不应被立刻杀死');
    const fast = await handle.request('fast', {}, 3000);
    assert.equal(fast.cmd, 'fast');
    assert.ok(Date.now() - t0 >= 800, 'fast 应排在 slow 之后完成（说明同一个 worker 继续工作，没有重拉）');
    assert.ok(handle.child, '恢复后 worker 仍存活');
    const ping = await handle.request('ping', {}, 1000);
    assert.equal(ping.cmd, 'ping');
  } finally {
    handle.kill();
  }
});

await check('worker 真卡死：超过宽限期仍无任何回复才回收', async () => {
  const handle = new WorkerHandle('fake', 'python', { workerScript: fake, stuckKillMs: 700 });
  try {
    await assert.rejects(() => handle.request('hang', {}, 200), /请求超时/);
    assert.ok(handle.child, '刚超时不应立刻杀');
    await new Promise((resolve) => setTimeout(resolve, 1300));
    assert.equal(handle.child, null, '超过宽限期仍无回复，应已被回收');
  } finally {
    handle.kill();
  }
});

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
if (failed.length) process.exit(1);
