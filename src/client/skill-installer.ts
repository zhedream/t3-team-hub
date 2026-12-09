import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureDir } from '../config.js';

export type SkillTargetAgent = 'agents' | 'codex' | 'claude' | 'cc-switch' | 'all';

const PACKAGE_SKILL_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../skill/t3-team-hub',
);

export function resolveSkillTargetDirs(agent: SkillTargetAgent, homeOverride?: string): string[] {
  const home = homeOverride || os.homedir();
  const map: Record<Exclude<SkillTargetAgent, 'all'>, string> = {
    agents: path.join(home, '.agents', 'skills', 't3-team-hub'),
    codex: path.join(home, '.codex', 'skills', 't3-team-hub'),
    claude: path.join(home, '.claude', 'skills', 't3-team-hub'),
    'cc-switch': path.join(home, '.cc-switch', 'skills', 't3-team-hub'),
  };
  if (agent === 'all') {
    const dirs: string[] = [map.agents];
    for (const key of ['codex', 'claude', 'cc-switch'] as const) {
      const parentRoot = path.dirname(path.dirname(map[key]));
      if (fs.existsSync(parentRoot)) {
        dirs.push(map[key]);
      }
    }
    return dirs;
  }
  return [map[agent]];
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

export function installSkill(
  agent: SkillTargetAgent = 'all',
  opts: { homeDir?: string; sourceDir?: string } = {},
): { installedTo: string[] } {
  const src = opts.sourceDir || PACKAGE_SKILL_DIR;
  if (!fs.existsSync(src)) {
    throw new Error(`Skill source directory not found: ${src}`);
  }
  const targets = resolveSkillTargetDirs(agent, opts.homeDir);
  for (const dst of targets) {
    copyDirRecursive(src, dst);
  }
  return { installedTo: targets };
}

export function uninstallSkill(
  agent: SkillTargetAgent = 'all',
  opts: { homeDir?: string } = {},
): { removedFrom: string[] } {
  const targets = resolveSkillTargetDirs(agent, opts.homeDir);
  const removedFrom: string[] = [];
  for (const dst of targets) {
    if (fs.existsSync(dst)) {
      fs.rmSync(dst, { recursive: true, force: true });
      removedFrom.push(dst);
    }
  }
  return { removedFrom };
}
