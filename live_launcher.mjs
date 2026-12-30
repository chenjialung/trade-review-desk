/**
 * 实时看盘「一键就绪」服务端入口：调用 live_launcher.ps1 检查/启动本机 MT5。
 * 只做本机环境准备（仅打开 MT5，不启动或修改任何代理设置），不涉及交易。
 * 多次并发调用共享同一个进行中的 Promise。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(ROOT, 'live_launcher.ps1');
let inFlight = null;

function powershellPath() {
  const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  const full = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return fs.existsSync(full) ? full : 'powershell.exe';
}

function runPrepareScript() {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') {
      resolve({ ok: false, mt5: { ready: false }, steps: ['一键就绪目前只支持 Windows'], error: 'unsupported platform' });
      return;
    }
    const env = {
      ...process.env,
      PYTHONIOENCODING: 'utf-8',
    };
    let child;
    try {
      child = spawn(powershellPath(), [
        '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT,
      ], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (error) {
      resolve({ ok: false, mt5: { ready: false }, steps: ['无法启动一键就绪脚本：' + (error?.message || error)], error: String(error?.message || error) });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(payload);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      finish({ ok: false, mt5: { ready: false }, steps: ['一键就绪等待超时，请检查 MT5 是否打开'], error: 'timeout' });
    }, 75_000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => finish({ ok: false, mt5: { ready: false }, steps: ['无法运行一键就绪脚本：' + (error?.message || error)], error: String(error?.message || error) }));
    child.on('close', () => {
      let parsed = null;
      for (const line of stdout.split(/\r?\n/).reverse()) {
        const text = line.trim();
        if (!text) continue;
        try { parsed = JSON.parse(text); break; } catch { /* keep looking */ }
      }
      if (parsed && typeof parsed === 'object') finish(parsed);
      else finish({
        ok: false, mt5: { ready: false },
        steps: ['一键就绪脚本没有返回结果' + (stderr.trim() ? '：' + stderr.trim().split(/\r?\n/).slice(-1)[0] : '')],
        error: stderr.trim().slice(-400) || 'empty output',
      });
    });
  });
}

/** 点击「实时看盘」时调用：确保 MT5 已打开（不启动、不重启、不改写代理设置）。 */
export function prepareLiveEnvironment() {
  if (inFlight) return inFlight;
  inFlight = runPrepareScript().finally(() => { inFlight = null; });
  return inFlight;
}
