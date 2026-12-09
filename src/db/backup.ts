import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  ensureDir,
  getBlobsDir,
  getConfigPath,
  getDbPath,
  getServerDir,
} from '../config.js';
import { getActiveRuntime } from '../daemon.js';
import { CURRENT_SCHEMA_VERSION, openHubDatabase } from './schema.js';
import { nowIso } from '../types.js';

export interface BackupManifest {
  format: 't3-team-hub-backup';
  version: 1;
  schemaVersion: number;
  createdAt: string;
  dbSha256: string;
  dbBytes: number;
  blobCount: number;
  blobBytes: number;
  counts: {
    projects: number;
    teams: number;
    roles: number;
    bindings: number;
    docs: number;
    handoffs: number;
    boardItems: number;
    fileClaims: number;
    branchLeases: number;
    assets: number;
  };
  sourceNote?: string;
}

export interface ResolvedSourceBundle {
  label: string;
  dbPath: string;
  blobsDir: string | null;
  manifest: BackupManifest | null;
  cleanup?: () => void;
}

function sha256File(filePath: string): string {
  const hash = crypto.createHash('sha256');
  const buf = fs.readFileSync(filePath);
  hash.update(buf);
  return hash.digest('hex');
}

function copyBlobsRecursive(srcBlobsDir: string, dstBlobsDir: string): { blobCount: number; blobBytes: number } {
  let blobCount = 0;
  let blobBytes = 0;
  if (!fs.existsSync(srcBlobsDir)) return { blobCount, blobBytes };
  ensureDir(dstBlobsDir);

  const walk = (curSrc: string, curDst: string) => {
    for (const entry of fs.readdirSync(curSrc, { withFileTypes: true })) {
      const s = path.join(curSrc, entry.name);
      const d = path.join(curDst, entry.name);
      if (entry.isDirectory()) {
        ensureDir(d);
        walk(s, d);
      } else if (entry.isFile() && !entry.name.endsWith('.tmp')) {
        const stat = fs.statSync(s);
        if (!fs.existsSync(d)) {
          fs.copyFileSync(s, d);
        }
        blobCount++;
        blobBytes += stat.size;
      }
    }
  };
  walk(srcBlobsDir, dstBlobsDir);
  return { blobCount, blobBytes };
}

export function countDatabaseEntities(db: DatabaseSync): BackupManifest['counts'] {
  const countOf = (table: string): number => {
    try {
      const row = db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number } | undefined;
      return Number(row?.c ?? 0);
    } catch {
      return 0;
    }
  };
  return {
    projects: countOf('projects'),
    teams: countOf('teams'),
    roles: countOf('team_roles'),
    bindings: countOf('member_bindings'),
    docs: countOf('docs'),
    handoffs: countOf('handoffs'),
    boardItems: countOf('board_items'),
    fileClaims: countOf('file_claims'),
    branchLeases: countOf('branch_leases'),
    assets: countOf('assets'),
  };
}

export function verifySqliteIntegrity(dbPath: string): void {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const res = db.prepare('PRAGMA integrity_check').get() as { integrity_check?: string } | undefined;
    if (!res || res.integrity_check !== 'ok') {
      throw new Error(`SQLite integrity_check failed for ${dbPath}: ${JSON.stringify(res)}`);
    }
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>;
    const names = new Set(tables.map((t) => t.name));
    for (const req of ['projects', 'teams', 'docs', 'handoffs']) {
      if (!names.has(req)) {
        throw new Error(`Database ${dbPath} is missing required t3-team-hub table "${req}"`);
      }
    }
  } finally {
    db.close();
  }
}

export function writeManifest(dir: string, dbPath: string, blobsDir: string, sourceNote?: string): BackupManifest {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  let counts: BackupManifest['counts'];
  let schemaVersion = CURRENT_SCHEMA_VERSION;
  try {
    counts = countDatabaseEntities(db);
    const metaRow = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as
      | { value: string }
      | undefined;
    if (metaRow) schemaVersion = Number(metaRow.value) || CURRENT_SCHEMA_VERSION;
  } finally {
    db.close();
  }

  let blobCount = 0;
  let blobBytes = 0;
  if (fs.existsSync(blobsDir)) {
    const walk = (d: string) => {
      for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile() && !entry.name.endsWith('.tmp')) {
          blobCount++;
          blobBytes += fs.statSync(full).size;
        }
      }
    };
    walk(blobsDir);
  }

  const stat = fs.statSync(dbPath);
  const manifest: BackupManifest = {
    format: 't3-team-hub-backup',
    version: 1,
    schemaVersion,
    createdAt: nowIso(),
    dbSha256: sha256File(dbPath),
    dbBytes: stat.size,
    blobCount,
    blobBytes,
    counts,
    sourceNote,
  };
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  return manifest;
}

