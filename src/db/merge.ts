import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureDir, getServerDir } from '../config.js';
import { buildAssetUri, buildDocUri, buildHandoffUri, nowIso } from '../types.js';
import {
  countDatabaseEntities,
  resolveSourceBundle,
  verifySqliteIntegrity,
  writeManifest,
  type BackupManifest,
  type ResolvedSourceBundle,
} from './backup.js';
import { formatShortId, nextSequence, openHubDatabase } from './schema.js';

export type DocMergeStrategy = 'latest' | 'keep-first' | 'side-by-side';

export interface MergeSourceSummary {
  index: number;
  label: string;
  path: string;
  role: 'base' | 'incoming';
  counts: BackupManifest['counts'];
}

export interface DocConflictEntry {
  uri: string;
  scope: string;
  scopeKey: string;
  docKey: string;
  baseUpdatedAt: string;
  incomingSource: string;
  incomingUpdatedAt: string;
  strategyApplied: DocMergeStrategy;
  resolution: string;
  diffPreview: string[];
}

export interface RoleConflictEntry {
  teamSlug: string;
  roleKey: string;
  incomingSource: string;
  baseThreadId: string;
  incomingThreadId: string;
  winner: 'base' | 'incoming';
}

export interface LeaseConflictEntry {
  projectSlug: string;
  branch: string;
  incomingSource: string;
  baseHolder: string;
  incomingHolder: string;
  winner: 'base' | 'incoming';
}

export interface FileClaimConflictEntry {
  projectSlug: string;
  filePath: string;
  incomingSource: string;
  baseOwner: string;
  incomingOwner: string;
  winner: 'base' | 'incoming';
}

export interface SourceRemapTable {
  sourceLabel: string;
  handoffs: Record<string, string>;
  assets: Record<string, string>;
  boardItems: Record<string, string>;
  fileClaims: Record<string, string>;
}

export interface MergeReport {
  createdAt: string;
  dryRun: boolean;
  docStrategy: DocMergeStrategy;
  outDir: string | null;
  sources: MergeSourceSummary[];
  resultCounts: BackupManifest['counts'];
  remaps: SourceRemapTable[];
  conflicts: {
    docs: DocConflictEntry[];
    roles: RoleConflictEntry[];
    branchLeases: LeaseConflictEntry[];
    fileClaims: FileClaimConflictEntry[];
  };
  notes: string[];
  artifacts: {
    dbPath?: string;
    manifestPath?: string;
    reportJsonPath?: string;
    reportMdPath?: string;
    previewHtmlPath?: string;
  };
}

export interface MergeDatabasesOptions {
  sources: string[];
  outDir?: string;
  docStrategy?: DocMergeStrategy;
  dryRun?: boolean;
  homeDir?: string;
}

function rewriteHubUris(
  text: string,
  handoffMap: Record<string, string>,
  assetMap: Record<string, string>,
): string {
  if (!text) return text;
  let out = text;
  if (Object.keys(handoffMap).length > 0) {
    out = out.replace(/hub:\/\/handoff\/(H-\d+)/gi, (full, rawId: string) => {
      const mapped = handoffMap[rawId.toUpperCase()];
      return mapped ? buildHandoffUri(mapped) : full;
    });
  }
  if (Object.keys(assetMap).length > 0) {
    out = out.replace(/hub:\/\/asset\/(A-\d+)/gi, (full, rawId: string) => {
      const mapped = assetMap[rawId.toUpperCase()];
      return mapped ? buildAssetUri(mapped) : full;
    });
  }
  return out;
}

function buildLineDiffPreview(baseText: string, incomingText: string, maxLines = 30): string[] {
  const baseLines = baseText.split(/\r?\n/);
  const incLines = incomingText.split(/\r?\n/);
  const baseSet = new Set(baseLines);
  const incSet = new Set(incLines);
  const diff: string[] = [];

  for (const line of baseLines) {
    if (!incSet.has(line) && line.trim() !== '') {
      diff.push(`- [base] ${line.slice(0, 180)}`);
      if (diff.length >= maxLines / 2) break;
    }
  }
  for (const line of incLines) {
    if (!baseSet.has(line) && line.trim() !== '') {
      diff.push(`+ [incoming] ${line.slice(0, 180)}`);
      if (diff.length >= maxLines) break;
    }
  }
  if (diff.length === 0) {
    diff.push('(仅空白行或顺序存在细微差异)');
  }
  return diff;
}

function copyBlobsInto(srcBlobsDir: string | null, dstBlobsDir: string): void {
  if (!srcBlobsDir || !fs.existsSync(srcBlobsDir)) return;
  ensureDir(dstBlobsDir);
  const walk = (sDir: string, dDir: string) => {
    for (const entry of fs.readdirSync(sDir, { withFileTypes: true })) {
      const s = path.join(sDir, entry.name);
      const d = path.join(dDir, entry.name);
      if (entry.isDirectory()) {
        ensureDir(d);
        walk(s, d);
      } else if (entry.isFile() && !entry.name.endsWith('.tmp') && !fs.existsSync(d)) {
        fs.copyFileSync(s, d);
      }
    }
  };
  walk(srcBlobsDir, dstBlobsDir);
}

