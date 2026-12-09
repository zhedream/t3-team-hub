import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { HubService, inferMimeType } from '../domain/hub-service.js';
import { HubError, type Actor, type DocKind, type DocScope, type HandoffStatus, type HandoffType } from '../types.js';
import { createHubMcpServer } from './mcp-tools.js';

export interface HubHttpServerOptions {
  hub: HubService;
  host: string;
  port: number;
  token: string;
  readonlyToken?: string;
  publicDir?: string;
}

export interface RunningHubServer {
  server: http.Server;
  host: string;
  port: number;
  url: string;
  close: () => Promise<void>;
}

const DEFAULT_PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../public');

function safeTokenEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function getBaseUrl(req: http.IncomingMessage, fallbackHost: string, fallbackPort: number): string {
  const protoHeader = req.headers['x-forwarded-proto'];
  const proto = Array.isArray(protoHeader) ? protoHeader[0] : protoHeader || 'http';
  const hostHeader = req.headers['x-forwarded-host'] || req.headers.host;
  const host = Array.isArray(hostHeader) ? hostHeader[0] : hostHeader;
  if (host) {
    return `${proto}://${host}`;
  }
  const displayHost = fallbackHost === '0.0.0.0' ? '127.0.0.1' : fallbackHost;
  return `${proto}://${displayHost}:${fallbackPort}`;
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendError(res: http.ServerResponse, err: unknown): void {
  if (err instanceof HubError) {
    sendJson(res, err.status, {
      error: err.code,
      message: err.message,
      details: err.details,
    });
    return;
  }
  const msg = err instanceof Error ? err.message : String(err);
  sendJson(res, 500, { error: 'INTERNAL_ERROR', message: msg });
}

async function readJsonBody(req: http.IncomingMessage, maxBytes = 4 * 1024 * 1024): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer);
    total += buf.length;
    if (total > maxBytes) {
      throw new HubError(413, 'PAYLOAD_TOO_LARGE', `JSON payload exceeds ${maxBytes} bytes`);
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new HubError(400, 'INVALID_JSON', 'Request body is not valid JSON');
  }
}

