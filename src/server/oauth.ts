import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { HubError, nowIso } from '../types.js';

export type OAuthScope = 'readwrite' | 'readonly';
export type OAuthSessionStatus = 'active' | 'revoked' | 'expired';
export type OAuthClientStatus = 'active' | 'revoked' | 'orphan';

export interface OAuthClientRecord {
  clientId: string;
  clientSecretHash: string | null;
  clientName: string;
  redirectUris: string[];
  grantTypes: string[];
  tokenEndpointAuthMethod: string;
  createdAt: string;
}

export interface OAuthClientSummary {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  tokenEndpointAuthMethod: string;
  createdAt: string;
  status: OAuthClientStatus;
  activeSessionCount: number;
  totalSessionCount: number;
  lastUsedAt: string | null;
}

export interface OAuthSessionSummary {
  familyId: string;
  clientId: string;
  clientName: string;
  scope: OAuthScope;
  createdAt: string;
  accessExpiresAt: string | null;
  refreshExpiresAt: string | null;
  lastUsedAt: string | null;
  revoked: boolean;
  status: OAuthSessionStatus;
}

const ACCESS_TOKEN_TTL_SECONDS = 24 * 3600; // 24 hours
const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 3600; // 30 days
const AUTH_CODE_TTL_SECONDS = 120; // 2 minutes
const ORPHAN_CLIENT_GC_AGE_MS = 24 * 3600 * 1000; // 24 hours

