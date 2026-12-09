import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface HubProfile {
  url: string;
  token: string;
  readonlyToken?: string;
}

export interface ServerConfigSection {
  host: string;
  port: number;
  token: string;
  readonlyToken?: string;
  signingSecret: string;
}

export interface HubConfigFile {
  defaultProfile: string;
  profiles: Record<string, HubProfile>;
  server?: ServerConfigSection;
}

export interface RuntimeInfo {
  pid: number;
  host: string;
  port: number;
  url: string;
  dataDir: string;
  startedAt: string;
  version: string;
}

export function getHomeDir(overrideDir?: string): string {
  const base = overrideDir ?? process.env.T3_TEAM_HUB_HOME ?? path.join(os.homedir(), '.t3-team-hub');
  return path.resolve(base);
}

export function getConfigPath(homeDir?: string): string {
  return path.join(getHomeDir(homeDir), 'config.json');
}

export function getServerDir(homeDir?: string): string {
  return path.join(getHomeDir(homeDir), 'server');
}

export function getDbPath(homeDir?: string): string {
  return path.join(getServerDir(homeDir), 'teamhub.db');
}

export function getBlobsDir(homeDir?: string): string {
  return path.join(getServerDir(homeDir), 'blobs');
}

export function getRuntimePath(homeDir?: string): string {
  return path.join(getServerDir(homeDir), 'runtime.json');
}

export function getServerLogPaths(homeDir?: string): { stdout: string; stderr: string } {
  const dir = getServerDir(homeDir);
  return {
    stdout: path.join(dir, 'server.stdout.log'),
    stderr: path.join(dir, 'server.stderr.log'),
  };
}

export function listLanIpv4Addresses(): string[] {
  const ifaces = os.networkInterfaces();
  const result: string[] = [];
  for (const entries of Object.values(ifaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family === 'IPv4' && !entry.internal) {
        result.push(entry.address);
      }
    }
  }
  return Array.from(new Set(result));
}

export function getCacheDir(profileName: string, homeDir?: string): string {
  const safeProfile = profileName.replace(/[^a-zA-Z0-9._-]/g, '_');
  return path.join(getHomeDir(homeDir), 'cache', safeProfile);
}

export function generateToken(prefix = 'th'): string {
  return `${prefix}_${crypto.randomBytes(24).toString('hex')}`;
}

export function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

export function loadConfig(homeDir?: string): HubConfigFile {
  const cfgPath = getConfigPath(homeDir);
  if (!fs.existsSync(cfgPath)) {
    return { defaultProfile: 'local', profiles: {} };
  }
  const raw = fs.readFileSync(cfgPath, 'utf8');
  const parsed = JSON.parse(raw) as Partial<HubConfigFile>;
  return {
    defaultProfile: parsed.defaultProfile || 'local',
    profiles: parsed.profiles || {},
    server: parsed.server,
  };
}

export function saveConfig(config: HubConfigFile, homeDir?: string): void {
  const dir = getHomeDir(homeDir);
  ensureDir(dir);
  const cfgPath = getConfigPath(homeDir);
  fs.writeFileSync(cfgPath, JSON.stringify(config, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600,
  });
}

export function ensureServerConfig(
  opts: {
    homeDir?: string;
    host?: string;
    port?: number;
    token?: string;
    readonlyToken?: string;
  } = {},
): { config: HubConfigFile; server: ServerConfigSection; created: boolean } {
  const config = loadConfig(opts.homeDir);
  let created = false;
  if (!config.server) {
    created = true;
    config.server = {
      host: opts.host ?? '127.0.0.1',
      port: opts.port ?? 43210,
      token: opts.token ?? generateToken('th'),
      readonlyToken: opts.readonlyToken,
      signingSecret: generateToken('ths'),
    };
  } else {
    if (opts.host) config.server.host = opts.host;
    if (opts.port !== undefined) config.server.port = opts.port;
    if (opts.token) config.server.token = opts.token;
    if (opts.readonlyToken !== undefined) config.server.readonlyToken = opts.readonlyToken;
    if (!config.server.signingSecret) {
      config.server.signingSecret = generateToken('ths');
    }
  }

  const localUrl = `http://${config.server.host === '0.0.0.0' ? '127.0.0.1' : config.server.host}:${config.server.port}`;
  if (!config.profiles.local) {
    config.profiles.local = {
      url: localUrl,
      token: config.server.token,
      readonlyToken: config.server.readonlyToken,
    };
    if (!config.defaultProfile) config.defaultProfile = 'local';
  } else if (created || opts.token || opts.port !== undefined) {
    config.profiles.local.url = localUrl;
    config.profiles.local.token = config.server.token;
    if (config.server.readonlyToken) {
      config.profiles.local.readonlyToken = config.server.readonlyToken;
    }
  }

  saveConfig(config, opts.homeDir);
  return { config, server: config.server, created };
}

export function resolveProfile(
  profileName?: string,
  homeDir?: string,
): { name: string; profile: HubProfile } {
  const envUrl = process.env.TEAMHUB_URL;
  const envToken = process.env.TEAMHUB_TOKEN;
  if (!profileName && envUrl && envToken) {
    return {
      name: process.env.TEAMHUB_PROFILE || 'env',
      profile: { url: envUrl.replace(/\/+$/, ''), token: envToken },
    };
  }
  const config = loadConfig(homeDir);
  const name = profileName || process.env.TEAMHUB_PROFILE || config.defaultProfile || 'local';
  const profile = config.profiles[name];
  if (!profile) {
    throw new Error(
      `Hub profile "${name}" not found in ${getConfigPath(homeDir)}. Run "teamhub profile add <name> <url> <token>" or start a local server with "teamhub server".`,
    );
  }
  return {
    name,
    profile: { ...profile, url: profile.url.replace(/\/+$/, '') },
  };
}

export function writeRuntimeInfo(info: RuntimeInfo, homeDir?: string): void {
  ensureDir(getServerDir(homeDir));
  fs.writeFileSync(getRuntimePath(homeDir), JSON.stringify(info, null, 2) + '\n', 'utf8');
}

export function readRuntimeInfo(homeDir?: string): RuntimeInfo | null {
  const p = getRuntimePath(homeDir);
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8')) as RuntimeInfo;
  } catch {
    return null;
  }
}

export function removeRuntimeInfo(homeDir?: string): void {
  const p = getRuntimePath(homeDir);
  if (fs.existsSync(p)) {
    fs.unlinkSync(p);
  }
}