export function isTarArchivePath(p: string): boolean {
  const lower = p.toLowerCase();
  return lower.endsWith('.tar.gz') || lower.endsWith('.tgz');
}

export function resolveSourceBundle(inputPath: string, customLabel?: string): ResolvedSourceBundle {
  const abs = path.resolve(inputPath);
  if (!fs.existsSync(abs)) {
    throw new Error(`源路径不存在: ${abs}`);
  }

  const stat = fs.statSync(abs);

  // Case 1: .tar.gz / .tgz backup archive
  if (stat.isFile() && isTarArchivePath(abs)) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 't3-team-hub-unpack-'));
    try {
      execFileSync('tar', ['-xzf', abs, '-C', tmp], { stdio: 'pipe' });
    } catch (err) {
      fs.rmSync(tmp, { recursive: true, force: true });
      throw new Error(`解压备份包失败 (${abs}): ${err instanceof Error ? err.message : String(err)}`);
    }
    const inner = resolveSourceBundle(tmp, customLabel || path.basename(abs).replace(/\.(tar\.gz|tgz)$/i, ''));
    return {
      ...inner,
      cleanup: () => {
        inner.cleanup?.();
        fs.rmSync(tmp, { recursive: true, force: true });
      },
    };
  }

  // Case 2: direct .db file
  if (stat.isFile()) {
    const parent = path.dirname(abs);
    const siblingBlobs = path.join(parent, 'blobs');
    const siblingManifest = path.join(parent, 'manifest.json');
    return {
      label: customLabel || path.basename(parent) || path.basename(abs, '.db'),
      dbPath: abs,
      blobsDir: fs.existsSync(siblingBlobs) ? siblingBlobs : null,
      manifest: fs.existsSync(siblingManifest)
        ? (JSON.parse(fs.readFileSync(siblingManifest, 'utf8')) as BackupManifest)
        : null,
    };
  }

  // Case 3: directory (either backup/server dir containing teamhub.db, or home dir containing server/teamhub.db)
  const directDb = path.join(abs, 'teamhub.db');
  const nestedDb = path.join(abs, 'server', 'teamhub.db');
  const baseDir = fs.existsSync(directDb)
    ? abs
    : fs.existsSync(nestedDb)
      ? path.join(abs, 'server')
      : null;

  if (!baseDir) {
    throw new Error(`目录中未找到 teamhub.db: ${abs}`);
  }

  const dbPath = path.join(baseDir, 'teamhub.db');
  const blobsDir = path.join(baseDir, 'blobs');
  const manifestPath = path.join(baseDir, 'manifest.json');

  return {
    label: customLabel || path.basename(abs),
    dbPath,
    blobsDir: fs.existsSync(blobsDir) ? blobsDir : null,
    manifest: fs.existsSync(manifestPath)
      ? (JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as BackupManifest)
      : null,
  };
}