function extractBearerToken(req: http.IncomingMessage, url: URL): string | null {
  const auth = req.headers.authorization;
  if (auth && auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  const headerToken = req.headers['x-hub-token'];
  if (typeof headerToken === 'string' && headerToken.trim()) {
    return headerToken.trim();
  }
  const queryToken = url.searchParams.get('token');
  if (queryToken) return queryToken.trim();
  return null;
}

function decodeHeaderValue(val: string | string[] | undefined): string | undefined {
  if (!val) return undefined;
  const raw = Array.isArray(val) ? val[0] : val;
  if (!raw) return undefined;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export async function startHubHttpServer(opts: HubHttpServerOptions): Promise<RunningHubServer> {
  const { hub, host, token, readonlyToken } = opts;
  const publicDir = opts.publicDir ?? DEFAULT_PUBLIC_DIR;

  const authenticate = (req: http.IncomingMessage, url: URL): 'readwrite' | 'readonly' | null => {
    const presented = extractBearerToken(req, url);
    if (!presented) return null;
    if (safeTokenEqual(presented, token)) return 'readwrite';
    if (readonlyToken && safeTokenEqual(presented, readonlyToken)) return 'readonly';
    return null;
  };

  const server = http.createServer(async (req, res) => {
    // Permissive CORS for browser dashboards / reverse proxy setups
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Authorization, Content-Type, Accept, Mcp-Session-Id, X-Hub-Token, X-Filename, X-Summary, X-Handoff-Id, X-Doc-Id, X-Project-Slug, X-Team-Slug, X-Actor-Role, X-Actor-Thread-Id',
    );
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url || '/', 'http://localhost');
    const pathname = url.pathname;
    const method = (req.method || 'GET').toUpperCase();

    try {
      // 1. Public health check
      if (pathname === '/health' && method === 'GET') {
        sendJson(res, 200, { ok: true, service: 't3-team-hub', version: '0.1.0' });
        return;
      }

      // 2. Short-lived signed download: GET /dl/:sig
      if (pathname.startsWith('/dl/') && method === 'GET') {
        const sigToken = pathname.slice('/dl/'.length);
        const payload = hub.verifySignedTransferToken(sigToken);
        if (payload.action !== 'download' || !payload.assetId) {
          throw new HubError(400, 'INVALID_TOKEN_SCOPE', 'Token is not valid for download');
        }
        const asset = hub.getAsset(payload.assetId);
        if (!asset || !hub.blobs.exists(asset.sha256)) {
          throw new HubError(404, 'ASSET_NOT_FOUND', 'Asset not found');
        }
        res.writeHead(200, {
          'Content-Type': asset.mimeType,
          'Content-Length': asset.sizeBytes,
          'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(asset.filename)}`,
          'Cache-Control': 'private, max-age=60',
        });
        hub.blobs.createReadStream(asset.sha256).pipe(res);
        return;
      }

      // 3. Short-lived signed upload: POST /ul/:sig
      if (pathname.startsWith('/ul/') && method === 'POST') {
        const sigToken = pathname.slice('/ul/'.length);
        const payload = hub.verifySignedTransferToken(sigToken);
        if (payload.action !== 'upload') {
          throw new HubError(400, 'INVALID_TOKEN_SCOPE', 'Token is not valid for upload');
        }
        const filename =
          decodeHeaderValue(req.headers['x-filename']) ||
          url.searchParams.get('filename') ||
          'upload.bin';
        const summary =
          decodeHeaderValue(req.headers['x-summary']) ||
          url.searchParams.get('summary') ||
          '';
        const mimeType = (req.headers['content-type'] as string | undefined) || inferMimeType(filename);
        const asset = await hub.createAssetFromStream(req, {
          filename,
          mimeType,
          summary,
          projectSlug: payload.projectSlug,
          teamSlug: payload.teamSlug,
          handoffId: payload.handoffId,
          docId: payload.docId,
        });
        sendJson(res, 201, { asset });
        return;
      }

      // 4. Remote Streamable HTTP MCP: /mcp
      if (pathname === '/mcp') {
        const authRole = authenticate(req, url);
        if (!authRole) {
          sendJson(res, 401, { error: 'UNAUTHORIZED', message: 'Valid Bearer token required for /mcp' });
          return;
        }
        if (method === 'POST') {
          const parsedBody = await readJsonBody(req);
          const actualAddr = server.address();
          const actualPort =
            typeof actualAddr === 'object' && actualAddr ? actualAddr.port : opts.port;
          const baseUrl = getBaseUrl(req, host, actualPort);
          const mcpServer = createHubMcpServer(hub, {
            baseUrl,
            readonly: authRole === 'readonly',
          });
          const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: undefined,
          });
          res.on('close', () => {
            void transport.close();
            void mcpServer.close();
          });
          await mcpServer.connect(transport);
          await transport.handleRequest(req, res, parsedBody);
          return;
        }
        if (method === 'DELETE') {
          res.writeHead(200);
          res.end();
          return;
        }
        sendJson(res, 405, {
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Method not allowed on stateless /mcp endpoint; use POST.' },
          id: null,
        });
        return;
      }

      // 5. Authenticated REST API: /api/v1/*
      if (pathname.startsWith('/api/v1/')) {
        const authRole = authenticate(req, url);
        if (!authRole) {
          sendJson(res, 401, { error: 'UNAUTHORIZED', message: 'Valid Bearer token required' });
          return;
        }
        if (authRole === 'readonly' && method !== 'GET') {
          sendJson(res, 403, { error: 'READONLY_TOKEN', message: 'Readonly token cannot perform write requests' });
          return;
        }
        const actualAddr = server.address();
        const actualPort = typeof actualAddr === 'object' && actualAddr ? actualAddr.port : opts.port;
        const baseUrl = getBaseUrl(req, host, actualPort);

        await handleApiRequest({ req, res, url, pathname, method, hub, baseUrl, authRole });
        return;
      }

      // 6. Static Web Dashboard (/)
      if (method === 'GET') {
        serveStaticFile(publicDir, pathname, res);
        return;
      }

      sendJson(res, 404, { error: 'NOT_FOUND', message: `Route not found: ${method} ${pathname}` });
    } catch (err) {
      if (!res.headersSent) {
        sendError(res, err);
      } else {
        res.end();
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : opts.port;
  const displayHost = host === '0.0.0.0' ? '127.0.0.1' : host;

  return {
    server,
    host,
    port: actualPort,
    url: `http://${displayHost}:${actualPort}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

async function handleApiRequest(ctx: {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  url: URL;
  pathname: string;
  method: string;
  hub: HubService;
  baseUrl: string;
  authRole: 'readwrite' | 'readonly';
}): Promise<void> {
  const { req, res, url, pathname, method, hub, baseUrl, authRole } = ctx;
  const route = pathname.slice('/api/v1'.length);

  // Info
  if (route === '/info' && method === 'GET') {
    sendJson(res, 200, { ...hub.getHubInfo(), baseUrl, authRole });
    return;
  }

  // Projects
  if (route === '/projects' && method === 'GET') {
    sendJson(res, 200, { projects: hub.listProjects() });
    return;
  }
  if (route === '/projects' && method === 'POST') {
    const body = await readJsonBody(req);
    sendJson(res, 200, hub.upsertProject(body as Parameters<HubService['upsertProject']>[0]));
    return;
  }

  // Teams
  if (route === '/teams' && method === 'GET') {
    const projectSlug = url.searchParams.get('projectSlug') || undefined;
    const status = (url.searchParams.get('status') as 'active' | 'archived' | 'all' | null) || undefined;
    sendJson(res, 200, { teams: hub.listTeams({ projectSlug, status }) });
    return;
  }
  if (route === '/teams' && method === 'POST') {
    const body = await readJsonBody(req);
    sendJson(res, 200, hub.upsertTeam(body as Parameters<HubService['upsertTeam']>[0]));
    return;
  }
  if (route === '/teams/detail' && method === 'GET') {
    const slug = url.searchParams.get('slug') || '';
    if (!slug) throw new HubError(400, 'MISSING_SLUG', 'Query param slug is required');
    sendJson(res, 200, hub.getTeamDetail(slug));
    return;
  }

  // Members & Roles
  if (route === '/members/upsert' && method === 'POST') {
    const body = await readJsonBody(req);
    sendJson(res, 200, hub.upsertMember(body as Parameters<HubService['upsertMember']>[0]));
    return;
  }
  if (route === '/members/rotate' && method === 'POST') {
    const body = await readJsonBody(req);
    sendJson(res, 200, hub.rotateMember(body as Parameters<HubService['rotateMember']>[0]));
    return;
  }
  if (route === '/members/retire' && method === 'POST') {
    const body = await readJsonBody(req);
    sendJson(
      res,
      200,
      hub.retireRole(String(body.teamSlug || ''), String(body.roleKey || ''), body.actor as Actor | undefined),
    );
    return;
  }
  if (route === '/members/history' && method === 'GET') {
    const teamSlug = url.searchParams.get('teamSlug') || '';
    const roleKey = url.searchParams.get('roleKey') || undefined;
    sendJson(res, 200, { history: hub.getBindingHistory(teamSlug, roleKey) });
    return;
  }
  if (route === '/roles/restructure' && method === 'POST') {
    const body = await readJsonBody(req);
    sendJson(res, 200, hub.restructureRoles(body as Parameters<HubService['restructureRoles']>[0]));
    return;
  }

  // Docs & Rule Acks
  if (route === '/docs' && method === 'GET') {
    const scope = (url.searchParams.get('scope') as DocScope | null) || undefined;
    const scopeKey = url.searchParams.get('scopeKey') || undefined;
    const kind = (url.searchParams.get('kind') as DocKind | null) || undefined;
    sendJson(res, 200, { docs: hub.listDocs({ scope, scopeKey, kind }) });
    return;
  }
  if (route === '/docs/read' && method === 'GET') {
    const resDoc = hub.getDoc(
      {
        uri: url.searchParams.get('uri') || undefined,
        docId: url.searchParams.get('docId') || undefined,
        scope: (url.searchParams.get('scope') as DocScope | null) || undefined,
        scopeKey: url.searchParams.get('scopeKey') || undefined,
        docKey: url.searchParams.get('docKey') || undefined,
        inheritGlobal: url.searchParams.get('inheritGlobal') !== 'false',
      },
      {
        full: url.searchParams.get('full') === 'true',
        outlineOnly: url.searchParams.get('outlineOnly') === 'true',
        startLine: url.searchParams.get('startLine') ? Number(url.searchParams.get('startLine')) : undefined,
        endLine: url.searchParams.get('endLine') ? Number(url.searchParams.get('endLine')) : undefined,
        section: url.searchParams.get('section') || undefined,
        query: url.searchParams.get('query') || undefined,
      },
    );
    sendJson(res, 200, resDoc);
    return;
  }
  if (route === '/docs/raw' && method === 'GET') {
    const { doc } = hub.getDocRawContent({
      uri: url.searchParams.get('uri') || undefined,
      docId: url.searchParams.get('docId') || undefined,
    });
    sendJson(res, 200, { doc });
    return;
  }
  if (route === '/docs/versions' && method === 'GET') {
    const docId = url.searchParams.get('docId') || '';
    sendJson(res, 200, { versions: hub.getDocVersions(docId) });
    return;
  }
  if (route === '/docs/put' && method === 'POST') {
    const body = await readJsonBody(req);
    sendJson(res, 200, hub.putDoc(body as Parameters<HubService['putDoc']>[0]));
    return;
  }
  if (route === '/rules/ack' && method === 'POST') {
    const body = await readJsonBody(req);
    sendJson(res, 200, hub.ackRule(body as Parameters<HubService['ackRule']>[0]));
    return;
  }

  // Handoffs
  if (route === '/handoffs' && method === 'GET') {
    const statusRaw = url.searchParams.get('status');
    const status = statusRaw
      ? (statusRaw.split(',').filter(Boolean) as HandoffStatus[])
      : undefined;
    sendJson(res, 200, {
      handoffs: hub.listHandoffs({
        teamSlug: url.searchParams.get('teamSlug') || undefined,
        projectSlug: url.searchParams.get('projectSlug') || undefined,
        fromRoleKey: url.searchParams.get('fromRoleKey') || undefined,
        toRoleKey: url.searchParams.get('toRoleKey') || undefined,
        chainId: url.searchParams.get('chainId') || undefined,
        type: (url.searchParams.get('type') as HandoffType | null) || undefined,
        status,
        since: url.searchParams.get('since') || undefined,
        until: url.searchParams.get('until') || undefined,
        limit: url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : undefined,
      }),
    });
    return;
  }
  if (route === '/handoffs' && method === 'POST') {
    const body = await readJsonBody(req);
    sendJson(res, 201, hub.createHandoff(body as Parameters<HubService['createHandoff']>[0]));
    return;
  }

  const handoffRawMatch = /^\/handoffs\/([^/]+)\/raw$/.exec(route);
  if (handoffRawMatch && handoffRawMatch[1] && method === 'GET') {
    sendJson(res, 200, { handoff: hub.getHandoffRaw(decodeURIComponent(handoffRawMatch[1])) });
    return;
  }

  const handoffMatch = /^\/handoffs\/([^/]+)$/.exec(route);
  if (handoffMatch && handoffMatch[1]) {
    const hId = decodeURIComponent(handoffMatch[1]);
    if (method === 'GET') {
      const resH = hub.getHandoff(hId, {
        includeChain: url.searchParams.get('includeChain') === 'true',
        full: url.searchParams.get('full') === 'true',
        outlineOnly: url.searchParams.get('outlineOnly') === 'true',
        startLine: url.searchParams.get('startLine') ? Number(url.searchParams.get('startLine')) : undefined,
        endLine: url.searchParams.get('endLine') ? Number(url.searchParams.get('endLine')) : undefined,
        section: url.searchParams.get('section') || undefined,
        query: url.searchParams.get('query') || undefined,
      });
      const assetsWithLinks = resH.assets.map((a) => {
        const dl = hub.createSignedTransferToken({ action: 'download', assetId: a.id }, 300);
        return { ...a, downloadUrl: `${baseUrl}/dl/${dl.token}`, downloadExpiresAt: dl.expiresAt };
      });
      sendJson(res, 200, { ...resH, assets: assetsWithLinks });
      return;
    }
    if (method === 'PATCH') {
      const body = await readJsonBody(req);
      sendJson(
        res,
        200,
        hub.updateHandoff({
          ...(body as Omit<Parameters<HubService['updateHandoff']>[0], 'id'>),
          id: hId,
        }),
      );
      return;
    }
  }

  // Board & File Claims
  if (route === '/board' && method === 'GET') {
    const teamSlug = url.searchParams.get('teamSlug') || '';
    if (!teamSlug) throw new HubError(400, 'MISSING_TEAM', 'teamSlug is required');
    sendJson(res, 200, hub.getBoard(teamSlug));
    return;
  }
  if (route === '/board/item' && method === 'POST') {
    const body = await readJsonBody(req);
    sendJson(res, 200, hub.upsertBoardItem(body as Parameters<HubService['upsertBoardItem']>[0]));
    return;
  }
  if (route === '/board/claim' && method === 'POST') {
    const body = await readJsonBody(req);
    sendJson(res, 200, hub.claimFile(body as Parameters<HubService['claimFile']>[0]));
    return;
  }
  if (route === '/board/release' && method === 'POST') {
    const body = await readJsonBody(req);
    sendJson(res, 200, hub.releaseFile(body as Parameters<HubService['releaseFile']>[0]));
    return;
  }

  // Branch Leases
  if (route === '/leases' && method === 'GET') {
    sendJson(res, 200, { leases: hub.listBranchLeases(url.searchParams.get('projectSlug') || undefined) });
    return;
  }
  if (route === '/leases/acquire' && method === 'POST') {
    const body = await readJsonBody(req);
    sendJson(res, 200, hub.acquireBranchLease(body as Parameters<HubService['acquireBranchLease']>[0]));
    return;
  }
  if (route === '/leases/release' && method === 'POST') {
    const body = await readJsonBody(req);
    sendJson(res, 200, hub.releaseBranchLease(String(body.projectSlug || ''), String(body.branch || '')));
    return;
  }

  // Assets
  if (route === '/assets' && method === 'GET') {
    sendJson(res, 200, {
      assets: hub.listAssets({
        handoffId: url.searchParams.get('handoffId') || undefined,
        docId: url.searchParams.get('docId') || undefined,
        projectSlug: url.searchParams.get('projectSlug') || undefined,
        teamSlug: url.searchParams.get('teamSlug') || undefined,
      }),
    });
    return;
  }
  if (route === '/assets' && method === 'POST') {
    const filename =
      decodeHeaderValue(req.headers['x-filename']) ||
      url.searchParams.get('filename') ||
      'attachment.bin';
    const summary =
      decodeHeaderValue(req.headers['x-summary']) ||
      url.searchParams.get('summary') ||
      '';
    const handoffId =
      decodeHeaderValue(req.headers['x-handoff-id']) ||
      url.searchParams.get('handoffId') ||
      undefined;
    const docId =
      decodeHeaderValue(req.headers['x-doc-id']) ||
      url.searchParams.get('docId') ||
      undefined;
    const projectSlug =
      decodeHeaderValue(req.headers['x-project-slug']) ||
      url.searchParams.get('projectSlug') ||
      undefined;
    const teamSlug =
      decodeHeaderValue(req.headers['x-team-slug']) ||
      url.searchParams.get('teamSlug') ||
      undefined;
    const actorRole = decodeHeaderValue(req.headers['x-actor-role']);
    const actorThreadId = decodeHeaderValue(req.headers['x-actor-thread-id']);
    const mimeType =
      (req.headers['content-type'] as string | undefined)?.split(';')[0]?.trim() ||
      inferMimeType(filename);

    const asset = await hub.createAssetFromStream(req, {
      filename,
      mimeType,
      summary,
      projectSlug,
      teamSlug,
      handoffId,
      docId,
      actor: actorRole ? { roleKey: actorRole, threadId: actorThreadId } : undefined,
    });
    const dl = hub.createSignedTransferToken({ action: 'download', assetId: asset.id }, 300);
    sendJson(res, 201, {
      asset,
      downloadUrl: `${baseUrl}/dl/${dl.token}`,
      downloadExpiresAt: dl.expiresAt,
    });
    return;
  }
  if (route === '/assets/upload-url' && method === 'POST') {
    const body = await readJsonBody(req);
    const signed = hub.createSignedTransferToken(
      {
        action: 'upload',
        handoffId: body.handoffId as string | undefined,
        docId: body.docId as string | undefined,
        projectSlug: body.projectSlug as string | undefined,
        teamSlug: body.teamSlug as string | undefined,
      },
      typeof body.ttlSeconds === 'number' ? body.ttlSeconds : 300,
    );
    sendJson(res, 200, { uploadUrl: `${baseUrl}/ul/${signed.token}`, expiresAt: signed.expiresAt });
    return;
  }

  const assetPreviewMatch = /^\/assets\/([^/]+)\/preview$/.exec(route);
  if (assetPreviewMatch && assetPreviewMatch[1] && method === 'GET') {
    const aId = decodeURIComponent(assetPreviewMatch[1]);
    const previewRes = hub.previewAsset(aId, {
      maxLines: url.searchParams.get('maxLines') ? Number(url.searchParams.get('maxLines')) : undefined,
      query: url.searchParams.get('query') || undefined,
    });
    const dl = hub.createSignedTransferToken({ action: 'download', assetId: previewRes.asset.id }, 300);
    sendJson(res, 200, {
      ...previewRes,
      downloadUrl: `${baseUrl}/dl/${dl.token}`,
      downloadExpiresAt: dl.expiresAt,
    });
    return;
  }

  const assetDownloadMatch = /^\/assets\/([^/]+)\/download$/.exec(route);
  if (assetDownloadMatch && assetDownloadMatch[1] && method === 'GET') {
    const aId = decodeURIComponent(assetDownloadMatch[1]);
    const asset = hub.getAsset(aId);
    if (!asset || !hub.blobs.exists(asset.sha256)) {
      throw new HubError(404, 'ASSET_NOT_FOUND', `Asset not found: ${aId}`);
    }
    res.writeHead(200, {
      'Content-Type': asset.mimeType,
      'Content-Length': asset.sizeBytes,
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(asset.filename)}`,
    });
    hub.blobs.createReadStream(asset.sha256).pipe(res);
    return;
  }

  const assetMatch = /^\/assets\/([^/]+)$/.exec(route);
  if (assetMatch && assetMatch[1] && method === 'GET') {
    const asset = hub.getAsset(decodeURIComponent(assetMatch[1]));
    if (!asset) throw new HubError(404, 'ASSET_NOT_FOUND', 'Asset not found');
    const dl = hub.createSignedTransferToken({ action: 'download', assetId: asset.id }, 300);
    sendJson(res, 200, {
      asset,
      downloadUrl: `${baseUrl}/dl/${dl.token}`,
      downloadExpiresAt: dl.expiresAt,
    });
    return;
  }

  // Search & Timeline
  if (route === '/search' && method === 'GET') {
    const query = url.searchParams.get('q') || url.searchParams.get('query') || '';
    sendJson(res, 200, {
      results: hub.search({
        query,
        projectSlug: url.searchParams.get('projectSlug') || undefined,
        teamSlug: url.searchParams.get('teamSlug') || undefined,
        entityType: (url.searchParams.get('entityType') as 'doc' | 'handoff' | 'all' | null) || undefined,
        limit: url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : undefined,
      }),
    });
    return;
  }
  if (route === '/timeline' && method === 'GET') {
    const projectsRaw = url.searchParams.get('projectSlugs');
    sendJson(
      res,
      200,
      hub.queryTimeline({
        from: url.searchParams.get('from') || undefined,
        until: url.searchParams.get('until') || undefined,
        projectSlugs: projectsRaw ? projectsRaw.split(',').filter(Boolean) : undefined,
        teamSlug: url.searchParams.get('teamSlug') || undefined,
        includeOpen: url.searchParams.get('includeOpen') !== 'false',
      }),
    );
    return;
  }

  sendJson(res, 404, { error: 'NOT_FOUND', message: `Unknown API route: ${method} ${pathname}` });
}

function serveStaticFile(publicDir: string, pathname: string, res: http.ServerResponse): void {
  const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const resolved = path.resolve(publicDir, relPath);
  if (!resolved.startsWith(path.resolve(publicDir))) {
    sendJson(res, 403, { error: 'FORBIDDEN', message: 'Invalid static path' });
    return;
  }
  const target = fs.existsSync(resolved) && fs.statSync(resolved).isFile()
    ? resolved
    : path.join(publicDir, 'index.html');
  if (!fs.existsSync(target)) {
    sendJson(res, 404, { error: 'UI_NOT_FOUND', message: 'Web UI assets not found' });
    return;
  }
  const content = fs.readFileSync(target);
  res.writeHead(200, {
    'Content-Type': inferMimeType(target),
    'Content-Length': content.length,
    'Cache-Control': target.endsWith('.html') ? 'no-cache' : 'public, max-age=300',
  });
  res.end(content);
}