function rebuildSearchFts(db: DatabaseSync): void {
  db.exec('DELETE FROM search_fts;');
  const docs = db.prepare('SELECT id, uri, scope, scope_key, title, summary, content FROM docs').all() as Array<
    Record<string, unknown>
  >;
  const teamProjects = new Map<string, string>();
  for (const t of db.prepare('SELECT slug, project_slugs_json FROM teams').all() as Array<{
    slug: string;
    project_slugs_json: string;
  }>) {
    teamProjects.set(t.slug, t.project_slugs_json || '[]');
  }

  const ins = db.prepare(
    `INSERT INTO search_fts (entity_type, entity_id, uri, project_slugs, team_slug, title, summary, body)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  for (const d of docs) {
    const scope = String(d.scope);
    const scopeKey = String(d.scope_key);
    const pJson =
      scope === 'project'
        ? JSON.stringify([scopeKey])
        : scope === 'team'
          ? (teamProjects.get(scopeKey) ?? '[]')
          : '[]';
    ins.run(
      'doc',
      String(d.id),
      String(d.uri),
      pJson,
      scope === 'team' ? scopeKey : scope,
      String(d.title ?? ''),
      String(d.summary ?? ''),
      String(d.content ?? ''),
    );
  }

  const handoffs = db
    .prepare('SELECT id, uri, to_team_slug, project_slugs_json, title, summary, body FROM handoffs')
    .all() as Array<Record<string, unknown>>;
  for (const h of handoffs) {
    ins.run(
      'handoff',
      String(h.id),
      String(h.uri),
      String(h.project_slugs_json || '[]'),
      String(h.to_team_slug ?? ''),
      String(h.title ?? ''),
      String(h.summary ?? ''),
      String(h.body ?? ''),
    );
  }
}

export function mergeDatabases(opts: MergeDatabasesOptions): MergeReport {
  if (!opts.sources || opts.sources.length < 2) {
    throw new Error('merge-db 至少需要 2 个源数据库/备份目录（用法: teamhub merge-db <src1> <src2> [src3...] --out <dir>）');
  }
  const dryRun = Boolean(opts.dryRun);
  const docStrategy: DocMergeStrategy = opts.docStrategy ?? 'latest';

  if (!dryRun && !opts.outDir) {
    throw new Error('非 --dry-run 模式必须指定独立的输出目录 --out <dir>（绝不自动覆盖线上库）');
  }

  const liveServerDir = path.resolve(getServerDir(opts.homeDir));
  const targetOutDir = opts.outDir ? path.resolve(opts.outDir) : null;
  if (targetOutDir) {
    const normLive = process.platform === 'win32' ? liveServerDir.toLowerCase() : liveServerDir;
    const normOut = process.platform === 'win32' ? targetOutDir.toLowerCase() : targetOutDir;
    if (normOut === normLive || normOut.startsWith(normLive + path.sep)) {
      throw new Error(
        `安全拦截：禁止将 merge-db 输出目录指向正在使用的服务目录 (${liveServerDir})。请输出到独立新目录，确认预览无误后再手动执行 teamhub restore。`,
      );
    }
  }

  const bundles: ResolvedSourceBundle[] = [];
  const tempWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), 't3-team-hub-merge-work-'));

  try {
    // 1. Resolve and integrity-check every source
    const usedLabels = new Set<string>();
    for (let i = 0; i < opts.sources.length; i++) {
      const rawSrc = opts.sources[i]!;
      const b = resolveSourceBundle(rawSrc);
      verifySqliteIntegrity(b.dbPath);
      let label = b.label || `src-${i + 1}`;
      if (usedLabels.has(label)) label = `${label}-${i + 1}`;
      usedLabels.add(label);
      b.label = label;
      bundles.push(b);
    }

    const workDir = dryRun ? tempWorkDir : targetOutDir!;
    ensureDir(workDir);
    const outDbPath = path.join(workDir, 'teamhub.db');
    const outBlobsDir = path.join(workDir, 'blobs');
    if (fs.existsSync(outDbPath)) {
      throw new Error(`输出目录中已存在 teamhub.db (${outDbPath})，请指定一个全新的空目录以免误覆盖。`);
    }

    const report: MergeReport = {
      createdAt: nowIso(),
      dryRun,
      docStrategy,
      outDir: dryRun ? null : workDir,
      sources: [],
      resultCounts: {
        projects: 0,
        teams: 0,
        roles: 0,
        bindings: 0,
        docs: 0,
        handoffs: 0,
        boardItems: 0,
        fileClaims: 0,
        branchLeases: 0,
        assets: 0,
      },
      remaps: [],
      conflicts: {
        docs: [],
        roles: [],
        branchLeases: [],
        fileClaims: [],
      },
      notes: [
        '合并不会自动恢复到线上服务目录；请核对 merge-report.md 与 preview.html 后再手动执行 teamhub restore。',
        'OAuth 客户端与会话票据（oauth_clients / oauth_tokens）默认不跨库合并，请在新中心服务启动后重新授权。',
      ],
      artifacts: {},
    };

    // 2. Seed target DB cleanly from Source #1 via VACUUM INTO
    const baseBundle = bundles[0]!;
    const baseRead = new DatabaseSync(baseBundle.dbPath);
    try {
      report.sources.push({
        index: 1,
        label: baseBundle.label,
        path: path.resolve(opts.sources[0]!),
        role: 'base',
        counts: countDatabaseEntities(baseRead),
      });
      baseRead.exec(`VACUUM INTO '${outDbPath.replace(/'/g, "''")}'`);
    } finally {
      baseRead.close();
    }

    if (!dryRun) {
      copyBlobsInto(baseBundle.blobsDir, outBlobsDir);
    }

    // Ensure all latest schema tables exist and clear OAuth tables in merged artifact
    const targetDb = openHubDatabase(outDbPath);
    try {
      targetDb.exec('DELETE FROM oauth_tokens; DELETE FROM oauth_codes; DELETE FROM oauth_clients;');

      // 3. Merge Source #2..N sequentially
      for (let i = 1; i < bundles.length; i++) {
        const inc = bundles[i]!;
        const incDb = new DatabaseSync(inc.dbPath, { readOnly: true });
        try {
          report.sources.push({
            index: i + 1,
            label: inc.label,
            path: path.resolve(opts.sources[i]!),
            role: 'incoming',
            counts: countDatabaseEntities(incDb),
          });

          if (!dryRun) {
            copyBlobsInto(inc.blobsDir, outBlobsDir);
          }

          const remap: SourceRemapTable = {
            sourceLabel: inc.label,
            handoffs: {},
            assets: {},
            boardItems: {},
            fileClaims: {},
          };

          mergeSingleSource({
            targetDb,
            incDb,
            incLabel: inc.label,
            docStrategy,
            remap,
            report,
          });
          report.remaps.push(remap);
        } finally {
          incDb.close();
        }
      }

      rebuildSearchFts(targetDb);
      report.resultCounts = countDatabaseEntities(targetDb);

      const previewSnapshot = dryRun ? null : collectPreviewSnapshot(targetDb);
      targetDb.close();

      verifySqliteIntegrity(outDbPath);

      if (!dryRun) {
        const manifest = writeManifest(
          workDir,
          outDbPath,
          outBlobsDir,
          `merged from: ${bundles.map((b) => b.label).join(' + ')}`,
        );
        report.resultCounts = manifest.counts;

        const reportJsonPath = path.join(workDir, 'merge-report.json');
        const reportMdPath = path.join(workDir, 'merge-report.md');
        const previewHtmlPath = path.join(workDir, 'preview.html');

        report.artifacts = {
          dbPath: outDbPath,
          manifestPath: path.join(workDir, 'manifest.json'),
          reportJsonPath,
          reportMdPath,
          previewHtmlPath,
        };

        fs.writeFileSync(reportJsonPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
        fs.writeFileSync(reportMdPath, renderMergeReportMarkdown(report), 'utf8');
        fs.writeFileSync(
          previewHtmlPath,
          renderOfflinePreviewHtml(report, previewSnapshot!),
          'utf8',
        );
      } else if (targetOutDir) {
        // Dry-run with optional --out: save ONLY reports (no db) for offline diff review
        ensureDir(targetOutDir);
        const reportJsonPath = path.join(targetOutDir, 'merge-diff.json');
        const reportMdPath = path.join(targetOutDir, 'merge-diff.md');
        report.artifacts = { reportJsonPath, reportMdPath };
        fs.writeFileSync(reportJsonPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
        fs.writeFileSync(reportMdPath, renderMergeReportMarkdown(report), 'utf8');
      }

      return report;
    } catch (err) {
      try {
        targetDb.close();
      } catch {
        // ignore
      }
      throw err;
    }
  } finally {
    for (const b of bundles) b.cleanup?.();
    if (fs.existsSync(tempWorkDir)) {
      fs.rmSync(tempWorkDir, { recursive: true, force: true });
    }
  }
}

