#!/usr/bin/env node
import process from 'node:process';
import {
  ensureServerConfig,
  generateToken,
  getBlobsDir,
  getDbPath,
  getHomeDir,
  getServerLogPaths,
  listLanIpv4Addresses,
  loadConfig,
  readRuntimeInfo,
  removeRuntimeInfo,
  resolveProfile,
  saveConfig,
  writeRuntimeInfo,
} from './config.js';
import {
  checkServiceHealthy,
  openBrowserUrl,
  readTail,
  startDaemon,
  stopDaemon,
} from './daemon.js';
import { HubApiClient } from './client/api-client.js';
import { exportHubToDir, importLocalTeamDocs } from './client/local-io.js';
import {
  getSkillInstallStatus,
  installSkill,
  uninstallSkill,
  type SkillTargetAgent,
} from './client/skill-installer.js';
import { createBackup, inspectBundleOffline, restoreBackup } from './db/backup.js';
import { mergeDatabases, renderMergeReportMarkdown, type DocMergeStrategy } from './db/merge.js';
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
  teamhub start [--host 0.0.0.0] [--port 43210] [--open] [--show-token]   后台无黑窗常驻启动（已启动则直接复用）
  teamhub restart [--host ...] [--port ...]                               重启后台服务
  teamhub stop [--data <dir>]                                             停止后台服务
  teamhub status [--data <dir>]                                           查看服务运行状态与健康检查
  teamhub logs [--lines 50] [--data <dir>]                                查看后台服务日志
  teamhub open [--data <dir>]                                             用默认浏览器一键免输 Token 打开 Web 看板
  teamhub server [--daemon] [--host 127.0.0.1] [--port 43210] [--data <dir>] [--token <tok>] [--readonly-token <tok>]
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

  teamhub backup --out <dir|file.tar.gz> [--include-config] [--data <dir>]
  teamhub restore <dir|file.tar.gz> [--with-config] [--force] [--data <dir>]
  teamhub inspect <db|dir|file.tar.gz>                                    纯离线只读查看任意库/备份摘要（不起服务）
  teamhub merge-db <src1> <src2> [src3...] [--out <newDir>] [--dry-run] [--doc-strategy latest|keep-first|side-by-side] [--open]
                                                                          多库合并到独立目录 + 离线对比预览（绝不自动恢复）

  teamhub teams [-p <profile>]
  teamhub handoffs [--open] [--grouped] [--team <slug>] [-p <profile>]
  teamhub cleanup-zombies [--dry-run] [-p <profile>]                      清理已有后续轮次或已终结链的历史僵尸交接单（幂等）
  teamhub timeline [--from YYYY-MM-DD] [--until YYYY-MM-DD] [-p <profile>]

  teamhub install-skill [--agent agents|codex|claude|cursor|gemini|cc-switch|all] [--dir <path>] [--copy]
                                                                          默认以软链方式安装到 ~/.agents/skills/t3-team-hub
  teamhub skill-status                                                    反向查询所有已安装位置、软链目标与有效状态
  teamhub uninstall-skill [--agent ... | --dir <path> | --all-installed]  卸载技能（仅删软链，不删仓库源码）
`);
}

function makeClient(flags: Record<string, string | boolean>): HubApiClient {
  const homeDir = strFlag(flags, 'data');
  const profileName = strFlag(flags, 'profile');
  const { name, profile } = resolveProfile(profileName, homeDir);
  return new HubApiClient({ baseUrl: profile.url, token: profile.token, profileName: name, homeDir });
}

function printLanHints(host: string, port: number): void {
  if (host === '0.0.0.0') {
    const ips = listLanIpv4Addresses();
    if (ips.length > 0) {
      console.log(`  局域网MCP : ${ips.map((ip) => `http://${ip}:${port}/mcp`).join(' | ')}`);
    }
  }
}

async function cmdStart(flags: Record<string, string | boolean>): Promise<void> {
  const homeDir = strFlag(flags, 'data');
  const host = strFlag(flags, 'host');
  const portRaw = strFlag(flags, 'port');
  const port = portRaw !== undefined ? Number(portRaw) : undefined;
  const token = strFlag(flags, 'token');
  const readonlyToken = strFlag(flags, 'readonly-token');

  const { runtime, reused, logs } = await startDaemon({
    homeDir,
    host,
    port,
    token,
    readonlyToken,
  });
  const { server: cfg } = ensureServerConfig({ homeDir });

  console.log(reused ? `t3-team-hub 后台服务已在运行（已复用）` : `t3-team-hub 后台服务已启动`);
  console.log(`  PID       : ${runtime.pid}`);
  console.log(`  监听地址  : ${runtime.host}:${runtime.port}`);
  console.log(`  Web 看板  : ${runtime.url}/`);
  console.log(`  Remote MCP: ${runtime.url}/mcp`);
  printLanHints(runtime.host, runtime.port);
  console.log(`  数据目录  : ${runtime.dataDir}`);
  console.log(`  日志文件  : ${logs.stdout}`);
  if (boolFlag(flags, 'show-token')) {
    console.log(`  主 Token  : ${cfg.token}`);
    if (cfg.readonlyToken) console.log(`  只读Token : ${cfg.readonlyToken}`);
  }
  if (boolFlag(flags, 'open')) {
    await openBrowserUrl(`${runtime.url}/?token=${encodeURIComponent(cfg.token)}`);
  }
}

async function cmdServer(flags: Record<string, string | boolean>): Promise<void> {
  if (boolFlag(flags, 'daemon') && !boolFlag(flags, 'foreground')) {
    await cmdStart(flags);
    return;
  }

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
  printLanHints(running.host, running.port);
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
    console.log(JSON.stringify({ running: false }, null, 2));
    return;
  }
  const healthy = await checkServiceHealthy(rt.url);
  const lan = rt.host === '0.0.0.0' ? listLanIpv4Addresses().map((ip) => `http://${ip}:${rt.port}`) : [];
  console.log(JSON.stringify({ running: healthy, ...rt, healthy, lan }, null, 2));
}