function sha256Hex(raw: string): string {
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

function sha256Base64Url(raw: string): string {
  return crypto.createHash('sha256').update(raw, 'utf8').digest('base64url');
}

function timingSafeStrEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isAllowedRedirectUri(raw: string): boolean {
  try {
    const u = new URL(raw);
    const proto = u.protocol.toLowerCase();
    if (proto === 'javascript:' || proto === 'data:' || proto === 'vbscript:' || proto === 'file:') {
      return false;
    }
    if (proto === 'http:') {
      const host = u.hostname.toLowerCase();
      // Allow loopback and RFC1918 private LAN redirect URIs for local/LAN MCP clients
      if (
        host === 'localhost' ||
        host === '127.0.0.1' ||
        host === '[::1]' ||
        host === '::1' ||
        host.startsWith('10.') ||
        host.startsWith('192.168.') ||
        /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
      ) {
        return true;
      }
      return false;
    }
    // Allow https:// and desktop app custom URI schemes (cursor://, vscode://, t3code://, etc.)
    return /^[a-z][a-z0-9+.-]*:$/.test(proto);
  } catch {
    return false;
  }
}

export function normalizeRequestedScope(raw?: string): OAuthScope {
  if (!raw || !raw.trim()) return 'readwrite';
  const tokens = raw
    .trim()
    .toLowerCase()
    .split(/[\s,]+/)
    .filter(Boolean);
  if (tokens.includes('readonly') && !tokens.includes('readwrite') && !tokens.includes('write')) {
    return 'readonly';
  }
  return 'readwrite';
}

export class OAuthService {
  readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  private withTransaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const res = fn();
      this.db.exec('COMMIT');
      return res;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  getProtectedResourceMetadata(baseUrl: string) {
    const clean = baseUrl.replace(/\/+$/, '');
    return {
      resource: `${clean}/mcp`,
      authorization_servers: [clean],
      bearer_methods_supported: ['header'],
      scopes_supported: ['readwrite', 'readonly'],
      resource_name: 't3-team-hub',
    };
  }

  getAuthorizationServerMetadata(baseUrl: string) {
    const clean = baseUrl.replace(/\/+$/, '');
    return {
      issuer: clean,
      authorization_endpoint: `${clean}/oauth/authorize`,
      token_endpoint: `${clean}/oauth/token`,
      registration_endpoint: `${clean}/oauth/register`,
      revocation_endpoint: `${clean}/oauth/revoke`,
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      code_challenge_methods_supported: ['S256'],
      scopes_supported: ['readwrite', 'readonly'],
    };
  }

  registerClient(input: {
    client_name?: string;
    redirect_uris?: unknown;
    grant_types?: unknown;
    token_endpoint_auth_method?: string;
  }) {
    const redirectUris = Array.isArray(input.redirect_uris)
      ? input.redirect_uris.filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
      : [];
    if (redirectUris.length === 0) {
      throw new HubError(400, 'invalid_redirect_uri', 'redirect_uris must be a non-empty array of valid URIs');
    }
    for (const uri of redirectUris) {
      if (!isAllowedRedirectUri(uri)) {
        throw new HubError(400, 'invalid_redirect_uri', `Disallowed redirect_uri: ${uri}`);
      }
    }

    const authMethod = input.token_endpoint_auth_method || 'none';
    if (!['none', 'client_secret_post', 'client_secret_basic'].includes(authMethod)) {
      throw new HubError(400, 'invalid_client_metadata', `Unsupported token_endpoint_auth_method: ${authMethod}`);
    }

    const grantTypes =
      Array.isArray(input.grant_types) && input.grant_types.length > 0
        ? input.grant_types.filter((g): g is string => typeof g === 'string')
        : ['authorization_code', 'refresh_token'];

    // Opportunistically garbage-collect abandoned orphan clients older than 24h
    // (never touches recent clients, clients with tokens, or clients with live auth codes).
    this.purgeOrphanClients({ minAgeMs: ORPHAN_CLIENT_GC_AGE_MS });

    const clientId = `thc_${crypto.randomBytes(16).toString('hex')}`;
    const clientSecret = authMethod === 'none' ? undefined : `thcs_${crypto.randomBytes(24).toString('hex')}`;
    const clientName = (input.client_name || 'MCP Client').slice(0, 120);
    const ts = nowIso();

    this.db
      .prepare(
        `INSERT INTO oauth_clients (
          client_id, client_secret_hash, client_name, redirect_uris_json, grant_types_json, token_endpoint_auth_method, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        clientId,
        clientSecret ? sha256Hex(clientSecret) : null,
        clientName,
        JSON.stringify(redirectUris),
        JSON.stringify(grantTypes),
        authMethod,
        ts,
      );

    return {
      client_id: clientId,
      ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: grantTypes,
      response_types: ['code'],
      token_endpoint_auth_method: authMethod,
    };
  }

  getClient(clientId: string): OAuthClientRecord | null {
    const row = this.db.prepare('SELECT * FROM oauth_clients WHERE client_id = ?').get(clientId) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    return {
      clientId: String(row.client_id),
      clientSecretHash: (row.client_secret_hash as string | null) ?? null,
      clientName: String(row.client_name ?? ''),
      redirectUris: JSON.parse(String(row.redirect_uris_json || '[]')) as string[],
      grantTypes: JSON.parse(String(row.grant_types_json || '[]')) as string[],
      tokenEndpointAuthMethod: String(row.token_endpoint_auth_method || 'none'),
      createdAt: String(row.created_at),
    };
  }

  validateAuthorizeParams(params: {
    clientId: string;
    redirectUri: string;
    responseType: string;
    codeChallenge: string;
    codeChallengeMethod: string;
    scope?: string;
    resource?: string;
  }): { client: OAuthClientRecord; scope: OAuthScope } {
    if (params.responseType !== 'code') {
      throw new HubError(400, 'unsupported_response_type', 'Only response_type=code is supported');
    }
    const client = this.getClient(params.clientId);
    if (!client) {
      throw new HubError(400, 'invalid_client', `Unknown OAuth client_id: ${params.clientId}`);
    }
    if (!client.redirectUris.includes(params.redirectUri)) {
      throw new HubError(400, 'invalid_redirect_uri', 'redirect_uri does not match registered client redirect_uris');
    }
    if (!params.codeChallenge || params.codeChallenge.length < 32) {
      throw new HubError(400, 'invalid_request', 'PKCE code_challenge is required (OAuth 2.1)');
    }
    const method = params.codeChallengeMethod || 'S256';
    if (method !== 'S256') {
      throw new HubError(400, 'invalid_request', 'Only code_challenge_method=S256 is supported');
    }
    return { client, scope: normalizeRequestedScope(params.scope) };
  }

  createAuthorizationCode(input: {
    clientId: string;
    redirectUri: string;
    codeChallenge: string;
    codeChallengeMethod: string;
    scope: OAuthScope;
    resource?: string;
  }): { code: string; expiresAt: string } {
    const code = `thcode_${crypto.randomBytes(24).toString('base64url')}`;
    const ts = nowIso();
    const expiresAt = new Date(Date.now() + AUTH_CODE_TTL_SECONDS * 1000).toISOString();

    this.db
      .prepare(
        `INSERT INTO oauth_codes (
          code_hash, client_id, redirect_uri, code_challenge, code_challenge_method, scope, resource, expires_at, used_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      )
      .run(
        sha256Hex(code),
        input.clientId,
        input.redirectUri,
        input.codeChallenge,
        input.codeChallengeMethod || 'S256',
        input.scope,
        input.resource || '',
        expiresAt,
        ts,
      );

    return { code, expiresAt };
  }

  private assertClientAuth(client: OAuthClientRecord, clientSecret?: string): void {
    if (client.tokenEndpointAuthMethod === 'none' || !client.clientSecretHash) {
      return;
    }
    if (!clientSecret || !timingSafeStrEqual(sha256Hex(clientSecret), client.clientSecretHash)) {
      throw new HubError(401, 'invalid_client', 'Invalid client_secret');
    }
  }

  exchangeAuthorizationCode(input: {
    code: string;
    clientId: string;
    clientSecret?: string;
    redirectUri: string;
    codeVerifier: string;
  }) {
    const client = this.getClient(input.clientId);
    if (!client) {
      throw new HubError(401, 'invalid_client', 'Unknown client_id');
    }
    this.assertClientAuth(client, input.clientSecret);

    const codeHash = sha256Hex(input.code);
    const row = this.db.prepare('SELECT * FROM oauth_codes WHERE code_hash = ?').get(codeHash) as
      | Record<string, unknown>
      | undefined;
    if (!row) {
      throw new HubError(400, 'invalid_grant', 'Authorization code not found');
    }
    if (row.used_at) {
      throw new HubError(400, 'invalid_grant', 'Authorization code already used');
    }
    if (new Date(String(row.expires_at)).getTime() < Date.now()) {
      throw new HubError(400, 'invalid_grant', 'Authorization code expired');
    }
    if (String(row.client_id) !== client.clientId || String(row.redirect_uri) !== input.redirectUri) {
      throw new HubError(400, 'invalid_grant', 'Authorization code client_id or redirect_uri mismatch');
    }
    if (!input.codeVerifier) {
      throw new HubError(400, 'invalid_grant', 'PKCE code_verifier is required');
    }
    const computedChallenge = sha256Base64Url(input.codeVerifier);
    if (!timingSafeStrEqual(computedChallenge, String(row.code_challenge))) {
      throw new HubError(400, 'invalid_grant', 'PKCE code_verifier verification failed');
    }

    const ts = nowIso();
    this.db.prepare('UPDATE oauth_codes SET used_at = ? WHERE code_hash = ?').run(ts, codeHash);

    const familyId = `fam_${crypto.randomBytes(12).toString('hex')}`;
    return this.issueTokenPair({
      client,
      scope: (row.scope as OAuthScope) || 'readwrite',
      resource: String(row.resource || ''),
      familyId,
    });
  }

  refreshAccessToken(input: {
    refreshToken: string;
    clientId?: string;
    clientSecret?: string;
  }) {
    const hash = sha256Hex(input.refreshToken);
    const row = this.db
      .prepare("SELECT * FROM oauth_tokens WHERE token_hash = ? AND token_kind = 'refresh'")
      .get(hash) as Record<string, unknown> | undefined;
    if (!row) {
      throw new HubError(400, 'invalid_grant', 'Refresh token not found');
    }
    if (row.revoked_at) {
      // Reuse of a revoked refresh token: revoke entire family as defense-in-depth
      this.revokeFamily(String(row.family_id));
      throw new HubError(400, 'invalid_grant', 'Refresh token has been revoked');
    }
    if (new Date(String(row.expires_at)).getTime() < Date.now()) {
      throw new HubError(400, 'invalid_grant', 'Refresh token expired');
    }

    const clientId = String(row.client_id);
    if (input.clientId && input.clientId !== clientId) {
      throw new HubError(400, 'invalid_grant', 'Refresh token client_id mismatch');
    }
    const client = this.getClient(clientId);
    if (!client) {
      throw new HubError(401, 'invalid_client', 'Client no longer exists');
    }
    this.assertClientAuth(client, input.clientSecret);

    // Rotate refresh token
    const ts = nowIso();
    this.db.prepare('UPDATE oauth_tokens SET revoked_at = ? WHERE token_hash = ?').run(ts, hash);

    return this.issueTokenPair({
      client,
      scope: (row.scope as OAuthScope) || 'readwrite',
      resource: String(row.resource || ''),
      familyId: String(row.family_id),
    });
  }

  private issueTokenPair(params: {
    client: OAuthClientRecord;
    scope: OAuthScope;
    resource: string;
    familyId: string;
  }) {
    const accessToken = `thoa_${crypto.randomBytes(24).toString('base64url')}`;
    const refreshToken = `thor_${crypto.randomBytes(28).toString('base64url')}`;
    const ts = nowIso();
    const accessExp = new Date(Date.now() + ACCESS_TOKEN_TTL_SECONDS * 1000).toISOString();
    const refreshExp = new Date(Date.now() + REFRESH_TOKEN_TTL_SECONDS * 1000).toISOString();

    const insert = this.db.prepare(`
      INSERT INTO oauth_tokens (
        token_hash, token_kind, client_id, client_name, scope, resource, family_id, expires_at, revoked_at, created_at, last_used_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL)
    `);
    insert.run(
      sha256Hex(accessToken),
      'access',
      params.client.clientId,
      params.client.clientName,
      params.scope,
      params.resource,
      params.familyId,
      accessExp,
      ts,
    );
    insert.run(
      sha256Hex(refreshToken),
      'refresh',
      params.client.clientId,
      params.client.clientName,
      params.scope,
      params.resource,
      params.familyId,
      refreshExp,
      ts,
    );

    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
      refresh_token: refreshToken,
      scope: params.scope,
    };
  }

  verifyAccessToken(rawToken: string): { scope: OAuthScope; clientId: string; clientName: string; familyId: string } | null {
    if (!rawToken.startsWith('thoa_')) {
      return null;
    }
    const hash = sha256Hex(rawToken);
    const row = this.db
      .prepare("SELECT * FROM oauth_tokens WHERE token_hash = ? AND token_kind = 'access'")
      .get(hash) as Record<string, unknown> | undefined;
    if (!row || row.revoked_at) return null;
    if (new Date(String(row.expires_at)).getTime() < Date.now()) return null;

    this.db.prepare('UPDATE oauth_tokens SET last_used_at = ? WHERE token_hash = ?').run(nowIso(), hash);
    return {
      scope: (row.scope as OAuthScope) || 'readwrite',
      clientId: String(row.client_id),
      clientName: String(row.client_name ?? ''),
      familyId: String(row.family_id),
    };
  }

  revokeToken(rawToken: string): { revoked: boolean } {
    const hash = sha256Hex(rawToken);
    const row = this.db.prepare('SELECT family_id FROM oauth_tokens WHERE token_hash = ?').get(hash) as
      | { family_id: string }
      | undefined;
    if (!row) return { revoked: false };
    this.revokeFamily(row.family_id);
    return { revoked: true };
  }

  revokeFamily(familyId: string): { revokedCount: number } {
    const res = this.db
      .prepare('UPDATE oauth_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE family_id = ?')
      .run(nowIso(), familyId);
    return { revokedCount: Number(res.changes) };
  }

  deleteRevokedFamily(familyId: string): { deleted: boolean; familyId: string; deletedTokens: number } {
    const now = nowIso();
    return this.withTransaction(() => {
      const total = (
        this.db.prepare('SELECT COUNT(*) AS c FROM oauth_tokens WHERE family_id = ?').get(familyId) as { c: number }
      ).c;
      if (total === 0) {
        throw new HubError(404, 'OAUTH_SESSION_NOT_FOUND', `OAuth session not found: ${familyId}`);
      }
      const active = (
        this.db
          .prepare('SELECT COUNT(*) AS c FROM oauth_tokens WHERE family_id = ? AND revoked_at IS NULL AND expires_at > ?')
          .get(familyId, now) as { c: number }
      ).c;
      if (active > 0) {
        throw new HubError(
          409,
          'OAUTH_SESSION_ACTIVE',
          `Cannot delete active OAuth session "${familyId}"; revoke it first.`,
        );
      }
      const res = this.db.prepare('DELETE FROM oauth_tokens WHERE family_id = ?').run(familyId);
      return { deleted: true, familyId, deletedTokens: Number(res.changes) };
    });
  }

  purgeRevokedSessions(): { deletedFamilies: number; deletedTokens: number; deletedCodes: number } {
    const now = nowIso();
    return this.withTransaction(() => {
      const inactiveFamilies = this.db
        .prepare(
          `SELECT DISTINCT t.family_id
           FROM oauth_tokens t
           WHERE NOT EXISTS (
             SELECT 1 FROM oauth_tokens t2
             WHERE t2.family_id = t.family_id AND t2.revoked_at IS NULL AND t2.expires_at > ?
           )`,
        )
        .all(now) as Array<{ family_id: string }>;

      let deletedTokens = 0;
      const delStmt = this.db.prepare('DELETE FROM oauth_tokens WHERE family_id = ?');
      for (const row of inactiveFamilies) {
        deletedTokens += Number(delStmt.run(row.family_id).changes);
      }
      const codeRes = this.db
        .prepare('DELETE FROM oauth_codes WHERE used_at IS NOT NULL OR expires_at <= ?')
        .run(now);
      return {
        deletedFamilies: inactiveFamilies.length,
        deletedTokens,
        deletedCodes: Number(codeRes.changes),
      };
    });
  }

  deleteClient(clientId: string): { deleted: boolean; clientId: string; deletedTokens: number } {
    const now = nowIso();
    return this.withTransaction(() => {
      const exists = this.db.prepare('SELECT client_id FROM oauth_clients WHERE client_id = ?').get(clientId);
      if (!exists) {
        throw new HubError(404, 'OAUTH_CLIENT_NOT_FOUND', `OAuth client not found: ${clientId}`);
      }
      const active = (
        this.db
          .prepare('SELECT COUNT(*) AS c FROM oauth_tokens WHERE client_id = ? AND revoked_at IS NULL AND expires_at > ?')
          .get(clientId, now) as { c: number }
      ).c;
      if (active > 0) {
        throw new HubError(
          409,
          'OAUTH_CLIENT_ACTIVE',
          `Cannot delete OAuth client "${clientId}" while it has active sessions; revoke its sessions first.`,
        );
      }
      const inFlightCodes = (
        this.db
          .prepare('SELECT COUNT(*) AS c FROM oauth_codes WHERE client_id = ? AND used_at IS NULL AND expires_at > ?')
          .get(clientId, now) as { c: number }
      ).c;
      if (inFlightCodes > 0) {
        throw new HubError(
          409,
          'OAUTH_CLIENT_IN_FLIGHT',
          `Cannot delete OAuth client "${clientId}" while an authorization flow is in progress.`,
        );
      }
      this.db.prepare('DELETE FROM oauth_codes WHERE client_id = ?').run(clientId);
      const tokRes = this.db.prepare('DELETE FROM oauth_tokens WHERE client_id = ?').run(clientId);
      this.db.prepare('DELETE FROM oauth_clients WHERE client_id = ?').run(clientId);
      return { deleted: true, clientId, deletedTokens: Number(tokRes.changes) };
    });
  }

  purgeOrphanClients(opts: { minAgeMs?: number } = {}): { deletedClients: number; deletedClientIds: string[] } {
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const minAgeMs = Math.max(opts.minAgeMs ?? 0, 0);
    const cutoff = new Date(nowMs - minAgeMs).toISOString();

    return this.withTransaction(() => {
      const orphans = this.db
        .prepare(
          `SELECT oc.client_id
           FROM oauth_clients oc
           WHERE oc.created_at <= ?
             AND NOT EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.client_id = oc.client_id)
             AND NOT EXISTS (
               SELECT 1 FROM oauth_codes c
               WHERE c.client_id = oc.client_id AND c.used_at IS NULL AND c.expires_at > ?
             )`,
        )
        .all(cutoff, now) as Array<{ client_id: string }>;

      if (orphans.length === 0) {
        return { deletedClients: 0, deletedClientIds: [] };
      }

      const delCodes = this.db.prepare('DELETE FROM oauth_codes WHERE client_id = ?');
      const delClient = this.db.prepare('DELETE FROM oauth_clients WHERE client_id = ?');
      const deletedClientIds: string[] = [];
      for (const row of orphans) {
        delCodes.run(row.client_id);
        delClient.run(row.client_id);
        deletedClientIds.push(row.client_id);
      }
      return { deletedClients: deletedClientIds.length, deletedClientIds };
    });
  }

  listClientsAndSessions(): {
    clients: OAuthClientSummary[];
    sessions: OAuthSessionSummary[];
  } {
    const nowMs = Date.now();
    const clientRows = this.db
      .prepare('SELECT * FROM oauth_clients ORDER BY created_at DESC')
      .all() as Array<Record<string, unknown>>;

    const tokenRows = this.db
      .prepare('SELECT * FROM oauth_tokens ORDER BY created_at DESC')
      .all() as Array<Record<string, unknown>>;

    interface FamilyAcc {
      summary: OAuthSessionSummary;
      hasActive: boolean;
      hasUnrevokedExpired: boolean;
    }

    const byFamily = new Map<string, FamilyAcc>();
    for (const r of tokenRows) {
      const fam = String(r.family_id);
      let acc = byFamily.get(fam);
      if (!acc) {
        acc = {
          summary: {
            familyId: fam,
            clientId: String(r.client_id),
            clientName: String(r.client_name ?? ''),
            scope: (r.scope as OAuthScope) || 'readwrite',
            createdAt: String(r.created_at),
            accessExpiresAt: null,
            refreshExpiresAt: null,
            lastUsedAt: null,
            revoked: true,
            status: 'revoked',
          },
          hasActive: false,
          hasUnrevokedExpired: false,
        };
        byFamily.set(fam, acc);
      }
      const s = acc.summary;
      if (String(r.created_at) < s.createdAt) {
        s.createdAt = String(r.created_at);
      }
      if (r.token_kind === 'access' && !s.accessExpiresAt) {
        s.accessExpiresAt = String(r.expires_at);
      }
      if (r.token_kind === 'refresh' && !s.refreshExpiresAt) {
        s.refreshExpiresAt = String(r.expires_at);
      }
      if (r.last_used_at && (!s.lastUsedAt || String(r.last_used_at) > s.lastUsedAt)) {
        s.lastUsedAt = String(r.last_used_at);
      }
      const isExpired = new Date(String(r.expires_at)).getTime() <= nowMs;
      if (!r.revoked_at && !isExpired) {
        acc.hasActive = true;
      } else if (!r.revoked_at && isExpired) {
        acc.hasUnrevokedExpired = true;
      }
    }

    const clientStats = new Map<
      string,
      { activeSessionCount: number; totalSessionCount: number; lastUsedAt: string | null }
    >();
    const sessions: OAuthSessionSummary[] = [];

    for (const acc of byFamily.values()) {
      const s = acc.summary;
      if (acc.hasActive) {
        s.status = 'active';
        s.revoked = false;
      } else if (acc.hasUnrevokedExpired) {
        s.status = 'expired';
        s.revoked = true;
      } else {
        s.status = 'revoked';
        s.revoked = true;
      }
      sessions.push(s);

      const cs = clientStats.get(s.clientId) ?? {
        activeSessionCount: 0,
        totalSessionCount: 0,
        lastUsedAt: null,
      };
      cs.totalSessionCount += 1;
      if (s.status === 'active') cs.activeSessionCount += 1;
      if (s.lastUsedAt && (!cs.lastUsedAt || s.lastUsedAt > cs.lastUsedAt)) {
        cs.lastUsedAt = s.lastUsedAt;
      }
      clientStats.set(s.clientId, cs);
    }

    const clients: OAuthClientSummary[] = clientRows.map((r) => {
      const clientId = String(r.client_id);
      const cs = clientStats.get(clientId);
      const activeSessionCount = cs?.activeSessionCount ?? 0;
      const totalSessionCount = cs?.totalSessionCount ?? 0;
      const status: OAuthClientStatus =
        activeSessionCount > 0 ? 'active' : totalSessionCount > 0 ? 'revoked' : 'orphan';
      return {
        clientId,
        clientName: String(r.client_name ?? ''),
        redirectUris: JSON.parse(String(r.redirect_uris_json || '[]')) as string[],
        tokenEndpointAuthMethod: String(r.token_endpoint_auth_method || 'none'),
        createdAt: String(r.created_at),
        status,
        activeSessionCount,
        totalSessionCount,
        lastUsedAt: cs?.lastUsedAt ?? null,
      };
    });

    // Keep active sessions prioritized ahead of revoked/expired ones so active sessions are never clipped by limit
    sessions.sort((a, b) => {
      if (a.revoked !== b.revoked) return a.revoked ? 1 : -1;
      return b.createdAt.localeCompare(a.createdAt);
    });

    return { clients, sessions: sessions.slice(0, 200) };
  }
}

export function renderOAuthConsentPage(params: {
  clientName: string;
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  scope: OAuthScope;
  resource: string;
  error?: string;
}): string {
  const esc = (s: string) =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>授权访问 · t3-team-hub</title>
  <style>
    body { margin: 0; background: #0f1117; color: #e6e9f2; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif; display: flex; align-items: center; justify-content: center; min-height: 100vh; padding: 16px; }
    .card { width: min(460px, 95vw); background: #171a23; border: 1px solid #2a3042; border-radius: 14px; padding: 26px; box-shadow: 0 20px 60px rgba(0,0,0,0.45); }
    h1 { margin: 0 0 6px; font-size: 19px; display: flex; align-items: center; gap: 10px; }
    .dot { width: 10px; height: 10px; border-radius: 50%; background: #5b8cff; box-shadow: 0 0 12px #5b8cff; display: inline-block; }
    .muted { color: #939bb3; font-size: 13px; margin: 0 0 16px; }
    .meta { background: #0f1117; border: 1px solid #2a3042; border-radius: 10px; padding: 12px 14px; font-size: 13px; margin-bottom: 16px; }
    .meta div { margin-bottom: 6px; word-break: break-all; }
    .meta div:last-child { margin-bottom: 0; }
    label { display: block; font-size: 13px; font-weight: 600; margin: 12px 0 6px; }
    input, select { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #2a3042; background: #0f1117; color: #e6e9f2; font-size: 13px; }
    .err { background: rgba(248,113,113,0.14); border: 1px solid #f87171; color: #fca5a5; padding: 9px 12px; border-radius: 8px; font-size: 13px; margin-bottom: 14px; }
    .actions { display: flex; gap: 10px; margin-top: 18px; }
    button { flex: 1; padding: 10px 14px; border-radius: 8px; border: 1px solid #2a3042; cursor: pointer; font-size: 14px; font-weight: 600; }
    .primary { background: #5b8cff; border-color: #5b8cff; color: #fff; }
    .ghost { background: #1e2230; color: #e6e9f2; }
    .hint { color: #34d399; font-size: 12px; margin-top: 6px; display: none; }
  </style>
</head>
<body>
  <div class="card">
    <h1><span class="dot"></span>t3-team-hub OAuth 授权</h1>
    <p class="muted">以下 MCP 客户端请求连接你的 Team Hub 中心服务：</p>
    <div class="meta">
      <div><strong>客户端：</strong>${esc(params.clientName)}</div>
      <div><strong>Client ID：</strong><code>${esc(params.clientId)}</code></div>
      <div><strong>回调地址：</strong><code>${esc(params.redirectUri)}</code></div>
    </div>
    ${params.error ? `<div class="err">${esc(params.error)}</div>` : ''}
    <form method="POST" action="/oauth/authorize">
      <input type="hidden" name="client_id" value="${esc(params.clientId)}" />
      <input type="hidden" name="redirect_uri" value="${esc(params.redirectUri)}" />
      <input type="hidden" name="state" value="${esc(params.state)}" />
      <input type="hidden" name="code_challenge" value="${esc(params.codeChallenge)}" />
      <input type="hidden" name="code_challenge_method" value="${esc(params.codeChallengeMethod)}" />
      <input type="hidden" name="resource" value="${esc(params.resource)}" />

      <label for="scope">授予权限范围</label>
      <select id="scope" name="scope">
        <option value="readwrite" ${params.scope === 'readwrite' ? 'selected' : ''}>读写权限（readwrite · 完整团队协作）</option>
        <option value="readonly" ${params.scope === 'readonly' ? 'selected' : ''}>仅只读权限（readonly · 只能查不能写）</option>
      </select>

      <label for="hub_token">输入 Hub 主 Token（或只读 Token）以确认身份</label>
      <input id="hub_token" name="hub_token" type="password" placeholder="th_..." autocomplete="off" />
      <div id="autofill-hint" class="hint">已自动复用本机 Web 看板中保存的 Token，直接点「批准授权」即可。</div>

      <div class="actions">
        <button type="submit" name="decision" value="deny" class="ghost">拒绝</button>
        <button type="submit" name="decision" value="approve" class="primary">批准授权</button>
      </div>
    </form>
  </div>
  <script>
    try {
      const saved = localStorage.getItem('t3_team_hub_token');
      if (saved && !document.getElementById('hub_token').value) {
        document.getElementById('hub_token').value = saved;
        document.getElementById('autofill-hint').style.display = 'block';
      }
    } catch {}
  </script>
</body>
</html>`;
}
