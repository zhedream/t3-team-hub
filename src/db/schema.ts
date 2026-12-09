import crypto from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureDir } from '../config.js';
import { GLOBAL_DEFAULT_DOCS } from '../defaults/global-docs.js';
import { buildDocUri, nowIso } from '../types.js';

export const CURRENT_SCHEMA_VERSION = 1;

export function openHubDatabase(dbPath: string): DatabaseSync {
  if (dbPath !== ':memory:') {
    ensureDir(path.dirname(dbPath));
  }
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS projects (
      slug TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      repo_hint TEXT NOT NULL DEFAULT '',
      default_branch TEXT NOT NULL DEFAULT 'main',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS teams (
      slug TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT 'pair',
      project_slugs_json TEXT NOT NULL DEFAULT '[]',
      default_branch TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS team_roles (
      team_slug TEXT NOT NULL,
      role_key TEXT NOT NULL,
      display_name TEXT NOT NULL,
      seat_type TEXT NOT NULL DEFAULT 'permanent',
      writable_scope TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active',
      replaced_by_role TEXT,
      split_into_json TEXT NOT NULL DEFAULT '[]',
      sponsored_by TEXT,
      expires_at TEXT,
      current_binding_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (team_slug, role_key),
      FOREIGN KEY (team_slug) REFERENCES teams(slug) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS member_bindings (
      id TEXT PRIMARY KEY,
      team_slug TEXT NOT NULL,
      role_key TEXT NOT NULL,
      environment_id TEXT NOT NULL DEFAULT '',
      device_label TEXT NOT NULL DEFAULT '',
      thread_id TEXT NOT NULL DEFAULT '',
      thread_link TEXT NOT NULL DEFAULT '',
      workspace_path TEXT NOT NULL DEFAULT '',
      branch TEXT NOT NULL DEFAULT '',
      workspace_strategy TEXT NOT NULL DEFAULT '',
      model_config TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active',
      rotated_from_handoff_id TEXT,
      bound_at TEXT NOT NULL,
      retired_at TEXT,
      FOREIGN KEY (team_slug, role_key) REFERENCES team_roles(team_slug, role_key) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_member_bindings_role ON member_bindings(team_slug, role_key, status);
    CREATE INDEX IF NOT EXISTS idx_member_bindings_thread ON member_bindings(thread_id);

    CREATE TABLE IF NOT EXISTS docs (
      id TEXT PRIMARY KEY,
      uri TEXT NOT NULL UNIQUE,
      scope TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      kind TEXT NOT NULL,
      doc_key TEXT NOT NULL,
      title TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      line_count INTEGER NOT NULL DEFAULT 0,
      updated_by_role TEXT NOT NULL DEFAULT 'system',
      updated_by_thread_id TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (scope, scope_key, doc_key)
    );
    CREATE INDEX IF NOT EXISTS idx_docs_scope ON docs(scope, scope_key, kind);

    CREATE TABLE IF NOT EXISTS doc_versions (
      doc_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      title TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL,
      updated_by_role TEXT NOT NULL DEFAULT 'system',
      updated_by_thread_id TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      PRIMARY KEY (doc_id, version),
      FOREIGN KEY (doc_id) REFERENCES docs(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS rule_acks (
      doc_id TEXT NOT NULL,
      team_slug TEXT NOT NULL,
      role_key TEXT NOT NULL,
      thread_id TEXT NOT NULL DEFAULT '',
      acked_version INTEGER NOT NULL,
      acked_at TEXT NOT NULL,
      PRIMARY KEY (doc_id, team_slug, role_key),
      FOREIGN KEY (doc_id) REFERENCES docs(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS handoffs (
      id TEXT PRIMARY KEY,
      uri TEXT NOT NULL UNIQUE,
      chain_id TEXT NOT NULL,
      parent_id TEXT,
      round INTEGER NOT NULL DEFAULT 1,
      type TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      verdict TEXT,
      from_team_slug TEXT,
      from_role_key TEXT NOT NULL,
      from_thread_id TEXT NOT NULL DEFAULT '',
      from_environment_id TEXT NOT NULL DEFAULT '',
      sponsored_by TEXT,
      to_team_slug TEXT NOT NULL,
      to_role_key TEXT NOT NULL,
      to_thread_id TEXT NOT NULL DEFAULT '',
      to_environment_id TEXT NOT NULL DEFAULT '',
      project_slugs_json TEXT NOT NULL DEFAULT '[]',
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      body TEXT NOT NULL,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      line_count INTEGER NOT NULL DEFAULT 0,
      git_ref_json TEXT,
      refs_json TEXT NOT NULL DEFAULT '[]',
      asset_ids_json TEXT NOT NULL DEFAULT '[]',
      resolution_note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_handoffs_to ON handoffs(to_team_slug, to_role_key, status);
    CREATE INDEX IF NOT EXISTS idx_handoffs_from ON handoffs(from_team_slug, from_role_key);
    CREATE INDEX IF NOT EXISTS idx_handoffs_chain ON handoffs(chain_id, round);
    CREATE INDEX IF NOT EXISTS idx_handoffs_created ON handoffs(created_at);

    CREATE TABLE IF NOT EXISTS board_items (
      id TEXT PRIMARY KEY,
      team_slug TEXT NOT NULL,
      title TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'todo',
      assignee_role TEXT,
      priority TEXT NOT NULL DEFAULT 'normal',
      notes TEXT NOT NULL DEFAULT '',
      related_handoff_id TEXT,
      version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (team_slug) REFERENCES teams(slug) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_board_team ON board_items(team_slug, status);

    CREATE TABLE IF NOT EXISTS file_claims (
      id TEXT PRIMARY KEY,
      team_slug TEXT NOT NULL,
      project_slug TEXT NOT NULL,
      file_path TEXT NOT NULL,
      owner_role TEXT NOT NULL,
      owner_thread_id TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      claimed_at TEXT NOT NULL,
      UNIQUE (project_slug, file_path)
    );

    CREATE TABLE IF NOT EXISTS branch_leases (
      project_slug TEXT NOT NULL,
      branch TEXT NOT NULL,
      team_slug TEXT NOT NULL,
      role_key TEXT NOT NULL,
      environment_id TEXT NOT NULL DEFAULT '',
      device_label TEXT NOT NULL DEFAULT '',
      workspace_path TEXT NOT NULL DEFAULT '',
      thread_id TEXT NOT NULL DEFAULT '',
      head_commit TEXT NOT NULL DEFAULT '',
      leased_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (project_slug, branch)
    );

    CREATE TABLE IF NOT EXISTS assets (
      id TEXT PRIMARY KEY,
      uri TEXT NOT NULL UNIQUE,
      filename TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      project_slug TEXT,
      team_slug TEXT,
      handoff_id TEXT,
      doc_id TEXT,
      uploaded_by_role TEXT NOT NULL DEFAULT 'system',
      uploaded_by_thread_id TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_assets_handoff ON assets(handoff_id);
    CREATE INDEX IF NOT EXISTS idx_assets_doc ON assets(doc_id);

    CREATE TABLE IF NOT EXISTS oauth_clients (
      client_id TEXT PRIMARY KEY,
      client_secret_hash TEXT,
      client_name TEXT NOT NULL DEFAULT '',
      redirect_uris_json TEXT NOT NULL DEFAULT '[]',
      grant_types_json TEXT NOT NULL DEFAULT '["authorization_code","refresh_token"]',
      token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS oauth_codes (
      code_hash TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      redirect_uri TEXT NOT NULL,
      code_challenge TEXT NOT NULL,
      code_challenge_method TEXT NOT NULL DEFAULT 'S256',
      scope TEXT NOT NULL DEFAULT 'readwrite',
      resource TEXT NOT NULL DEFAULT '',
      expires_at TEXT NOT NULL,
      used_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS oauth_tokens (
      token_hash TEXT PRIMARY KEY,
      token_kind TEXT NOT NULL,
      client_id TEXT NOT NULL,
      client_name TEXT NOT NULL DEFAULT '',
      scope TEXT NOT NULL DEFAULT 'readwrite',
      resource TEXT NOT NULL DEFAULT '',
      family_id TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      revoked_at TEXT,
      created_at TEXT NOT NULL,
      last_used_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_oauth_tokens_family ON oauth_tokens(family_id);
    CREATE INDEX IF NOT EXISTS idx_oauth_tokens_client ON oauth_tokens(client_id);

    CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
      entity_type UNINDEXED,
      entity_id UNINDEXED,
      uri UNINDEXED,
      project_slugs UNINDEXED,
      team_slug UNINDEXED,
      title,
      summary,
      body
    );
  `);

  db.prepare('INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)').run(
    'schema_version',
    String(CURRENT_SCHEMA_VERSION),
  );
  for (const seqKey of ['handoff_seq', 'asset_seq', 'board_seq', 'claim_seq']) {
    db.prepare('INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)').run(seqKey, '0');
  }

  seedGlobalDefaults(db);
  return db;
}

function seedGlobalDefaults(db: DatabaseSync): void {
  const existing = db.prepare('SELECT doc_key FROM docs WHERE scope = ? AND scope_key = ?').all(
    'global',
    'global',
  ) as Array<{ doc_key: string }>;
  const existingSet = new Set(existing.map((r) => r.doc_key));

  const ts = nowIso();
  const insertDoc = db.prepare(`
    INSERT INTO docs (
      id, uri, scope, scope_key, kind, doc_key, title, summary, content,
      version, size_bytes, line_count, updated_by_role, updated_by_thread_id, created_at, updated_at
    ) VALUES (?, ?, 'global', 'global', ?, ?, ?, ?, ?, 1, ?, ?, 'system', '', ?, ?)
  `);
  const insertVer = db.prepare(`
    INSERT INTO doc_versions (
      doc_id, version, title, summary, content, updated_by_role, updated_by_thread_id, created_at
    ) VALUES (?, 1, ?, ?, ?, 'system', '', ?)
  `);
  const insertFts = db.prepare(`
    INSERT INTO search_fts (entity_type, entity_id, uri, project_slugs, team_slug, title, summary, body)
    VALUES ('doc', ?, ?, '[]', 'global', ?, ?, ?)
  `);

  for (const seed of GLOBAL_DEFAULT_DOCS) {
    if (existingSet.has(seed.docKey)) continue;
    const id = `doc_${crypto.randomUUID().slice(0, 12)}`;
    const uri = buildDocUri('global', 'global', seed.docKey);
    const sizeBytes = Buffer.byteLength(seed.content, 'utf8');
    const lineCount = seed.content === '' ? 0 : seed.content.split(/\r?\n/).length;
    insertDoc.run(
      id,
      uri,
      seed.kind,
      seed.docKey,
      seed.title,
      seed.summary,
      seed.content,
      sizeBytes,
      lineCount,
      ts,
      ts,
    );
    insertVer.run(id, seed.title, seed.summary, seed.content, ts);
    insertFts.run(id, uri, seed.title, seed.summary, seed.content);
  }
}

export function nextSequence(db: DatabaseSync, key: string): number {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as
    | { value: string }
    | undefined;
  const nextVal = (row ? Number(row.value) : 0) + 1;
  db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, String(nextVal));
  return nextVal;
}

export function formatShortId(prefix: string, seq: number): string {
  return `${prefix}-${String(seq).padStart(4, '0')}`;
}
