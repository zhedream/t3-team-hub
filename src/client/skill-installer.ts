import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureDir, getHomeDir } from '../config.js';

export type KnownSkillAgent = 'agents' | 'codex' | 'claude' | 'cursor' | 'gemini' | 'cc-switch';
export type SkillTargetAgent = KnownSkillAgent | 'all';
export type SkillInstallMode = 'link' | 'copy';
export type SkillLinkKind = 'symlink' | 'junction';

export interface SkillRegistryEntry {
  path: string;
  agent: string;
  mode: SkillInstallMode;
  linkKind?: SkillLinkKind;
  source: string;
  installedAt: string;
}

export interface SkillInstallStatusItem {
  path: string;
  agent: string;
  registered: boolean;
  state: 'linked' | 'linked_other' | 'broken_link' | 'copied' | 'missing';
  linkKind: SkillLinkKind | null;
  linkTarget: string | null;
  pointsToCurrentSource: boolean;
  installedAt: string | null;
}

const PACKAGE_SKILL_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../skill/t3-team-hub',
);

const ALL_KNOWN_AGENTS: KnownSkillAgent[] = [
  'agents',
  'codex',
  'claude',
  'cursor',
  'gemini',
  'cc-switch',
];

function getRegistryPath(hubHomeDir?: string): string {
  return path.join(getHomeDir(hubHomeDir), 'skill-installs.json');
}

function loadRegistry(hubHomeDir?: string): SkillRegistryEntry[] {
  const p = getRegistryPath(hubHomeDir);
  if (!fs.existsSync(p)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8')) as { installs?: SkillRegistryEntry[] };
    return Array.isArray(parsed.installs) ? parsed.installs : [];
  } catch {
    return [];
  }
}

function saveRegistry(entries: SkillRegistryEntry[], hubHomeDir?: string): void {
  const p = getRegistryPath(hubHomeDir);
  ensureDir(path.dirname(p));
  fs.writeFileSync(p, JSON.stringify({ installs: entries }, null, 2) + '\n', 'utf8');
}

function normPathKey(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function resolveDeepestExistingRealpath(p: string): string {
  const abs = path.resolve(p);
  const missingTail: string[] = [];
  let cursor = abs;
  while (true) {
    try {
      const real = fs.realpathSync(cursor);
      return missingTail.length > 0 ? path.join(real, ...missingTail.reverse()) : real;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return abs;
      }
      missingTail.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

function resolveCanonicalEntryPath(targetPath: string): string {
  const abs = path.resolve(targetPath);
  const parent = path.dirname(abs);
  if (parent === abs) {
    return resolveDeepestExistingRealpath(abs);
  }
  return path.join(resolveDeepestExistingRealpath(parent), path.basename(abs));
}

function isSameOrNestedPath(parentPath: string, childPath: string): boolean {
  const a = normPathKey(parentPath);
  const b = normPathKey(childPath);
  const rel = path.relative(a, b);
  const isParentTraversal = rel === '..' || rel.startsWith(`..${path.sep}`);
  return rel === '' || (!isParentTraversal && !path.isAbsolute(rel));
}

export function assertTargetDoesNotOverlapSource(targetPath: string, sourceDir: string): void {
  const canonicalSource = resolveDeepestExistingRealpath(sourceDir);
  const canonicalTarget = resolveCanonicalEntryPath(targetPath);
  if (
    isSameOrNestedPath(canonicalSource, canonicalTarget) ||
    isSameOrNestedPath(canonicalTarget, canonicalSource)
  ) {
    throw new Error(
      `Refusing to modify skill target "${targetPath}" because it overlaps with source directory "${canonicalSource}".`,
    );
  }
}

export function getKnownAgentSkillDir(agent: KnownSkillAgent, userHome?: string): string {
  const home = userHome || os.homedir();
  switch (agent) {
    case 'agents':
      return path.join(home, '.agents', 'skills', 't3-team-hub');
    case 'codex':
      return path.join(home, '.codex', 'skills', 't3-team-hub');
    case 'claude':
      return path.join(home, '.claude', 'skills', 't3-team-hub');
    case 'cursor':
      return path.join(home, '.cursor', 'skills', 't3-team-hub');
    case 'gemini':
      return path.join(home, '.gemini', 'config', 'skills', 't3-team-hub');
    case 'cc-switch':
      return path.join(home, '.cc-switch', 'skills', 't3-team-hub');
  }
}

export function resolveSkillTargets(
  agent: SkillTargetAgent = 'agents',
  opts: { userHome?: string; customDir?: string } = {},
): Array<{ agent: string; targetPath: string }> {
  if (opts.customDir) {
    const abs = path.resolve(opts.customDir);
    const targetPath = path.basename(abs).toLowerCase() === 't3-team-hub' ? abs : path.join(abs, 't3-team-hub');
    return [{ agent: 'custom', targetPath }];
  }

  if (agent === 'all') {
    const out: Array<{ agent: string; targetPath: string }> = [
      { agent: 'agents', targetPath: getKnownAgentSkillDir('agents', opts.userHome) },
    ];
    for (const key of ALL_KNOWN_AGENTS) {
      if (key === 'agents') continue;
      const targetPath = getKnownAgentSkillDir(key, opts.userHome);
      // Detect if the agent's root config dir exists (e.g. ~/.codex, ~/.claude, ~/.cursor, ~/.gemini, ~/.cc-switch)
      const rootDir = key === 'gemini' ? path.dirname(path.dirname(path.dirname(targetPath))) : path.dirname(path.dirname(targetPath));
      if (fs.existsSync(rootDir)) {
        out.push({ agent: key, targetPath });
      }
    }
    return out;
  }

  return [{ agent, targetPath: getKnownAgentSkillDir(agent, opts.userHome) }];
}

function copyDirRecursive(src: string, dst: string): void {
  ensureDir(dst);
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(s, d);
    } else {
      fs.copyFileSync(s, d);
    }
  }
}

function safeRemovePathOrLink(targetPath: string): boolean {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(targetPath);
  } catch {
    return false;
  }
  if (stat.isSymbolicLink()) {
    // Unlink ONLY the symlink/junction itself — NEVER touch source files!
    try {
      fs.unlinkSync(targetPath);
    } catch {
      fs.rmdirSync(targetPath);
    }
    return true;
  }
  fs.rmSync(targetPath, { recursive: true, force: true });
  return true;
}