export function createBackup(opts: {
  homeDir?: string;
  outPath: string;
  includeConfig?: boolean;
}): { outPath: string; archive: boolean; manifest: BackupManifest } {
  const srcDbPath = getDbPath(opts.homeDir);
  if (!fs.existsSync(srcDbPath)) {
    throw new Error(`未找到源数据库: ${srcDbPath}（请确认已初始化过服务或传入正确的 --data 目录）`);
  }

  const absOut = path.resolve(opts.outPath);
  const archive = isTarArchivePath(absOut);
  const stageDir = archive
    ? fs.mkdtempSync(path.join(os.tmpdir(), 't3-team-hub-backup-stage-'))
    : absOut;

  try {
    ensureDir(stageDir);
    const dstDbPath = path.join(stageDir, 'teamhub.db');
    if (fs.existsSync(dstDbPath)) {
      fs.unlinkSync(dstDbPath);
    }

    // Online consistent hot snapshot via SQLite VACUUM INTO (safe while WAL server is running!)
    const db = new DatabaseSync(srcDbPath);
    try {
      db.exec('PRAGMA busy_timeout = 5000;');
      const escaped = dstDbPath.replace(/'/g, "''");
      db.exec(`VACUUM INTO '${escaped}'`);
    } finally {
      db.close();
    }

    verifySqliteIntegrity(dstDbPath);

    const dstBlobsDir = path.join(stageDir, 'blobs');
    copyBlobsRecursive(getBlobsDir(opts.homeDir), dstBlobsDir);

    if (opts.includeConfig) {
      const cfgPath = getConfigPath(opts.homeDir);
      if (fs.existsSync(cfgPath)) {
        fs.copyFileSync(cfgPath, path.join(stageDir, 'config.json'));
      }
    }

    const manifest = writeManifest(stageDir, dstDbPath, dstBlobsDir, `backup from ${getServerDir(opts.homeDir)}`);

    if (archive) {
      ensureDir(path.dirname(absOut));
      execFileSync('tar', ['-czf', absOut, '-C', stageDir, '.'], { stdio: 'pipe' });
    }

    return { outPath: absOut, archive, manifest };
  } finally {
    if (archive && fs.existsSync(stageDir)) {
      fs.rmSync(stageDir, { recursive: true, force: true });
    }
  }
}

export async function restoreBackup(opts: {
  sourcePath: string;
  homeDir?: string;
  force?: boolean;
  withConfig?: boolean;
}): Promise<{
  restoredTo: string;
  preRestoreBackup: string | null;
  manifest: BackupManifest;
}> {
  const active = await getActiveRuntime(opts.homeDir);
  if (active && !opts.force) {
    throw new Error(
      `检测到 t3-team-hub 服务正在运行 (PID ${active.pid}, ${active.url})。为防止覆盖损坏运行中数据库，请先执行 "teamhub stop"，再运行 restore。`,
    );
  }

  const bundle = resolveSourceBundle(opts.sourcePath);
  try {
    verifySqliteIntegrity(bundle.dbPath);
    if (bundle.manifest?.dbSha256) {
      const actualSha = sha256File(bundle.dbPath);
      if (actualSha !== bundle.manifest.dbSha256) {
        throw new Error(
          `备份校验失败：teamhub.db SHA-256 不匹配 (expected ${bundle.manifest.dbSha256}, got ${actualSha})`,
        );
      }
    }

    const serverDir = getServerDir(opts.homeDir);
    ensureDir(serverDir);
    const targetDb = getDbPath(opts.homeDir);
    let preRestoreBackup: string | null = null;

    if (fs.existsSync(targetDb)) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      preRestoreBackup = path.join(path.dirname(serverDir), `server.pre-restore-${stamp}`);
      ensureDir(preRestoreBackup);
      const snapDb = path.join(preRestoreBackup, 'teamhub.db');
      const existingDb = new DatabaseSync(targetDb);
      try {
        existingDb.exec(`VACUUM INTO '${snapDb.replace(/'/g, "''")}'`);
      } finally {
        existingDb.close();
      }
      copyBlobsRecursive(getBlobsDir(opts.homeDir), path.join(preRestoreBackup, 'blobs'));
      writeManifest(preRestoreBackup, snapDb, path.join(preRestoreBackup, 'blobs'), 'auto pre-restore safety snapshot');
    }

    // Remove stale WAL/SHM files before replacing target db
    for (const suffix of ['', '-wal', '-shm']) {
      const p = `${targetDb}${suffix}`;
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }

    fs.copyFileSync(bundle.dbPath, targetDb);
    // Ensure schema migrations / defaults are up to date on restored db
    const opened = openHubDatabase(targetDb);
    opened.close();

    const targetBlobs = getBlobsDir(opts.homeDir);
    if (bundle.blobsDir) {
      copyBlobsRecursive(bundle.blobsDir, targetBlobs);
    }

    if (opts.withConfig) {
      const srcCfg = path.join(path.dirname(bundle.dbPath), 'config.json');
      if (fs.existsSync(srcCfg)) {
        fs.copyFileSync(srcCfg, getConfigPath(opts.homeDir));
      }
    }

    const manifest = writeManifest(serverDir, targetDb, targetBlobs, `restored from ${opts.sourcePath}`);
    return { restoredTo: serverDir, preRestoreBackup, manifest };
  } finally {
    bundle.cleanup?.();
  }
}

export interface InspectReport {
  source: string;
  label: string;
  dbBytes: number;
  integrity: 'ok';
  manifest: BackupManifest | null;
  counts: BackupManifest['counts'];
  projects: Array<{ slug: string; name: string; defaultBranch: string; updatedAt: string }>;
  teams: Array<{
    slug: string;
    name: string;
    mode: string;
    projectSlugs: string[];
    defaultBranch: string;
    status: string;
    memberCount: number;
  }>;
  recentHandoffs: Array<{
    id: string;
    type: string;
    status: string;
    from: string;
    to: string;
    summary: string;
    createdAt: string;
  }>;
  docsSummary: Array<{
    uri: string;
    scope: string;
    title: string;
    version: number;
    updatedByRole: string;
    updatedAt: string;
  }>;
  branchLeases: Array<{
    projectSlug: string;
    branch: string;
    teamSlug: string;
    roleKey: string;
    deviceLabel: string;
    headCommit: string;
  }>;
  missingBlobs: string[];
}

