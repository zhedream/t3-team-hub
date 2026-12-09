#!/usr/bin/env node
import process from 'node:process';
import {
  ensureServerConfig,
  generateToken,
  getBlobsDir,
  getDbPath,
  getHomeDir,
  loadConfig,
  readRuntimeInfo,
  removeRuntimeInfo,
  resolveProfile,
  saveConfig,
  writeRuntimeInfo,
} from './config.js';
import { HubApiClient } from './client/api-client.js';
import { exportHubToDir, importLocalTeamDocs } from './client/local-io.js';
import { installSkill, uninstallSkill, type SkillTargetAgent } from './client/skill-installer.js';
import { HubService } from './domain/hub-service.js';
import { runStdioMcpProxy } from './mcp-stdio.js';
import { startHubHttpServer } from './server/http-server.js';
import type { TeamMode } from './types.js';

interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | boolean>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]!;
    if (tok.startsWith('--')) {
      const eq = tok.indexOf('=');
      if (eq > 0) {
        flags[tok.slice(2, eq)] = tok.slice(eq + 1);
      } else {
        const key = tok.slice(2);
        const next = argv[i + 1];
        if (next && !next.startsWith('-')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else if (tok.startsWith('-') && tok.length === 2) {
      const shortMap: Record<string, string> = {
        p: 'profile',
        o: 'out',
        h: 'help',
        d: 'data',
      };
      const key = shortMap[tok[1]!] || tok.slice(1);
      const next = argv[i + 1];
      if (next && !next.startsWith('-') && key !== 'help') {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positionals.push(tok);
    }
  }
  return { positionals, flags };
}

function strFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  const val = flags[key];
  return typeof val === 'string' ? val : undefined;
}

function boolFlag(flags: Record<string, string | boolean>, key: string): boolean {
  return flags[key] === true || flags[key] === 'true';
}

function printHelp(): void {
  console.log(`t3-team-hub (CLI: teamhub / t3-team-hub)

用法:
  teamhub server [--host 127.0.0.1] [--port 43210] [--data <dir>] [--token <tok>] [--readonly-token <tok>]
  teamhub status [--data <dir>]
  teamhub stop [--data <dir>]
  teamhub token [--rotate] [--readonly] [--data <dir>]

  teamhub profile list
  teamhub profile add <name> <url> <token>
  teamhub profile use <name>
  teamhub profile remove <name>

  teamhub mcp [-p <profile>]                    启动本地 stdio MCP 代理（直连远端 Hub + 本地缓存拉取）
  teamhub upload <file> [--handoff H-xxxx] [--project <slug>] [--team <slug>] [--summary "..."] [-p <profile>]
  teamhub fetch <A-xxxx|H-xxxx|hub://...> [--out <path>] [-p <profile>]

  teamhub import-local <dir> --project <slug> --team <slug> [--mode pair|full] [--branch <name>] [--dry-run]
  teamhub export --out <dir> [--project <slug>] [--team <slug>] [-p <profile>]

  teamhub teams [-p <profile>]
  teamhub handoffs [--open] [--team <slug>] [-p <profile>]
  teamhub timeline [--from YYYY-MM-DD] [--until YYYY-MM-DD] [-p <profile>]

  teamhub install-skill [--agent all|agents|codex|claude|cc-switch]
  teamhub uninstall-skill [--agent all|agents|codex|claude|cc-switch]
`);
}

function makeClient(flags: Record<string, string | boolean>): HubApiClient {
  const homeDir = strFlag(flags, 'data');
  const profileName = strFlag(flags, 'profile');
  const { name, profile } = resolveProfile(profileName, homeDir);
  return new HubApiClient({ baseUrl: profile.url, token: profile.token, profileName: name, homeDir });
}

async function cmdServer(flags: Record<string, string | boolean>): Promise<void> {
  const homeDir = strFlag(flags, 'data');
  const host = strFlag(flags, 'host');
  const portRaw = strFlag(flags, 'port');
  const port = portRaw !== undefined ? Number(portRaw) : undefined;
  const token = strFlag(flags, 'token');
  const readonlyToken = strFlag(flags, 'readonly-token');

  const { server: cfg, created } = ensureServerConfig({
    homeDir,
    host,
    port,
    token,
    readonlyToken,
  });

  const hub = new HubService({
    dbPath: getDbPath(homeDir),
    blobsDir: getBlobsDir(homeDir),
    signingSecret: cfg.signingSecret,
  });

  const running = await startHubHttpServer({
    hub,
    host: cfg.host,
    port: cfg.port,
    token: cfg.token,
    readonlyToken: cfg.readonlyToken,
  });

  writeRuntimeInfo(
    {
      pid: process.pid,
      host: running.host,
      port: running.port,
      url: running.url,
      dataDir: getHomeDir(homeDir),
      startedAt: new Date().toISOString(),
      version: '0.1.0',
    },
    homeDir,
  );

  console.log(`t3-team-hub 服务已启动`);
  console.log(`  监听地址 : ${running.host}:${running.port}`);
  console.log(`  Web 看板 : ${running.url}/`);
  console.log(`  Remote MCP: ${running.url}/mcp`);
  console.log(`  数据目录 : ${getHomeDir(homeDir)}`);
  if (created || boolFlag(flags, 'show-token')) {
    console.log(`  主 Token : ${cfg.token}`);
    if (cfg.readonlyToken) console.log(`  只读Token: ${cfg.readonlyToken}`);
  } else {
    console.log(`  主 Token : (已保存在 ~/.t3-team-hub/config.json，运行 "teamhub token" 查看)`);
  }

  const shutdown = async () => {
    removeRuntimeInfo(homeDir);
    await running.close();
    hub.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

async function cmdStatus(flags: Record<string, string | boolean>): Promise<void> {
  const homeDir = strFlag(flags, 'data');
  const rt = readRuntimeInfo(homeDir);
  if (!rt) {
    console.log('未检测到本地运行中的 t3-team-hub 服务。');
    return;
  }
  let healthy = false;
  try {
    const res = await fetch(`${rt.url}/health`);
    healthy = res.ok;
  } catch {
    healthy = false;
  }
  console.log(JSON.stringify({ ...rt, healthy }, null, 2));
}

function cmdStop(flags: Record<string, string | boolean>): void {
  const homeDir = strFlag(flags, 'data');
  const rt = readRuntimeInfo(homeDir);
  if (!rt) {
    console.log('未检测到运行中的本地服务。');
    return;
  }
  try {
    process.kill(rt.pid, 'SIGTERM');
    removeRuntimeInfo(homeDir);
    console.log(`已发送停止信号至 PID ${rt.pid} (${rt.url})。`);
  } catch (err) {
    removeRuntimeInfo(homeDir);
    console.log(`进程 ${rt.pid} 已不存在，已清理 runtime.json。（${err instanceof Error ? err.message : String(err)}）`);
  }
}

function cmdToken(flags: Record<string, string | boolean>): void {
  const homeDir = strFlag(flags, 'data');
  const { config, server } = ensureServerConfig({ homeDir });
  if (boolFlag(flags, 'rotate')) {
    if (boolFlag(flags, 'readonly')) {
      server.readonlyToken = generateToken('thr');
    } else {
      server.token = generateToken('th');
      if (config.profiles.local) config.profiles.local.token = server.token;
    }
    saveConfig(config, homeDir);
    console.log('Token 已轮换（如服务正在运行，请重启 teamhub server 使新 Token 生效）。');
  } else if (boolFlag(flags, 'readonly') && !server.readonlyToken) {
    server.readonlyToken = generateToken('thr');
    saveConfig(config, homeDir);
    console.log('已生成只读 Token（如服务正在运行，请重启 teamhub server 生效）。');
  }
  console.log(`readwrite: ${server.token}`);
  if (server.readonlyToken) console.log(`readonly : ${server.readonlyToken}`);
}

function cmdProfile(positionals: string[], flags: Record<string, string | boolean>): void {
  const homeDir = strFlag(flags, 'data');
  const sub = positionals[1] || 'list';
  const cfg = loadConfig(homeDir);

  if (sub === 'list') {
    console.log(`defaultProfile: ${cfg.defaultProfile}`);
    for (const [name, p] of Object.entries(cfg.profiles)) {
      const mark = name === cfg.defaultProfile ? '*' : ' ';
      const masked = p.token.length > 10 ? `${p.token.slice(0, 6)}...${p.token.slice(-4)}` : '***';
      console.log(`  ${mark} ${name}\t${p.url}\t${masked}`);
    }
    return;
  }
  if (sub === 'add') {
    const [, , name, url, token] = positionals;
    if (!name || !url || !token) {
      throw new Error('用法: teamhub profile add <name> <url> <token>');
    }
    cfg.profiles[name] = { url: url.replace(/\/+$/, ''), token };
    if (!cfg.defaultProfile) cfg.defaultProfile = name;
    saveConfig(cfg, homeDir);
    console.log(`已保存 profile "${name}" -> ${url}`);
    return;
  }
  if (sub === 'use') {
    const name = positionals[2];
    if (!name || !cfg.profiles[name]) {
      throw new Error(`Profile "${name || ''}" 不存在`);
    }
    cfg.defaultProfile = name;
    saveConfig(cfg, homeDir);
    console.log(`默认 profile 已切换为 "${name}"`);
    return;
  }
  if (sub === 'remove') {
    const name = positionals[2];
    if (!name || !cfg.profiles[name]) {
      throw new Error(`Profile "${name || ''}" 不存在`);
    }
    delete cfg.profiles[name];
    if (cfg.defaultProfile === name) {
      cfg.defaultProfile = Object.keys(cfg.profiles)[0] || 'local';
    }
    saveConfig(cfg, homeDir);
    console.log(`已移除 profile "${name}"`);
    return;
  }
  throw new Error(`未知 profile 子命令: ${sub}`);
}

async function main(): Promise<void> {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const cmd = positionals[0];

  if (!cmd || boolFlag(flags, 'help') || cmd === 'help') {
    printHelp();
    return;
  }

  switch (cmd) {
    case 'server':
      await cmdServer(flags);
      return;
    case 'status':
      await cmdStatus(flags);
      return;
    case 'stop':
      cmdStop(flags);
      return;
    case 'token':
      cmdToken(flags);
      return;
    case 'profile':
      cmdProfile(positionals, flags);
      return;
    case 'mcp':
      await runStdioMcpProxy({
        profileName: strFlag(flags, 'profile'),
        homeDir: strFlag(flags, 'data'),
      });
      return;
    case 'upload': {
      const filePath = positionals[1];
      if (!filePath) throw new Error('用法: teamhub upload <filePath> [--handoff H-xxxx] [--summary "..."]');
      const client = makeClient(flags);
      const res = await client.uploadFile(filePath, {
        summary: strFlag(flags, 'summary'),
        handoffId: strFlag(flags, 'handoff'),
        docId: strFlag(flags, 'doc'),
        projectSlug: strFlag(flags, 'project'),
        teamSlug: strFlag(flags, 'team'),
        actorRole: strFlag(flags, 'role'),
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    case 'fetch': {
      const ref = positionals[1];
      if (!ref) throw new Error('用法: teamhub fetch <A-xxxx|H-xxxx|hub://...> [--out <path>]');
      const client = makeClient(flags);
      const res = await client.fetchToLocal(ref, { outPath: strFlag(flags, 'out') });
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    case 'import-local': {
      const dir = positionals[1];
      const projectSlug = strFlag(flags, 'project');
      const teamSlug = strFlag(flags, 'team');
      if (!dir || !projectSlug || !teamSlug) {
        throw new Error('用法: teamhub import-local <localDir> --project <slug> --team <slug>');
      }
      const client = makeClient(flags);
      const res = await importLocalTeamDocs(client, {
        localDir: dir,
        projectSlug,
        teamSlug,
        teamName: strFlag(flags, 'name'),
        mode: strFlag(flags, 'mode') as TeamMode | undefined,
        branch: strFlag(flags, 'branch'),
        dryRun: boolFlag(flags, 'dry-run'),
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    case 'export': {
      const outDir = strFlag(flags, 'out');
      if (!outDir) throw new Error('用法: teamhub export --out <dir> [--project <slug>] [--team <slug>]');
      const client = makeClient(flags);
      const res = await exportHubToDir(client, {
        outDir,
        projectSlug: strFlag(flags, 'project'),
        teamSlug: strFlag(flags, 'team'),
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    case 'teams': {
      const client = makeClient(flags);
      const res = await client.requestJson('GET', '/api/v1/teams');
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    case 'handoffs': {
      const client = makeClient(flags);
      const qs = new URLSearchParams();
      if (boolFlag(flags, 'open')) qs.set('status', 'open,acked');
      const team = strFlag(flags, 'team');
      if (team) qs.set('teamSlug', team);
      const res = await client.requestJson('GET', `/api/v1/handoffs?${qs.toString()}`);
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    case 'timeline': {
      const client = makeClient(flags);
      const qs = new URLSearchParams();
      const from = strFlag(flags, 'from');
      const until = strFlag(flags, 'until');
      if (from) qs.set('from', from);
      if (until) qs.set('until', until);
      const res = await client.requestJson('GET', `/api/v1/timeline?${qs.toString()}`);
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    case 'install-skill': {
      const agent = (strFlag(flags, 'agent') || 'all') as SkillTargetAgent;
      const res = installSkill(agent);
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    case 'uninstall-skill': {
      const agent = (strFlag(flags, 'agent') || 'all') as SkillTargetAgent;
      const res = uninstallSkill(agent);
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    default:
      throw new Error(`未知命令: ${cmd}（运行 "teamhub --help" 查看用法）`);
  }
}

main().catch((err) => {
  console.error(`错误: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