export function createDirectoryLink(
  src: string,
  targetPath: string,
  opts: {
    platform?: NodeJS.Platform;
    symlinkFn?: (target: fs.PathLike, path: fs.PathLike, type?: fs.symlink.Type | null) => void;
  } = {},
): { linkKind: SkillLinkKind; warning?: string } {
  const platform = opts.platform ?? process.platform;
  const symlinkFn = opts.symlinkFn ?? fs.symlinkSync;

  if (platform !== 'win32') {
    symlinkFn(src, targetPath, 'dir');
    return { linkKind: 'symlink' };
  }

  // On Windows, prefer standard directory SymbolicLink ('dir') so cross-platform
  // scanners (e.g., Antigravity) that only check is_dir() || is_symlink() don't
  // silently skip NTFS mount-point Junctions. Automatically fall back to 'junction'
  // when Developer Mode is disabled and no Admin privileges are available.
  try {
    symlinkFn(src, targetPath, 'dir');
    return { linkKind: 'symlink' };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'EPERM' && code !== 'EACCES') {
      throw err;
    }
    symlinkFn(src, targetPath, 'junction');
    return {
      linkKind: 'junction',
      warning:
        'Windows 未开启开发者模式且无管理员权限，已自动回退为目录联接（Junction）。部分客户端（如 Antigravity）在自动发现 Skill 时可能忽略 Junction；建议开启「Windows 设置 → 系统 → 开发者选项 → 开发者模式」后重新运行 teamhub install-skill。',
    };
  }
}

export function installSkill(
  agent: SkillTargetAgent = 'agents',
  opts: {
    userHome?: string;
    hubHomeDir?: string;
    sourceDir?: string;
    customDir?: string;
    mode?: SkillInstallMode;
  } = {},
): {
  mode: SkillInstallMode;
  source: string;
  installed: Array<{
    agent: string;
    path: string;
    mode: SkillInstallMode;
    linkKind?: SkillLinkKind;
    warning?: string;
  }>;
} {
  const src = path.resolve(opts.sourceDir || PACKAGE_SKILL_DIR);
  if (!fs.existsSync(src)) {
    throw new Error(`Skill source directory not found: ${src}`);
  }
  const mode: SkillInstallMode = opts.mode || 'link';
  const targets = resolveSkillTargets(agent, { userHome: opts.userHome, customDir: opts.customDir });
  for (const t of targets) {
    assertTargetDoesNotOverlapSource(t.targetPath, src);
  }
  const registry = loadRegistry(opts.hubHomeDir);
  const byKey = new Map(registry.map((e) => [normPathKey(e.path), e]));
  const ts = new Date().toISOString();
  const installed: Array<{
    agent: string;
    path: string;
    mode: SkillInstallMode;
    linkKind?: SkillLinkKind;
    warning?: string;
  }> = [];

  for (const t of targets) {
    ensureDir(path.dirname(t.targetPath));
    safeRemovePathOrLink(t.targetPath);

    let linkKind: SkillLinkKind | undefined;
    let warning: string | undefined;
    if (mode === 'link') {
      const linkRes = createDirectoryLink(src, t.targetPath);
      linkKind = linkRes.linkKind;
      warning = linkRes.warning;
    } else {
      copyDirRecursive(src, t.targetPath);
    }

    byKey.set(normPathKey(t.targetPath), {
      path: t.targetPath,
      agent: t.agent,
      mode,
      ...(linkKind ? { linkKind } : {}),
      source: src,
      installedAt: ts,
    });
    installed.push({
      agent: t.agent,
      path: t.targetPath,
      mode,
      ...(linkKind ? { linkKind } : {}),
      ...(warning ? { warning } : {}),
    });
  }

  saveRegistry(Array.from(byKey.values()), opts.hubHomeDir);
  return { mode, source: src, installed };
}