export function inspectBundleOffline(sourcePath: string): InspectReport {
  const bundle = resolveSourceBundle(sourcePath);
  try {
    verifySqliteIntegrity(bundle.dbPath);
    const db = new DatabaseSync(bundle.dbPath, { readOnly: true });
    try {
      const counts = countDatabaseEntities(db);
      const projects = (
        db.prepare('SELECT slug, name, default_branch, updated_at FROM projects ORDER BY slug ASC').all() as Array<
          Record<string, string>
        >
      ).map((r) => ({
        slug: r.slug!,
        name: r.name!,
        defaultBranch: r.default_branch ?? 'main',
        updatedAt: r.updated_at!,
      }));

      const teams = (
        db
          .prepare(
            `SELECT t.slug, t.name, t.mode, t.project_slugs_json, t.default_branch, t.status,
                    (SELECT COUNT(*) FROM team_roles tr WHERE tr.team_slug = t.slug AND tr.status = 'active') AS member_count
             FROM teams t ORDER BY t.slug ASC`,
          )
          .all() as Array<Record<string, unknown>>
      ).map((r) => ({
        slug: String(r.slug),
        name: String(r.name),
        mode: String(r.mode),
        projectSlugs: JSON.parse(String(r.project_slugs_json || '[]')) as string[],
        defaultBranch: String(r.default_branch ?? ''),
        status: String(r.status),
        memberCount: Number(r.member_count ?? 0),
      }));

      const recentHandoffs = (
        db
          .prepare(
            `SELECT id, type, status, from_team_slug, from_role_key, to_team_slug, to_role_key, summary, created_at
             FROM handoffs ORDER BY created_at DESC LIMIT 20`,
          )
          .all() as Array<Record<string, unknown>>
      ).map((r) => ({
        id: String(r.id),
        type: String(r.type),
        status: String(r.status),
        from: `${r.from_team_slug || 'guest'}/${r.from_role_key}`,
        to: `${r.to_team_slug}/${r.to_role_key}`,
        summary: String(r.summary),
        createdAt: String(r.created_at),
      }));

      const docsSummary = (
        db
          .prepare(
            `SELECT uri, scope, title, version, updated_by_role, updated_at
             FROM docs ORDER BY scope ASC, uri ASC LIMIT 60`,
          )
          .all() as Array<Record<string, unknown>>
      ).map((r) => ({
        uri: String(r.uri),
        scope: String(r.scope),
        title: String(r.title),
        version: Number(r.version),
        updatedByRole: String(r.updated_by_role ?? ''),
        updatedAt: String(r.updated_at),
      }));

      const branchLeases = (
        db
          .prepare('SELECT project_slug, branch, team_slug, role_key, device_label, head_commit FROM branch_leases')
          .all() as Array<Record<string, unknown>>
      ).map((r) => ({
        projectSlug: String(r.project_slug),
        branch: String(r.branch),
        teamSlug: String(r.team_slug),
        roleKey: String(r.role_key),
        deviceLabel: String(r.device_label ?? ''),
        headCommit: String(r.head_commit ?? ''),
      }));

      const missingBlobs: string[] = [];
      const assets = db.prepare('SELECT id, sha256 FROM assets').all() as Array<{ id: string; sha256: string }>;
      for (const a of assets) {
        if (!bundle.blobsDir) {
          missingBlobs.push(`${a.id} (${a.sha256.slice(0, 12)})`);
        } else {
          const p = path.join(bundle.blobsDir, a.sha256.slice(0, 2), a.sha256);
          if (!fs.existsSync(p)) {
            missingBlobs.push(`${a.id} (${a.sha256.slice(0, 12)})`);
          }
        }
      }

      return {
        source: path.resolve(sourcePath),
        label: bundle.label,
        dbBytes: fs.statSync(bundle.dbPath).size,
        integrity: 'ok',
        manifest: bundle.manifest,
        counts,
        projects,
        teams,
        recentHandoffs,
        docsSummary,
        branchLeases,
        missingBlobs,
      };
    } finally {
      db.close();
    }
  } finally {
    bundle.cleanup?.();
  }
}