async function cmdStop(flags: Record<string, string | boolean>): Promise<void> {
  const homeDir = strFlag(flags, 'data');
  const res = await stopDaemon(homeDir);
  if (!res.stopped) {
    console.log('未检测到运行中的本地服务。');
    return;
  }
  console.log(`已停止 t3-team-hub 服务 (PID ${res.pid}, ${res.url})。`);
}

function cmdLogs(flags: Record<string, string | boolean>): void {
  const homeDir = strFlag(flags, 'data');
  const lines = Number(strFlag(flags, 'lines') || '50');
  const logs = getServerLogPaths(homeDir);
  const outTail = readTail(logs.stdout, lines);
  const errTail = readTail(logs.stderr, lines);
  console.log(`=== stdout (${logs.stdout}) ===`);
  console.log(outTail || '(空)');
  console.log(`\n=== stderr (${logs.stderr}) ===`);
  console.log(errTail || '(空)');
}

async function cmdOpen(flags: Record<string, string | boolean>): Promise<void> {
  const homeDir = strFlag(flags, 'data');
  const { runtime } = await startDaemon({ homeDir });
  const { server: cfg } = ensureServerConfig({ homeDir });
  await openBrowserUrl(`${runtime.url}/?token=${encodeURIComponent(cfg.token)}`);
  console.log(`已在默认浏览器打开 Web 看板：${runtime.url}/`);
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
    case 'start':
      await cmdStart(flags);
      return;
    case 'restart':
      await cmdStop(flags);
      await cmdStart(flags);
      return;
    case 'server':
      await cmdServer(flags);
      return;
    case 'status':
      await cmdStatus(flags);
      return;
    case 'stop':
      await cmdStop(flags);
      return;
    case 'logs':
      cmdLogs(flags);
      return;
    case 'open':
      await cmdOpen(flags);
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
    case 'backup': {
      const outPath = strFlag(flags, 'out');
      if (!outPath) throw new Error('用法: teamhub backup --out <dir|file.tar.gz> [--include-config] [--data <dir>]');
      const res = createBackup({
        homeDir: strFlag(flags, 'data'),
        outPath,
        includeConfig: boolFlag(flags, 'include-config'),
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    case 'restore': {
      const sourcePath = positionals[1];
      if (!sourcePath) throw new Error('用法: teamhub restore <backupDir|file.tar.gz> [--with-config] [--force] [--data <dir>]');
      const res = await restoreBackup({
        sourcePath,
        homeDir: strFlag(flags, 'data'),
        force: boolFlag(flags, 'force'),
        withConfig: boolFlag(flags, 'with-config'),
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    case 'inspect': {
      const sourcePath = positionals[1];
      if (!sourcePath) throw new Error('用法: teamhub inspect <teamhub.db|backupDir|file.tar.gz>');
      const report = inspectBundleOffline(sourcePath);
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    case 'merge-db': {
      const sources = positionals.slice(1);
      if (sources.length < 2) {
        throw new Error(
          '用法: teamhub merge-db <src1> <src2> [src3...] [--out <newDir>] [--dry-run] [--doc-strategy latest|keep-first|side-by-side] [--open]',
        );
      }
      const dryRun = boolFlag(flags, 'dry-run');
      const strategy = (strFlag(flags, 'doc-strategy') || 'latest') as DocMergeStrategy;
      if (!['latest', 'keep-first', 'side-by-side'].includes(strategy)) {
        throw new Error(`无效 --doc-strategy: ${strategy}（可选 latest | keep-first | side-by-side）`);
      }
      const report = mergeDatabases({
        sources,
        outDir: strFlag(flags, 'out'),
        docStrategy: strategy,
        dryRun,
        homeDir: strFlag(flags, 'data'),
      });
      if (boolFlag(flags, 'json')) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(renderMergeReportMarkdown(report));
        if (report.artifacts.previewHtmlPath) {
          console.log(`离线只读预览页: ${report.artifacts.previewHtmlPath}`);
        }
      }
      if (boolFlag(flags, 'open') && report.artifacts.previewHtmlPath) {
        await openBrowserUrl(report.artifacts.previewHtmlPath);
      }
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
      if (boolFlag(flags, 'grouped')) qs.set('groupByChain', 'true');
      const team = strFlag(flags, 'team');
      if (team) qs.set('teamSlug', team);
      const res = await client.requestJson('GET', `/api/v1/handoffs?${qs.toString()}`);
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    case 'cleanup-zombies': {
      const client = makeClient(flags);
      const res = await client.requestJson('POST', '/api/v1/handoffs/cleanup-zombies', {
        dryRun: boolFlag(flags, 'dry-run'),
      });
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
      const agent = (strFlag(flags, 'agent') || 'agents') as SkillTargetAgent;
      const res = installSkill(agent, {
        hubHomeDir: strFlag(flags, 'data'),
        customDir: strFlag(flags, 'dir'),
        mode: boolFlag(flags, 'copy') ? 'copy' : 'link',
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    case 'skill-status':
    case 'skills': {
      const res = getSkillInstallStatus({ hubHomeDir: strFlag(flags, 'data') });
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    case 'uninstall-skill': {
      const agent = (strFlag(flags, 'agent') || 'agents') as SkillTargetAgent;
      const res = uninstallSkill(agent, {
        hubHomeDir: strFlag(flags, 'data'),
        customDir: strFlag(flags, 'dir'),
        allInstalled: boolFlag(flags, 'all-installed'),
      });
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
