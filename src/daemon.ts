import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  ensureDir,
  getServerDir,
  getServerLogPaths,
  readRuntimeInfo,
  removeRuntimeInfo,
  type RuntimeInfo,
} from './config.js';

export async function checkServiceHealthy(url: string, timeoutMs = 1200): Promise<boolean> {
  try {
    const res = await fetch(`${url.replace(/\/+$/, '')}/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return false;
    const json = (await res.json()) as { ok?: boolean; service?: string };
    return json.ok === true && json.service === 't3-team-hub';
  } catch {
    return false;
  }
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function getActiveRuntime(homeDir?: string): Promise<RuntimeInfo | null> {
  const rt = readRuntimeInfo(homeDir);
  if (!rt) return null;
  if (!isProcessAlive(rt.pid)) {
    removeRuntimeInfo(homeDir);
    return null;
  }
  const healthy = await checkServiceHealthy(rt.url);
  return healthy ? rt : null;
}

export interface StartDaemonOptions {
  homeDir?: string;
  host?: string;
  port?: number;
  token?: string;
  readonlyToken?: string;
  cliEntryPath?: string;
}

export async function startDaemon(opts: StartDaemonOptions = {}): Promise<{
  runtime: RuntimeInfo;
  reused: boolean;
  logs: { stdout: string; stderr: string };
}> {
  const logs = getServerLogPaths(opts.homeDir);
  const existing = await getActiveRuntime(opts.homeDir);
  if (existing) {
    const hostMismatch = opts.host && opts.host !== existing.host;
    const portMismatch = opts.port !== undefined && opts.port !== existing.port;
    if (!hostMismatch && !portMismatch) {
      return { runtime: existing, reused: true, logs };
    }
    throw new Error(
      `已有运行中的服务 (PID ${existing.pid}, ${existing.host}:${existing.port})，与请求参数不一致。请先执行 "teamhub stop" 或 "teamhub restart"。`,
    );
  }

  ensureDir(getServerDir(opts.homeDir));
  const stdoutFd = fs.openSync(logs.stdout, 'a', 0o600);
  const stderrFd = fs.openSync(logs.stderr, 'a', 0o600);

  const curFile = fileURLToPath(import.meta.url);
  const isTsSource = curFile.endsWith('.ts');
  const defaultEntry = opts.cliEntryPath ?? path.resolve(path.dirname(curFile), isTsSource ? 'cli.ts' : 'cli.js');

  const childArgs: string[] = [];
  if (isTsSource && !opts.cliEntryPath) {
    childArgs.push('--import', 'tsx', defaultEntry);
  } else {
    childArgs.push(defaultEntry);
  }
  childArgs.push('server', '--foreground');
  if (opts.host) childArgs.push('--host', opts.host);
  if (opts.port !== undefined) childArgs.push('--port', String(opts.port));
  if (opts.homeDir) childArgs.push('--data', opts.homeDir);
  if (opts.token) childArgs.push('--token', opts.token);
  if (opts.readonlyToken) childArgs.push('--readonly-token', opts.readonlyToken);

  let exited = false;
  let exitCode: number | null = null;
  let spawnError: Error | null = null;

  try {
    const child = spawn(process.execPath, childArgs, {
      detached: true,
      windowsHide: true,
      stdio: ['ignore', stdoutFd, stderrFd],
      env: { ...process.env },
    });
    child.once('error', (err) => {
      spawnError = err;
      exited = true;
    });
    child.once('exit', (code) => {
      exitCode = code;
      exited = true;
    });
    child.unref();
  } finally {
    fs.closeSync(stdoutFd);
    fs.closeSync(stderrFd);
  }

  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (spawnError) {
      throw new Error(`后台进程启动失败: ${(spawnError as Error).message}`);
    }
    if (exited) {
      const tail = readTail(logs.stderr, 20);
      throw new Error(
        `后台服务启动后立即退出 (code=${exitCode})。\n请检查日志 ${logs.stderr}${tail ? `\n--- stderr ---\n${tail}` : ''}`,
      );
    }
    const active = await getActiveRuntime(opts.homeDir);
    if (active) {
      return { runtime: active, reused: false, logs };
    }
    await delay(150);
  }

  const tail = readTail(logs.stderr, 20);
  throw new Error(
    `等待后台服务就绪超时 (10s)。请检查日志 ${logs.stderr}${tail ? `\n--- stderr ---\n${tail}` : ''}`,
  );
}

export async function stopDaemon(homeDir?: string): Promise<{ stopped: boolean; pid?: number; url?: string }> {
  const rt = readRuntimeInfo(homeDir);
  if (!rt) {
    return { stopped: false };
  }
  const pid = rt.pid;
  const url = rt.url;
  if (isProcessAlive(pid)) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // ignore if already exiting
    }
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && isProcessAlive(pid)) {
      await delay(100);
    }
    if (isProcessAlive(pid)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // ignore
      }
    }
  }
  removeRuntimeInfo(homeDir);
  return { stopped: true, pid, url };
}

export function readTail(filePath: string, lines = 40): string {
  if (!fs.existsSync(filePath)) return '';
  const content = fs.readFileSync(filePath, 'utf8');
  const all = content.split(/\r?\n/);
  return all.slice(Math.max(0, all.length - lines)).join('\n').trim();
}

export async function openBrowserUrl(url: string): Promise<void> {
  if (process.platform === 'win32') {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', "$ErrorActionPreference='Stop'; Start-Process -FilePath ([Console]::In.ReadToEnd())"],
        { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] },
      );
      child.once('error', reject);
      child.once('close', (code) => (code === 0 ? resolve() : reject(new Error(`open browser exited ${code}`))));
      child.stdin.end(url);
    });
    return;
  }
  const cmd = process.platform === 'darwin' ? 'open' : 'xdg-open';
  const child = spawn(cmd, [url], { detached: true, stdio: 'ignore' });
  child.unref();
}