export function getSkillInstallStatus(
  opts: { userHome?: string; hubHomeDir?: string; sourceDir?: string } = {},
): {
  currentSource: string;
  registryPath: string;
  installs: SkillInstallStatusItem[];
} {
  const currentSource = path.resolve(opts.sourceDir || PACKAGE_SKILL_DIR);
  const normSource = normPathKey(currentSource);
  const registry = loadRegistry(opts.hubHomeDir);

  const candidates = new Map<string, { path: string; agent: string; reg?: SkillRegistryEntry }>();
  for (const key of ALL_KNOWN_AGENTS) {
    const p = getKnownAgentSkillDir(key, opts.userHome);
    candidates.set(normPathKey(p), { path: p, agent: key });
  }
  for (const reg of registry) {
    const k = normPathKey(reg.path);
    const existing = candidates.get(k);
    candidates.set(k, { path: reg.path, agent: existing?.agent || reg.agent, reg });
  }

  const installs: SkillInstallStatusItem[] = [];
  for (const item of candidates.values()) {
    let lstat: fs.Stats | null = null;
    try {
      lstat = fs.lstatSync(item.path);
    } catch {
      lstat = null;
    }

    if (!lstat) {
      if (item.reg) {
        installs.push({
          path: item.path,
          agent: item.agent,
          registered: true,
          state: 'missing',
          linkKind: null,
          linkTarget: null,
          pointsToCurrentSource: false,
          installedAt: item.reg.installedAt,
        });
      }
      continue;
    }

    if (lstat.isSymbolicLink()) {
      let rawTarget: string | null = null;
      let resolvedTarget: string | null = null;
      try {
        rawTarget = fs.readlinkSync(item.path);
        resolvedTarget = fs.realpathSync(item.path);
      } catch {
        resolvedTarget = null;
      }

      if (!resolvedTarget) {
        installs.push({
          path: item.path,
          agent: item.agent,
          registered: Boolean(item.reg),
          state: 'broken_link',
          linkKind: item.reg?.linkKind ?? null,
          linkTarget: rawTarget,
          pointsToCurrentSource: false,
          installedAt: item.reg?.installedAt ?? null,
        });
      } else {
        const matches = normPathKey(resolvedTarget) === normSource;
        installs.push({
          path: item.path,
          agent: item.agent,
          registered: Boolean(item.reg),
          state: matches ? 'linked' : 'linked_other',
          linkKind: item.reg?.linkKind ?? null,
          linkTarget: resolvedTarget,
          pointsToCurrentSource: matches,
          installedAt: item.reg?.installedAt ?? null,
        });
      }
      continue;
    }

    // Physical directory copy
    installs.push({
      path: item.path,
      agent: item.agent,
      registered: Boolean(item.reg),
      state: 'copied',
      linkKind: null,
      linkTarget: null,
      pointsToCurrentSource: false,
      installedAt: item.reg?.installedAt ?? null,
    });
  }

  return {
    currentSource,
    registryPath: getRegistryPath(opts.hubHomeDir),
    installs,
  };
}

export function uninstallSkill(
  agent: SkillTargetAgent = 'agents',
  opts: {
    userHome?: string;
    hubHomeDir?: string;
    sourceDir?: string;
    customDir?: string;
    allInstalled?: boolean;
  } = {},
): { removed: string[] } {
  const src = path.resolve(opts.sourceDir || PACKAGE_SKILL_DIR);
  const registry = loadRegistry(opts.hubHomeDir);
  const targetsToRemove = new Map<string, string>();

  if (opts.allInstalled) {
    const status = getSkillInstallStatus({
      userHome: opts.userHome,
      hubHomeDir: opts.hubHomeDir,
      sourceDir: src,
    });
    for (const s of status.installs) {
      targetsToRemove.set(normPathKey(s.path), s.path);
    }
  } else {
    for (const t of resolveSkillTargets(agent, { userHome: opts.userHome, customDir: opts.customDir })) {
      targetsToRemove.set(normPathKey(t.targetPath), t.targetPath);
    }
  }

  for (const targetPath of targetsToRemove.values()) {
    assertTargetDoesNotOverlapSource(targetPath, src);
  }

  const removed: string[] = [];
  for (const targetPath of targetsToRemove.values()) {
    if (safeRemovePathOrLink(targetPath)) {
      removed.push(targetPath);
    }
  }

  const remaining = registry.filter((e) => !targetsToRemove.has(normPathKey(e.path)));
  saveRegistry(remaining, opts.hubHomeDir);
  return { removed };
}
