import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ensureDir, getCacheDir } from '../config.js';
import { inferMimeType } from '../domain/hub-service.js';
import { HubError, parseHubUri, type AssetRecord, type DocRecord, type HandoffRecord } from '../types.js';

export class HubApiClient {
  readonly baseUrl: string;
  readonly token: string;
  readonly profileName: string;
  readonly homeDir?: string;

  constructor(opts: { baseUrl: string; token: string; profileName?: string; homeDir?: string }) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.token = opts.token;
    this.profileName = opts.profileName || 'default';
    this.homeDir = opts.homeDir;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      Authorization: `Bearer ${this.token}`,
      ...extra,
    };
  }

  async requestJson<T = unknown>(
    method: string,
    apiPath: string,
    body?: unknown,
  ): Promise<T> {
    const res = await fetch(`${this.baseUrl}${apiPath}`, {
      method,
      headers: this.headers(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let parsed: unknown = {};
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { message: text };
      }
    }
    if (!res.ok) {
      const errObj = parsed as { error?: string; message?: string; details?: Record<string, unknown> };
      throw new HubError(
        res.status,
        errObj.error || `HTTP_${res.status}`,
        errObj.message || `Request failed: ${method} ${apiPath} (${res.status})`,
        errObj.details,
      );
    }
    return parsed as T;
  }

  async uploadFile(
    localFilePath: string,
    meta: {
      filename?: string;
      summary?: string;
      handoffId?: string;
      docId?: string;
      projectSlug?: string;
      teamSlug?: string;
      actorRole?: string;
      actorThreadId?: string;
    } = {},
  ): Promise<{ asset: AssetRecord; downloadUrl: string; downloadExpiresAt: string }> {
    const absPath = path.resolve(localFilePath);
    if (!fs.existsSync(absPath)) {
      throw new HubError(404, 'LOCAL_FILE_NOT_FOUND', `Local file not found: ${absPath}`);
    }
    const filename = meta.filename || path.basename(absPath);
    const mimeType = inferMimeType(filename);
    const stat = fs.statSync(absPath);
    const stream = fs.createReadStream(absPath);
    const webStream = Readable.toWeb(stream) as unknown as NonNullable<RequestInit['body']>;

    const hdrs: Record<string, string> = this.headers({
      'Content-Type': mimeType,
      'Content-Length': String(stat.size),
      'X-Filename': encodeURIComponent(filename),
    });
    if (meta.summary) hdrs['X-Summary'] = encodeURIComponent(meta.summary);
    if (meta.handoffId) hdrs['X-Handoff-Id'] = encodeURIComponent(meta.handoffId);
    if (meta.docId) hdrs['X-Doc-Id'] = encodeURIComponent(meta.docId);
    if (meta.projectSlug) hdrs['X-Project-Slug'] = encodeURIComponent(meta.projectSlug);
    if (meta.teamSlug) hdrs['X-Team-Slug'] = encodeURIComponent(meta.teamSlug);
    if (meta.actorRole) hdrs['X-Actor-Role'] = encodeURIComponent(meta.actorRole);
    if (meta.actorThreadId) hdrs['X-Actor-Thread-Id'] = encodeURIComponent(meta.actorThreadId);

    const res = await fetch(`${this.baseUrl}/api/v1/assets`, {
      method: 'POST',
      headers: hdrs,
      body: webStream,
      duplex: 'half',
    });
    const text = await res.text();
    const parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    if (!res.ok) {
      throw new HubError(
        res.status,
        String(parsed.error || 'UPLOAD_FAILED'),
        String(parsed.message || `Upload failed (${res.status})`),
      );
    }
    return parsed as { asset: AssetRecord; downloadUrl: string; downloadExpiresAt: string };
  }

  async fetchToLocal(
    ref: string,
    opts: { outPath?: string } = {},
  ): Promise<{ localPath: string; kind: 'asset' | 'handoff' | 'doc'; sizeBytes: number; uri: string }> {
    const parsed = parseHubUri(ref);
    if (!parsed) {
      throw new HubError(400, 'INVALID_REF', `Unsupported hub reference: ${ref}`);
    }

    const cacheDir = getCacheDir(this.profileName, this.homeDir);
    ensureDir(cacheDir);

    if (parsed.kind === 'asset') {
      const metaRes = await this.requestJson<{ asset: AssetRecord }>('GET', `/api/v1/assets/${encodeURIComponent(parsed.id)}`);
      const safeName = `${metaRes.asset.id}_${metaRes.asset.filename}`;
      const targetPath = opts.outPath ? path.resolve(opts.outPath) : path.join(cacheDir, safeName);
      ensureDir(path.dirname(targetPath));

      const dlRes = await fetch(`${this.baseUrl}/api/v1/assets/${encodeURIComponent(parsed.id)}/download`, {
        headers: this.headers(),
      });
      if (!dlRes.ok || !dlRes.body) {
        throw new HubError(dlRes.status, 'DOWNLOAD_FAILED', `Failed to download asset ${parsed.id}`);
      }
      const nodeStream = Readable.fromWeb(dlRes.body as unknown as import('node:stream/web').ReadableStream);
      await pipeline(nodeStream, fs.createWriteStream(targetPath));
      const stat = fs.statSync(targetPath);
      return { localPath: targetPath, kind: 'asset', sizeBytes: stat.size, uri: metaRes.asset.uri };
    }

    if (parsed.kind === 'handoff') {
      const res = await this.requestJson<{ handoff: HandoffRecord }>(
        'GET',
        `/api/v1/handoffs/${encodeURIComponent(parsed.id)}/raw`,
      );
      const h = res.handoff;
      const targetPath = opts.outPath ? path.resolve(opts.outPath) : path.join(cacheDir, `${h.id}.md`);
      ensureDir(path.dirname(targetPath));
      const header = [
        `---`,
        `id: ${h.id}`,
        `uri: ${h.uri}`,
        `type: ${h.type}`,
        `status: ${h.status}`,
        `from: ${h.fromTeamSlug || 'guest'}/${h.fromRoleKey}`,
        `to: ${h.toTeamSlug}/${h.toRoleKey}`,
        `createdAt: ${h.createdAt}`,
        `---`,
        ``,
      ].join('\n');
      const fullText = `${header}${h.body}\n`;
      fs.writeFileSync(targetPath, fullText, 'utf8');
      return { localPath: targetPath, kind: 'handoff', sizeBytes: Buffer.byteLength(fullText, 'utf8'), uri: h.uri };
    }

    if (parsed.kind === 'doc') {
      const res = await this.requestJson<{ doc: DocRecord }>(
        'GET',
        `/api/v1/docs/raw?uri=${encodeURIComponent(ref)}`,
      );
      const safeFile = `${res.doc.scope}_${res.doc.scopeKey}_${res.doc.docKey}`.replace(/[^\w.-]+/g, '_') + '.md';
      const targetPath = opts.outPath ? path.resolve(opts.outPath) : path.join(cacheDir, safeFile);
      ensureDir(path.dirname(targetPath));
      fs.writeFileSync(targetPath, res.doc.content, 'utf8');
      return {
        localPath: targetPath,
        kind: 'doc',
        sizeBytes: Buffer.byteLength(res.doc.content, 'utf8'),
        uri: res.doc.uri,
      };
    }

    throw new HubError(400, 'UNSUPPORTED_FETCH', `Cannot fetch resource of kind "${parsed.kind}"`);
  }
}