function mergeSingleSource(ctx: {
  targetDb: DatabaseSync;
  incDb: DatabaseSync;
  incLabel: string;
  docStrategy: DocMergeStrategy;
  remap: SourceRemapTable;
  report: MergeReport;
}): void {
  const { targetDb, incDb, incLabel, docStrategy, remap, report } = ctx;

  targetDb.exec('BEGIN IMMEDIATE');
  try {
    // 1. Projects
    const incProjects = incDb.prepare('SELECT * FROM projects').all() as Array<Record<string, string>>;
    for (const p of incProjects) {
      const existing = targetDb.prepare('SELECT * FROM projects WHERE slug = ?').get(p.slug!) as
        | Record<string, string>
        | undefined;
      if (!existing) {
        targetDb
          .prepare(
            `INSERT INTO projects (slug, name, description, repo_hint, default_branch, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(p.slug!, p.name!, p.description ?? '', p.repo_hint ?? '', p.default_branch ?? 'main', p.created_at!, p.updated_at!);
      } else if ((p.updated_at || '') > (existing.updated_at || '')) {
        targetDb
          .prepare(
            `UPDATE projects SET name = ?, description = ?, repo_hint = ?, default_branch = ?, updated_at = ? WHERE slug = ?`,
          )
          .run(
            p.name || existing.name!,
            p.description || existing.description || '',
            p.repo_hint || existing.repo_hint || '',
            p.default_branch || existing.default_branch || 'main',
            p.updated_at!,
            p.slug!,
          );
      }
    }

    // 2. Teams
    const incTeams = incDb.prepare('SELECT * FROM teams').all() as Array<Record<string, string>>;
    for (const t of incTeams) {
      const existing = targetDb.prepare('SELECT * FROM teams WHERE slug = ?').get(t.slug!) as
        | Record<string, string>
        | undefined;
      if (!existing) {
        targetDb
          .prepare(
            `INSERT INTO teams (slug, name, mode, project_slugs_json, default_branch, description, status, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            t.slug!,
            t.name!,
            t.mode || 'pair',
            t.project_slugs_json || '[]',
            t.default_branch ?? '',
            t.description ?? '',
            t.status || 'active',
            t.created_at!,
            t.updated_at!,
          );
      } else {
        const mergedProjects = Array.from(
          new Set([
            ...(JSON.parse(existing.project_slugs_json || '[]') as string[]),
            ...(JSON.parse(t.project_slugs_json || '[]') as string[]),
          ]),
        );
        const newerUpdated = (t.updated_at || '') > (existing.updated_at || '') ? t.updated_at! : existing.updated_at!;
        targetDb
          .prepare('UPDATE teams SET project_slugs_json = ?, updated_at = ? WHERE slug = ?')
          .run(JSON.stringify(mergedProjects), newerUpdated, t.slug!);
      }
    }

    // 3. Allocate Short-ID Remap Tables up-front so all cross-references stay consistent
    const incAssets = incDb.prepare('SELECT * FROM assets ORDER BY created_at ASC, id ASC').all() as Array<
      Record<string, unknown>
    >;
    for (const a of incAssets) {
      const oldId = String(a.id);
      const newId = formatShortId('A', nextSequence(targetDb, 'asset_seq'));
      remap.assets[oldId] = newId;
    }

    const incHandoffs = incDb.prepare('SELECT * FROM handoffs ORDER BY created_at ASC, id ASC').all() as Array<
      Record<string, unknown>
    >;
    for (const h of incHandoffs) {
      const oldId = String(h.id);
      const newId = formatShortId('H', nextSequence(targetDb, 'handoff_seq'));
      remap.handoffs[oldId] = newId;
    }

    const incBoardItems = incDb.prepare('SELECT * FROM board_items ORDER BY created_at ASC, id ASC').all() as Array<
      Record<string, unknown>
    >;
    for (const b of incBoardItems) {
      const oldId = String(b.id);
      const newId = formatShortId('T', nextSequence(targetDb, 'board_seq'));
      remap.boardItems[oldId] = newId;
    }

    // 4. Roles & Member Bindings
    const incBindings = incDb.prepare('SELECT * FROM member_bindings ORDER BY bound_at ASC').all() as Array<
      Record<string, unknown>
    >;
    const bindingIdMap: Record<string, string> = {};
    for (const b of incBindings) {
      const oldBindId = String(b.id);
      const exists = targetDb.prepare('SELECT id FROM member_bindings WHERE id = ?').get(oldBindId);
      const newBindId = exists ? `bind_${crypto.randomUUID().slice(0, 12)}` : oldBindId;
      bindingIdMap[oldBindId] = newBindId;
    }

    const incRoles = incDb.prepare('SELECT * FROM team_roles').all() as Array<Record<string, unknown>>;
    const winningBindingIds = new Set<string>();

    for (const r of incRoles) {
      const teamSlug = String(r.team_slug);
      const roleKey = String(r.role_key);
      const existing = targetDb
        .prepare('SELECT * FROM team_roles WHERE team_slug = ? AND role_key = ?')
        .get(teamSlug, roleKey) as Record<string, unknown> | undefined;

      const incBindId = r.current_binding_id ? bindingIdMap[String(r.current_binding_id)] || null : null;

      if (!existing) {
        targetDb
          .prepare(
            `INSERT INTO team_roles (
              team_slug, role_key, display_name, seat_type, writable_scope, status,
              replaced_by_role, split_into_json, sponsored_by, expires_at, current_binding_id, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            teamSlug,
            roleKey,
            String(r.display_name),
            String(r.seat_type || 'permanent'),
            String(r.writable_scope || ''),
            String(r.status || 'active'),
            (r.replaced_by_role as string | null) ?? null,
            String(r.split_into_json || '[]'),
            (r.sponsored_by as string | null) ?? null,
            (r.expires_at as string | null) ?? null,
            incBindId,
            String(r.created_at),
            String(r.updated_at),
          );
        if (incBindId) winningBindingIds.add(incBindId);
      } else {
        const baseBindRow = existing.current_binding_id
          ? (targetDb.prepare('SELECT thread_id, bound_at FROM member_bindings WHERE id = ?').get(
              String(existing.current_binding_id),
            ) as { thread_id: string; bound_at: string } | undefined)
          : undefined;
        const incBindRaw = r.current_binding_id
          ? incBindings.find((b) => String(b.id) === String(r.current_binding_id))
          : undefined;
        const baseTime = baseBindRow?.bound_at || String(existing.updated_at || '');
        const incTime = String(incBindRaw?.bound_at || r.updated_at || '');
        const incomingWins = incBindId !== null && incTime > baseTime;

        if (baseBindRow?.thread_id && incBindRaw?.thread_id && baseBindRow.thread_id !== String(incBindRaw.thread_id)) {
          report.conflicts.roles.push({
            teamSlug,
            roleKey,
            incomingSource: incLabel,
            baseThreadId: baseBindRow.thread_id,
            incomingThreadId: String(incBindRaw.thread_id),
            winner: incomingWins ? 'incoming' : 'base',
          });
        }

        if (incomingWins && incBindId) {
          if (existing.current_binding_id) {
            targetDb
              .prepare("UPDATE member_bindings SET status = 'retired', retired_at = COALESCE(retired_at, ?) WHERE id = ?")
              .run(nowIso(), String(existing.current_binding_id));
          }
          targetDb
            .prepare('UPDATE team_roles SET current_binding_id = ?, updated_at = ? WHERE team_slug = ? AND role_key = ?')
            .run(incBindId, incTime, teamSlug, roleKey);
          winningBindingIds.add(incBindId);
        }
      }
    }

    for (const b of incBindings) {
      const oldBindId = String(b.id);
      const newBindId = bindingIdMap[oldBindId]!;
      const remappedRot = b.rotated_from_handoff_id
        ? remap.handoffs[String(b.rotated_from_handoff_id)] || String(b.rotated_from_handoff_id)
        : null;
      const status =
        String(b.status) === 'active' && !winningBindingIds.has(newBindId) ? 'retired' : String(b.status);
      const retiredAt =
        status === 'retired' ? String(b.retired_at || nowIso()) : ((b.retired_at as string | null) ?? null);

      targetDb
        .prepare(
          `INSERT INTO member_bindings (
            id, team_slug, role_key, environment_id, device_label, thread_id, thread_link,
            workspace_path, branch, workspace_strategy, model_config, status, rotated_from_handoff_id, bound_at, retired_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          newBindId,
          String(b.team_slug),
          String(b.role_key),
          String(b.environment_id || ''),
          String(b.device_label || ''),
          String(b.thread_id || ''),
          String(b.thread_link || ''),
          String(b.workspace_path || ''),
          String(b.branch || ''),
          String(b.workspace_strategy || ''),
          String(b.model_config || ''),
          status,
          remappedRot,
          String(b.bound_at),
          retiredAt,
        );
    }

    // 5. Docs, Doc Versions & Rule Acks
    const docIdMap: Record<string, string> = {};
    const incDocs = incDb.prepare('SELECT * FROM docs ORDER BY scope ASC, doc_key ASC').all() as Array<
      Record<string, unknown>
    >;
    const incDocVersionsStmt = incDb.prepare('SELECT * FROM doc_versions WHERE doc_id = ? ORDER BY version ASC');

    for (const d of incDocs) {
      const oldDocId = String(d.id);
      const scope = String(d.scope) as 'global' | 'project' | 'team';
      const scopeKey = String(d.scope_key);
      const docKey = String(d.doc_key);
      const incContent = rewriteHubUris(String(d.content ?? ''), remap.handoffs, remap.assets);

      const existing = targetDb
        .prepare('SELECT * FROM docs WHERE scope = ? AND scope_key = ? AND doc_key = ?')
        .get(scope, scopeKey, docKey) as Record<string, unknown> | undefined;

      if (!existing) {
        const newDocId = targetDb.prepare('SELECT id FROM docs WHERE id = ?').get(oldDocId)
          ? `doc_${crypto.randomUUID().slice(0, 12)}`
          : oldDocId;
        docIdMap[oldDocId] = newDocId;
        const sizeBytes = Buffer.byteLength(incContent, 'utf8');
        const lineCount = incContent === '' ? 0 : incContent.split(/\r?\n/).length;

        targetDb
          .prepare(
            `INSERT INTO docs (
              id, uri, scope, scope_key, kind, doc_key, title, summary, content,
              version, size_bytes, line_count, updated_by_role, updated_by_thread_id, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            newDocId,
            String(d.uri),
            scope,
            scopeKey,
            String(d.kind),
            docKey,
            String(d.title),
            String(d.summary ?? ''),
            incContent,
            Number(d.version),
            sizeBytes,
            lineCount,
            String(d.updated_by_role ?? 'system'),
            String(d.updated_by_thread_id ?? ''),
            String(d.created_at),
            String(d.updated_at),
          );

        const vers = incDocVersionsStmt.all(oldDocId) as Array<Record<string, unknown>>;
        for (const v of vers) {
          targetDb
            .prepare(
              `INSERT OR IGNORE INTO doc_versions (
                doc_id, version, title, summary, content, updated_by_role, updated_by_thread_id, created_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              newDocId,
              Number(v.version),
              String(v.title),
              String(v.summary ?? ''),
              rewriteHubUris(String(v.content ?? ''), remap.handoffs, remap.assets),
              String(v.updated_by_role ?? 'system'),
              String(v.updated_by_thread_id ?? ''),
              String(v.created_at),
            );
        }
        continue;
      }

      const existingId = String(existing.id);
      docIdMap[oldDocId] = existingId;
      const existingContent = String(existing.content ?? '');

      if (existingContent === incContent) {
        continue;
      }

      const existingIsSystemSeed = String(existing.updated_by_role) === 'system' && Number(existing.version) === 1;
      const incomingIsSystemSeed = String(d.updated_by_role) === 'system' && Number(d.version) === 1;

      if (incomingIsSystemSeed && !existingIsSystemSeed) {
        continue;
      }

      if (existingIsSystemSeed && !incomingIsSystemSeed) {
        const nextVer = Number(existing.version) + 1;
        const sizeBytes = Buffer.byteLength(incContent, 'utf8');
        const lineCount = incContent === '' ? 0 : incContent.split(/\r?\n/).length;
        targetDb
          .prepare(
            `UPDATE docs SET title = ?, summary = ?, content = ?, version = ?, size_bytes = ?, line_count = ?,
             updated_by_role = ?, updated_by_thread_id = ?, updated_at = ? WHERE id = ?`,
          )
          .run(
            String(d.title),
            String(d.summary ?? ''),
            incContent,
            nextVer,
            sizeBytes,
            lineCount,
            String(d.updated_by_role ?? 'system'),
            String(d.updated_by_thread_id ?? ''),
            String(d.updated_at),
            existingId,
          );
        targetDb
          .prepare(
            `INSERT INTO doc_versions (doc_id, version, title, summary, content, updated_by_role, updated_by_thread_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            existingId,
            nextVer,
            String(d.title),
            String(d.summary ?? ''),
            incContent,
            String(d.updated_by_role ?? 'system'),
            String(d.updated_by_thread_id ?? ''),
            String(d.updated_at),
          );
        continue;
      }

      // Real human/agent conflict on the same doc URI!
      const diffPreview = buildLineDiffPreview(existingContent, incContent);
      const baseTime = String(existing.updated_at || '');
      const incTime = String(d.updated_at || '');
      let resolution = '';

      if (docStrategy === 'side-by-side') {
        const safeLabel = incLabel.replace(/[^a-zA-Z0-9._-]+/g, '_');
        let altDocKey = `${docKey}.from-${safeLabel}`;
        let altUri = buildDocUri(scope, scopeKey, altDocKey);
        if (targetDb.prepare('SELECT id FROM docs WHERE uri = ?').get(altUri)) {
          altDocKey = `${docKey}.from-${safeLabel}-${crypto.randomBytes(2).toString('hex')}`;
          altUri = buildDocUri(scope, scopeKey, altDocKey);
        }
        const altId = `doc_${crypto.randomUUID().slice(0, 12)}`;
        docIdMap[oldDocId] = altId;
        const sizeBytes = Buffer.byteLength(incContent, 'utf8');
        const lineCount = incContent === '' ? 0 : incContent.split(/\r?\n/).length;
        targetDb
          .prepare(
            `INSERT INTO docs (
              id, uri, scope, scope_key, kind, doc_key, title, summary, content,
              version, size_bytes, line_count, updated_by_role, updated_by_thread_id, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            altId,
            altUri,
            scope,
            scopeKey,
            String(d.kind),
            altDocKey,
            `${String(d.title)} (合并自 ${incLabel})`,
            String(d.summary ?? ''),
            incContent,
            sizeBytes,
            lineCount,
            String(d.updated_by_role ?? 'system'),
            String(d.updated_by_thread_id ?? ''),
            String(d.created_at),
            incTime,
          );
        targetDb
          .prepare(
            `INSERT INTO doc_versions (doc_id, version, title, summary, content, updated_by_role, updated_by_thread_id, created_at)
             VALUES (?, 1, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            altId,
            `${String(d.title)} (合并自 ${incLabel})`,
            String(d.summary ?? ''),
            incContent,
            String(d.updated_by_role ?? 'system'),
            String(d.updated_by_thread_id ?? ''),
            incTime,
          );
        resolution = `保留主库原路径，来库另存旁路文档 ${altUri}`;
      } else {
        const incomingWins = docStrategy === 'latest' && incTime > baseTime;
        const curVer = Number(existing.version);
        if (incomingWins) {
          const nextVer = curVer + 1;
          const sizeBytes = Buffer.byteLength(incContent, 'utf8');
          const lineCount = incContent === '' ? 0 : incContent.split(/\r?\n/).length;
          targetDb
            .prepare(
              `UPDATE docs SET title = ?, summary = ?, content = ?, version = ?, size_bytes = ?, line_count = ?,
               updated_by_role = ?, updated_by_thread_id = ?, updated_at = ? WHERE id = ?`,
            )
            .run(
              String(d.title),
              String(d.summary ?? ''),
              incContent,
              nextVer,
              sizeBytes,
              lineCount,
              `${String(d.updated_by_role ?? 'system')}@${incLabel}`,
              String(d.updated_by_thread_id ?? ''),
              incTime,
              existingId,
            );
          targetDb
            .prepare(
              `INSERT INTO doc_versions (doc_id, version, title, summary, content, updated_by_role, updated_by_thread_id, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              existingId,
              nextVer,
              String(d.title),
              String(d.summary ?? ''),
              incContent,
              `${String(d.updated_by_role ?? 'system')}@${incLabel}`,
              String(d.updated_by_thread_id ?? ''),
              incTime,
            );
          resolution = `来库更新较新，升为当前 v${nextVer}（主库旧内容保留在历史 v${curVer}）`;
        } else {
          // Keep base content as latest version while preserving incoming content in doc_versions history!
          const archivedIncVer = curVer + 1;
          const restoredBaseVer = curVer + 2;
          targetDb
            .prepare(
              `INSERT INTO doc_versions (doc_id, version, title, summary, content, updated_by_role, updated_by_thread_id, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              existingId,
              archivedIncVer,
              `${String(d.title)} [合并归档自 ${incLabel}]`,
              String(d.summary ?? ''),
              incContent,
              `${String(d.updated_by_role ?? 'system')}@${incLabel}`,
              String(d.updated_by_thread_id ?? ''),
              incTime,
            );
          targetDb
            .prepare(
              `INSERT INTO doc_versions (doc_id, version, title, summary, content, updated_by_role, updated_by_thread_id, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              existingId,
              restoredBaseVer,
              String(existing.title),
              String(existing.summary ?? ''),
              existingContent,
              String(existing.updated_by_role ?? 'system'),
              String(existing.updated_by_thread_id ?? ''),
              baseTime,
            );
          targetDb
            .prepare('UPDATE docs SET version = ? WHERE id = ?')
            .run(restoredBaseVer, existingId);
          resolution = `保留主库为当前 v${restoredBaseVer}（来库内容完整归档在历史 v${archivedIncVer}）`;
        }
      }

      report.conflicts.docs.push({
        uri: String(existing.uri),
        scope,
        scopeKey,
        docKey,
        baseUpdatedAt: baseTime,
        incomingSource: incLabel,
        incomingUpdatedAt: incTime,
        strategyApplied: docStrategy,
        resolution,
        diffPreview,
      });
    }

    // Rule Acks
    const incAcks = incDb.prepare('SELECT * FROM rule_acks').all() as Array<Record<string, unknown>>;
    for (const ack of incAcks) {
      const mappedDocId = docIdMap[String(ack.doc_id)];
      if (!mappedDocId) continue;
      targetDb
        .prepare(
          `INSERT INTO rule_acks (doc_id, team_slug, role_key, thread_id, acked_version, acked_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(doc_id, team_slug, role_key) DO UPDATE SET
             acked_version = MAX(rule_acks.acked_version, excluded.acked_version),
             acked_at = CASE WHEN excluded.acked_at > rule_acks.acked_at THEN excluded.acked_at ELSE rule_acks.acked_at END`,
        )
        .run(
          mappedDocId,
          String(ack.team_slug),
          String(ack.role_key),
          String(ack.thread_id ?? ''),
          Number(ack.acked_version),
          String(ack.acked_at),
        );
    }

    // 6. Assets (with remapped IDs & handoff/doc links)
    for (const a of incAssets) {
      const oldId = String(a.id);
      const newId = remap.assets[oldId]!;
      const mappedHandoff = a.handoff_id ? remap.handoffs[String(a.handoff_id)] || null : null;
      const mappedDoc = a.doc_id ? docIdMap[String(a.doc_id)] || null : null;
      targetDb
        .prepare(
          `INSERT INTO assets (
            id, uri, filename, mime_type, size_bytes, sha256, summary,
            project_slug, team_slug, handoff_id, doc_id, uploaded_by_role, uploaded_by_thread_id, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          newId,
          buildAssetUri(newId),
          String(a.filename),
          String(a.mime_type),
          Number(a.size_bytes),
          String(a.sha256),
          String(a.summary ?? ''),
          (a.project_slug as string | null) ?? null,
          (a.team_slug as string | null) ?? null,
          mappedHandoff,
          mappedDoc,
          String(a.uploaded_by_role ?? 'system'),
          String(a.uploaded_by_thread_id ?? ''),
          String(a.created_at),
        );
    }

    // 7. Handoffs (remapped IDs, chain_id, parent_id, asset_ids, and URI references inside body/summary/refs)
    for (const h of incHandoffs) {
      const oldId = String(h.id);
      const newId = remap.handoffs[oldId]!;
      const newChainId = remap.handoffs[String(h.chain_id)] || newId;
      const newParentId = h.parent_id ? remap.handoffs[String(h.parent_id)] || null : null;
      const oldAssets = JSON.parse(String(h.asset_ids_json || '[]')) as string[];
      const newAssets = oldAssets.map((aid) => remap.assets[aid] || aid);
      const oldRefs = JSON.parse(String(h.refs_json || '[]')) as string[];
      const newRefs = oldRefs.map((r) => rewriteHubUris(r, remap.handoffs, remap.assets));
      const newBody = rewriteHubUris(String(h.body ?? ''), remap.handoffs, remap.assets);
      const newSummary = rewriteHubUris(String(h.summary ?? ''), remap.handoffs, remap.assets);
      const sizeBytes = Buffer.byteLength(newBody, 'utf8');
      const lineCount = newBody === '' ? 0 : newBody.split(/\r?\n/).length;

      targetDb
        .prepare(
          `INSERT INTO handoffs (
            id, uri, chain_id, parent_id, round, type, status, verdict,
            from_team_slug, from_role_key, from_thread_id, from_environment_id, sponsored_by,
            to_team_slug, to_role_key, to_thread_id, to_environment_id,
            project_slugs_json, title, summary, body, size_bytes, line_count,
            git_ref_json, refs_json, asset_ids_json, resolution_note, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          newId,
          buildHandoffUri(newId),
          newChainId,
          newParentId,
          Number(h.round),
          String(h.type),
          String(h.status),
          (h.verdict as string | null) ?? null,
          (h.from_team_slug as string | null) ?? null,
          String(h.from_role_key),
          String(h.from_thread_id ?? ''),
          String(h.from_environment_id ?? ''),
          (h.sponsored_by as string | null) ?? null,
          String(h.to_team_slug),
          String(h.to_role_key),
          String(h.to_thread_id ?? ''),
          String(h.to_environment_id ?? ''),
          String(h.project_slugs_json || '[]'),
          String(h.title),
          newSummary,
          newBody,
          sizeBytes,
          lineCount,
          (h.git_ref_json as string | null) ?? null,
          JSON.stringify(newRefs),
          JSON.stringify(newAssets),
          String(h.resolution_note ?? ''),
          String(h.created_at),
          String(h.updated_at),
        );
    }

    // 8. Board Items
    for (const b of incBoardItems) {
      const oldId = String(b.id);
      const newId = remap.boardItems[oldId]!;
      const mappedHandoff = b.related_handoff_id
        ? remap.handoffs[String(b.related_handoff_id)] || null
        : null;
      targetDb
        .prepare(
          `INSERT INTO board_items (
            id, team_slug, title, status, assignee_role, priority, notes, related_handoff_id, version, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          newId,
          String(b.team_slug),
          String(b.title),
          String(b.status),
          (b.assignee_role as string | null) ?? null,
          String(b.priority || 'normal'),
          rewriteHubUris(String(b.notes ?? ''), remap.handoffs, remap.assets),
          mappedHandoff,
          Number(b.version),
          String(b.created_at),
          String(b.updated_at),
        );
    }

    // 9. File Claims (unique by project_slug + file_path)
    const incClaims = incDb.prepare('SELECT * FROM file_claims').all() as Array<Record<string, unknown>>;
    for (const c of incClaims) {
      const pSlug = String(c.project_slug);
      const fPath = String(c.file_path);
      const existing = targetDb
        .prepare('SELECT * FROM file_claims WHERE project_slug = ? AND file_path = ?')
        .get(pSlug, fPath) as Record<string, unknown> | undefined;
      if (!existing) {
        const newId = formatShortId('FC', nextSequence(targetDb, 'claim_seq'));
        remap.fileClaims[String(c.id)] = newId;
        targetDb
          .prepare(
            `INSERT INTO file_claims (id, team_slug, project_slug, file_path, owner_role, owner_thread_id, note, claimed_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            newId,
            String(c.team_slug),
            pSlug,
            fPath,
            String(c.owner_role),
            String(c.owner_thread_id ?? ''),
            String(c.note ?? ''),
            String(c.claimed_at),
          );
      } else {
        const incWins = String(c.claimed_at) > String(existing.claimed_at);
        report.conflicts.fileClaims.push({
          projectSlug: pSlug,
          filePath: fPath,
          incomingSource: incLabel,
          baseOwner: `${existing.team_slug}/${existing.owner_role}`,
          incomingOwner: `${c.team_slug}/${c.owner_role}`,
          winner: incWins ? 'incoming' : 'base',
        });
        if (incWins) {
          targetDb
            .prepare(
              `UPDATE file_claims SET team_slug = ?, owner_role = ?, owner_thread_id = ?, note = ?, claimed_at = ? WHERE id = ?`,
            )
            .run(
              String(c.team_slug),
              String(c.owner_role),
              String(c.owner_thread_id ?? ''),
              String(c.note ?? ''),
              String(c.claimed_at),
              String(existing.id),
            );
        }
      }
    }

    // 10. Branch Write Leases (unique by project_slug + branch)
    const incLeases = incDb.prepare('SELECT * FROM branch_leases').all() as Array<Record<string, unknown>>;
    for (const l of incLeases) {
      const pSlug = String(l.project_slug);
      const branch = String(l.branch);
      const existing = targetDb
        .prepare('SELECT * FROM branch_leases WHERE project_slug = ? AND branch = ?')
        .get(pSlug, branch) as Record<string, unknown> | undefined;
      if (!existing) {
        targetDb
          .prepare(
            `INSERT INTO branch_leases (
              project_slug, branch, team_slug, role_key, environment_id, device_label,
              workspace_path, thread_id, head_commit, leased_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            pSlug,
            branch,
            String(l.team_slug),
            String(l.role_key),
            String(l.environment_id ?? ''),
            String(l.device_label ?? ''),
            String(l.workspace_path ?? ''),
            String(l.thread_id ?? ''),
            String(l.head_commit ?? ''),
            String(l.leased_at),
            String(l.updated_at),
          );
      } else {
        const incWins = String(l.updated_at) > String(existing.updated_at);
        report.conflicts.branchLeases.push({
          projectSlug: pSlug,
          branch,
          incomingSource: incLabel,
          baseHolder: `${existing.device_label || existing.environment_id || existing.team_slug} (${existing.head_commit || 'no-sha'})`,
          incomingHolder: `${l.device_label || l.environment_id || l.team_slug} (${l.head_commit || 'no-sha'})`,
          winner: incWins ? 'incoming' : 'base',
        });
        if (incWins) {
          targetDb
            .prepare(
              `UPDATE branch_leases SET team_slug = ?, role_key = ?, environment_id = ?, device_label = ?,
               workspace_path = ?, thread_id = ?, head_commit = ?, leased_at = ?, updated_at = ?
               WHERE project_slug = ? AND branch = ?`,
            )
            .run(
              String(l.team_slug),
              String(l.role_key),
              String(l.environment_id ?? ''),
              String(l.device_label ?? ''),
              String(l.workspace_path ?? ''),
              String(l.thread_id ?? ''),
              String(l.head_commit ?? ''),
              String(l.leased_at),
              String(l.updated_at),
              pSlug,
              branch,
            );
        }
      }
    }

    targetDb.exec('COMMIT');
  } catch (err) {
    try {
      targetDb.exec('ROLLBACK');
    } catch {
      // ignore
    }
    throw err;
  }
}

export function renderMergeReportMarkdown(report: MergeReport): string {
  const lines: string[] = [
    `# t3-team-hub 多库合并${report.dryRun ? '对比预演（Dry-Run）' : ''}报告`,
    ``,
    `- **生成时间**：${report.createdAt}`,
    `- **文档冲突策略**：\`${report.docStrategy}\``,
    `- **输出目录**：${report.outDir ? `\`${report.outDir}\`` : '（仅对比预演，未落盘数据库）'}`,
    ``,
    `> ⚠️ 本操作**绝不自动恢复或覆盖线上服务库**。如需启用合并后的数据库，请先查阅本报告与 \`preview.html\`，确认无误后再手动执行 \`teamhub stop && teamhub restore <输出目录>\`。`,
    ``,
    `## 1. 源库与合并结果对比`,
    ``,
    `| 来源 | 角色 | 项目 | 小队 | 文档 | 交接单 | 看板任务 | 附件 | 写租约 |`,
    `| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |`,
  ];

  for (const s of report.sources) {
    const c = s.counts;
    lines.push(
      `| ${s.label} | ${s.role === 'base' ? '主基准(保留原号)' : '合入(自动重号)'} | ${c.projects} | ${c.teams} | ${c.docs} | ${c.handoffs} | ${c.boardItems} | ${c.assets} | ${c.branchLeases} |`,
    );
  }
  const rc = report.resultCounts;
  lines.push(
    `| **合并结果** | **合计** | **${rc.projects}** | **${rc.teams}** | **${rc.docs}** | **${rc.handoffs}** | **${rc.boardItems}** | **${rc.assets}** | **${rc.branchLeases}** |`,
  );

  lines.push(``, `## 2. 冲突明细`);
  if (
    report.conflicts.docs.length === 0 &&
    report.conflicts.roles.length === 0 &&
    report.conflicts.branchLeases.length === 0 &&
    report.conflicts.fileClaims.length === 0
  ) {
    lines.push(``, `✅ 无任何文档、岗位绑定、分支租约或文件锁冲突。`);
  }

  if (report.conflicts.docs.length > 0) {
    lines.push(``, `### 文档冲突 (${report.conflicts.docs.length})`);
    for (const d of report.conflicts.docs) {
      lines.push(
        ``,
        `#### \`${d.uri}\`（来库：${d.incomingSource}）`,
        `- 主库更新时间：${d.baseUpdatedAt}｜来库更新时间：${d.incomingUpdatedAt}`,
        `- 处理结果：${d.resolution}`,
        '```diff',
        ...d.diffPreview,
        '```',
      );
    }
  }

  if (report.conflicts.roles.length > 0) {
    lines.push(``, `### 岗位活跃会话冲突 (${report.conflicts.roles.length})`, ``, `| 小队 / 岗位 | 来库 | 主库会话 | 来库会话 | 现役胜出 |`, `| --- | --- | --- | --- | --- |`);
    for (const r of report.conflicts.roles) {
      lines.push(`| ${r.teamSlug}/${r.roleKey} | ${r.incomingSource} | \`${r.baseThreadId}\` | \`${r.incomingThreadId}\` | ${r.winner} |`);
    }
  }

  if (report.conflicts.branchLeases.length > 0) {
    lines.push(``, `### 分支写租约冲突 (${report.conflicts.branchLeases.length})`, ``, `| 项目:分支 | 来库 | 主库持有者 | 来库持有者 | 胜出 |`, `| --- | --- | --- | --- | --- |`);
    for (const l of report.conflicts.branchLeases) {
      lines.push(`| ${l.projectSlug}:${l.branch} | ${l.incomingSource} | ${l.baseHolder} | ${l.incomingHolder} | ${l.winner} |`);
    }
  }

  if (report.conflicts.fileClaims.length > 0) {
    lines.push(``, `### 共享文件锁冲突 (${report.conflicts.fileClaims.length})`, ``, `| 项目/文件 | 来库 | 主库认领 | 来库认领 | 胜出 |`, `| --- | --- | --- | --- | --- |`);
    for (const f of report.conflicts.fileClaims) {
      lines.push(`| ${f.projectSlug}/${f.filePath} | ${f.incomingSource} | ${f.baseOwner} | ${f.incomingOwner} | ${f.winner} |`);
    }
  }

  lines.push(``, `## 3. 短号重映射表`);
  for (const rm of report.remaps) {
    lines.push(``, `### 来源：${rm.sourceLabel}`);
    const hEntries = Object.entries(rm.handoffs);
    const aEntries = Object.entries(rm.assets);
    const tEntries = Object.entries(rm.boardItems);
    if (hEntries.length === 0 && aEntries.length === 0 && tEntries.length === 0) {
      lines.push(`- 无重映射项`);
      continue;
    }
    if (hEntries.length > 0) {
      lines.push(`- **交接单**：${hEntries.map(([o, n]) => `\`${o} → ${n}\``).join('、')}`);
    }
    if (aEntries.length > 0) {
      lines.push(`- **附件**：${aEntries.map(([o, n]) => `\`${o} → ${n}\``).join('、')}`);
    }
    if (tEntries.length > 0) {
      lines.push(`- **看板任务**：${tEntries.map(([o, n]) => `\`${o} → ${n}\``).join('、')}`);
    }
  }

  return lines.join('\n') + '\n';
}

interface PreviewSnapshot {
  projects: Array<{ slug: string; name: string; defaultBranch: string }>;
  teams: Array<{ slug: string; name: string; mode: string; projectSlugs: string[]; defaultBranch: string }>;
  docs: Array<{ uri: string; scope: string; title: string; version: number; updatedByRole: string; preview: string }>;
  handoffs: Array<{
    id: string;
    chainId: string;
    round: number;
    type: string;
    status: string;
    from: string;
    to: string;
    summary: string;
    preview: string;
    createdAt: string;
  }>;
}

function collectPreviewSnapshot(db: DatabaseSync): PreviewSnapshot {
  const projects = (db.prepare('SELECT slug, name, default_branch FROM projects ORDER BY slug ASC').all() as Array<
    Record<string, string>
  >).map((r) => ({ slug: r.slug!, name: r.name!, defaultBranch: r.default_branch ?? 'main' }));

  const teams = (
    db.prepare('SELECT slug, name, mode, project_slugs_json, default_branch FROM teams ORDER BY slug ASC').all() as Array<
      Record<string, string>
    >
  ).map((r) => ({
    slug: r.slug!,
    name: r.name!,
    mode: r.mode!,
    projectSlugs: JSON.parse(r.project_slugs_json || '[]') as string[],
    defaultBranch: r.default_branch ?? '',
  }));

  const docs = (
    db.prepare('SELECT uri, scope, title, version, updated_by_role, content FROM docs ORDER BY scope ASC, uri ASC LIMIT 200').all() as Array<
      Record<string, unknown>
    >
  ).map((r) => ({
    uri: String(r.uri),
    scope: String(r.scope),
    title: String(r.title),
    version: Number(r.version),
    updatedByRole: String(r.updated_by_role ?? ''),
    preview: String(r.content ?? '').slice(0, 2000),
  }));

  const handoffs = (
    db
      .prepare(
        `SELECT id, chain_id, round, type, status, from_team_slug, from_role_key, to_team_slug, to_role_key, summary, body, created_at
         FROM handoffs ORDER BY created_at DESC LIMIT 200`,
      )
      .all() as Array<Record<string, unknown>>
  ).map((r) => ({
    id: String(r.id),
    chainId: String(r.chain_id),
    round: Number(r.round),
    type: String(r.type),
    status: String(r.status),
    from: `${r.from_team_slug || 'guest'}/${r.from_role_key}`,
    to: `${r.to_team_slug}/${r.to_role_key}`,
    summary: String(r.summary),
    preview: String(r.body ?? '').slice(0, 2000),
    createdAt: String(r.created_at),
  }));

  return { projects, teams, docs, handoffs };
}

function renderOfflinePreviewHtml(report: MergeReport, snapshot: PreviewSnapshot): string {
  const payload = JSON.stringify({ report, snapshot }).replace(/<\/script/gi, '<\\/script');
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>t3-team-hub · 多库合并纯离线只读预览</title>
  <style>
    :root { --bg:#0f1117; --surface:#171a23; --surface2:#1e2230; --border:#2a3042; --text:#e6e9f2; --muted:#939bb3; --accent:#5b8cff; --green:#34d399; --yellow:#fbbf24; --red:#f87171; }
    * { box-sizing:border-box; }
    body { margin:0; background:var(--bg); color:var(--text); font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif; font-size:14px; line-height:1.55; }
    .banner { background:rgba(251,191,36,0.12); border-bottom:1px solid rgba(251,191,36,0.4); color:#fde68a; padding:10px 22px; font-size:13px; }
    .wrap { max-width:1180px; margin:0 auto; padding:20px 22px 48px; }
    h1 { margin:0 0 6px; font-size:21px; }
    .muted { color:var(--muted); }
    .mono { font-family:ui-monospace,Consolas,monospace; font-size:12px; }
    .tabs { display:flex; gap:8px; margin:18px 0; flex-wrap:wrap; }
    .tab { padding:8px 14px; border-radius:8px; border:1px solid var(--border); background:var(--surface); color:var(--text); cursor:pointer; font-size:13px; }
    .tab.active { background:var(--accent); border-color:var(--accent); color:#fff; font-weight:600; }
    .card { background:var(--surface); border:1px solid var(--border); border-radius:10px; padding:16px 18px; margin-bottom:16px; }
    table { width:100%; border-collapse:collapse; font-size:13px; }
    th, td { text-align:left; padding:8px 10px; border-bottom:1px solid var(--border); vertical-align:top; }
    th { color:var(--muted); font-size:12px; }
    pre { background:#0b0d12; border:1px solid var(--border); border-radius:8px; padding:12px; overflow-x:auto; white-space:pre-wrap; word-break:break-word; font-size:12px; }
    .diff-del { color:#fca5a5; }
    .diff-add { color:#6ee7b7; }
    .pill { display:inline-block; padding:2px 8px; border-radius:999px; font-size:11px; font-weight:600; background:var(--surface2); color:var(--muted); }
    .pill-blue { background:rgba(91,140,255,0.16); color:#9ec0ff; }
    .pill-yellow { background:rgba(251,191,36,0.16); color:var(--yellow); }
    .pill-green { background:rgba(52,211,153,0.16); color:var(--green); }
    details summary { cursor:pointer; font-weight:600; }
  </style>
</head>
<body>
  <div class="banner">纯离线只读预览页（未启动任何 HTTP/MCP 服务 · 未自动恢复或修改线上库）。核对无误后，请手动执行 <code>teamhub stop &amp;&amp; teamhub restore &lt;本目录&gt;</code>。</div>
  <div class="wrap">
    <h1>t3-team-hub 多库合并对比与只读预览</h1>
    <div id="subtitle" class="muted"></div>
    <div class="tabs">
      <button class="tab active" data-tab="compare">源库对比总览</button>
      <button class="tab" data-tab="conflicts">冲突对比 Diff</button>
      <button class="tab" data-tab="remaps">短号重映射表</button>
      <button class="tab" data-tab="data">合并后只读浏览</button>
    </div>
    <div id="panel"></div>
  </div>
  <script>
    const DATA = ${payload};
    const { report, snapshot } = DATA;
    const esc = s => String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
    document.getElementById('subtitle').textContent = '生成时间：' + report.createdAt + ' · 文档策略：' + report.docStrategy + ' · 源库数：' + report.sources.length;
    let activeTab = 'compare';
    function render() {
      const el = document.getElementById('panel');
      if (activeTab === 'compare') {
        el.innerHTML = '<div class="card"><h3>源库与合并结果数量对比</h3><table><thead><tr><th>来源</th><th>角色</th><th>项目</th><th>小队</th><th>文档</th><th>交接单</th><th>任务</th><th>附件</th><th>写租约</th></tr></thead><tbody>'
          + report.sources.map(s => '<tr><td><strong>'+esc(s.label)+'</strong><div class="mono muted">'+esc(s.path)+'</div></td><td><span class="pill '+(s.role==='base'?'pill-blue':'pill-yellow')+'">'+(s.role==='base'?'主基准(保原号)':'合入(自动重号)')+'</span></td><td>'+s.counts.projects+'</td><td>'+s.counts.teams+'</td><td>'+s.counts.docs+'</td><td>'+s.counts.handoffs+'</td><td>'+s.counts.boardItems+'</td><td>'+s.counts.assets+'</td><td>'+s.counts.branchLeases+'</td></tr>').join('')
          + '<tr style="background:var(--surface2);font-weight:700"><td>合并结果</td><td><span class="pill pill-green">合计</span></td><td>'+report.resultCounts.projects+'</td><td>'+report.resultCounts.teams+'</td><td>'+report.resultCounts.docs+'</td><td>'+report.resultCounts.handoffs+'</td><td>'+report.resultCounts.boardItems+'</td><td>'+report.resultCounts.assets+'</td><td>'+report.resultCounts.branchLeases+'</td></tr></tbody></table></div>';
      } else if (activeTab === 'conflicts') {
        const c = report.conflicts;
        const total = c.docs.length + c.roles.length + c.branchLeases.length + c.fileClaims.length;
        if (total === 0) {
          el.innerHTML = '<div class="card">✅ 未检测到任何文档、岗位绑定、分支写租约或文件锁冲突。</div>';
          return;
        }
        let html = '';
        if (c.docs.length) {
          html += '<div class="card"><h3>文档冲突 ('+c.docs.length+')</h3>' + c.docs.map(d => '<div style="margin-bottom:14px"><div class="mono"><strong>'+esc(d.uri)+'</strong> · 来库: '+esc(d.incomingSource)+'</div><div class="muted" style="font-size:12px;margin:4px 0">'+esc(d.resolution)+'</div><pre>' + d.diffPreview.map(l => '<div class="'+(l.startsWith('-')?'diff-del':l.startsWith('+')?'diff-add':'')+'">'+esc(l)+'</div>').join('') + '</pre></div>').join('') + '</div>';
        }
        if (c.roles.length) {
          html += '<div class="card"><h3>岗位活跃会话冲突 ('+c.roles.length+')</h3><table><thead><tr><th>小队/岗位</th><th>来库</th><th>主库会话</th><th>来库会话</th><th>现役胜出</th></tr></thead><tbody>' + c.roles.map(r => '<tr><td class="mono">'+esc(r.teamSlug+'/'+r.roleKey)+'</td><td>'+esc(r.incomingSource)+'</td><td class="mono">'+esc(r.baseThreadId)+'</td><td class="mono">'+esc(r.incomingThreadId)+'</td><td><span class="pill pill-blue">'+esc(r.winner)+'</span></td></tr>').join('') + '</tbody></table></div>';
        }
        if (c.branchLeases.length) {
          html += '<div class="card"><h3>分支写租约冲突 ('+c.branchLeases.length+')</h3><table><thead><tr><th>项目:分支</th><th>来库</th><th>主库持有者</th><th>来库持有者</th><th>胜出</th></tr></thead><tbody>' + c.branchLeases.map(l => '<tr><td class="mono">'+esc(l.projectSlug+':'+l.branch)+'</td><td>'+esc(l.incomingSource)+'</td><td>'+esc(l.baseHolder)+'</td><td>'+esc(l.incomingHolder)+'</td><td><span class="pill pill-blue">'+esc(l.winner)+'</span></td></tr>').join('') + '</tbody></table></div>';
        }
        if (c.fileClaims.length) {
          html += '<div class="card"><h3>文件锁冲突 ('+c.fileClaims.length+')</h3><table><thead><tr><th>项目/文件</th><th>来库</th><th>主库</th><th>来库</th><th>胜出</th></tr></thead><tbody>' + c.fileClaims.map(f => '<tr><td class="mono">'+esc(f.projectSlug+'/'+f.filePath)+'</td><td>'+esc(f.incomingSource)+'</td><td>'+esc(f.baseOwner)+'</td><td>'+esc(f.incomingOwner)+'</td><td><span class="pill pill-blue">'+esc(f.winner)+'</span></td></tr>').join('') + '</tbody></table></div>';
        }
        el.innerHTML = html;
      } else if (activeTab === 'remaps') {
        el.innerHTML = report.remaps.map(rm => {
          const rows = [
            ...Object.entries(rm.handoffs).map(([o,n]) => ['交接单', o, n]),
            ...Object.entries(rm.assets).map(([o,n]) => ['附件', o, n]),
            ...Object.entries(rm.boardItems).map(([o,n]) => ['看板任务', o, n]),
            ...Object.entries(rm.fileClaims).map(([o,n]) => ['文件锁', o, n]),
          ];
          return '<div class="card"><h3>来源：'+esc(rm.sourceLabel)+'（共 '+rows.length+' 条重映射）</h3>'
            + (rows.length === 0 ? '<div class="muted">无重映射</div>' : '<table><thead><tr><th>类型</th><th>原短号</th><th>合并后新短号</th></tr></thead><tbody>' + rows.map(([k,o,n]) => '<tr><td>'+k+'</td><td class="mono">'+esc(o)+'</td><td class="mono"><strong>'+esc(n)+'</strong></td></tr>').join('') + '</tbody></table>')
            + '</div>';
        }).join('');
      } else {
        el.innerHTML =
          '<div class="card"><h3>项目 ('+snapshot.projects.length+') &amp; 小队 ('+snapshot.teams.length+')</h3><table><thead><tr><th>Team Slug</th><th>名称</th><th>模式</th><th>关联项目</th><th>默认分支</th></tr></thead><tbody>'
          + snapshot.teams.map(t => '<tr><td class="mono">'+esc(t.slug)+'</td><td>'+esc(t.name)+'</td><td>'+esc(t.mode)+'</td><td class="mono">'+esc(t.projectSlugs.join(', '))+'</td><td class="mono">'+esc(t.defaultBranch)+'</td></tr>').join('')
          + '</tbody></table></div>'
          + '<div class="card"><h3>合并后交接单只读预览 ('+snapshot.handoffs.length+')</h3>'
          + snapshot.handoffs.map(h => '<details style="margin-bottom:8px;padding:8px 10px;background:var(--surface2);border-radius:8px"><summary><span class="mono">'+esc(h.id)+'</span> <span class="pill pill-blue">'+esc(h.type)+'</span> '+esc(h.summary)+' <span class="muted mono">('+esc(h.from)+' → '+esc(h.to)+')</span></summary><pre style="margin-top:8px">'+esc(h.preview)+'</pre></details>').join('')
          + '</div>'
          + '<div class="card"><h3>合并后文档只读预览 ('+snapshot.docs.length+')</h3>'
          + snapshot.docs.map(d => '<details style="margin-bottom:8px;padding:8px 10px;background:var(--surface2);border-radius:8px"><summary><span class="pill">'+esc(d.scope)+'</span> <span class="mono">'+esc(d.uri)+'</span> · '+esc(d.title)+' (v'+d.version+')</summary><pre style="margin-top:8px">'+esc(d.preview)+'</pre></details>').join('')
          + '</div>';
      }
    }
    document.querySelectorAll('.tab').forEach(btn => {
      btn.addEventListener('click', () => {
        activeTab = btn.dataset.tab;
        document.querySelectorAll('.tab').forEach(b => b.classList.toggle('active', b === btn));
        render();
      });
    });
    render();
  </script>
</body>
</html>`;
}
