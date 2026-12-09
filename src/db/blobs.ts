import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { ensureDir } from '../config.js';

export interface StoredBlob {
  sha256: string;
  sizeBytes: number;
  blobPath: string;
}

export class BlobStore {
  readonly rootDir: string;

  constructor(rootDir: string) {
    this.rootDir = path.resolve(rootDir);
    ensureDir(this.rootDir);
  }

  getBlobPath(sha256: string): string {
    const clean = sha256.toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(clean)) {
      throw new Error(`Invalid blob sha256: ${sha256}`);
    }
    return path.join(this.rootDir, clean.slice(0, 2), clean);
  }

  saveBuffer(buffer: Buffer): StoredBlob {
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    const targetPath = this.getBlobPath(sha256);
    ensureDir(path.dirname(targetPath));
    if (!fs.existsSync(targetPath)) {
      const tmpPath = `${targetPath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
      fs.writeFileSync(tmpPath, buffer);
      fs.renameSync(tmpPath, targetPath);
    }
    return { sha256, sizeBytes: buffer.length, blobPath: targetPath };
  }

  async saveStream(stream: Readable, maxBytes: number): Promise<StoredBlob> {
    const tmpName = `upload-${crypto.randomBytes(12).toString('hex')}.tmp`;
    const tmpPath = path.join(this.rootDir, tmpName);
    ensureDir(this.rootDir);

    const hash = crypto.createHash('sha256');
    let sizeBytes = 0;
    const out = fs.createWriteStream(tmpPath);

    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const fail = (err: Error) => {
          if (settled) return;
          settled = true;
          out.destroy();
          stream.destroy();
          reject(err);
        };
        stream.on('data', (chunk: Buffer | string) => {
          const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
          sizeBytes += buf.length;
          if (sizeBytes > maxBytes) {
            fail(new Error(`Upload exceeds maximum allowed size (${maxBytes} bytes)`));
            return;
          }
          hash.update(buf);
          if (!out.write(buf)) {
            stream.pause();
            out.once('drain', () => stream.resume());
          }
        });
        stream.on('error', fail);
        out.on('error', fail);
        stream.on('end', () => {
          out.end();
        });
        out.on('finish', () => {
          if (!settled) {
            settled = true;
            resolve();
          }
        });
      });

      const sha256 = hash.digest('hex');
      const targetPath = this.getBlobPath(sha256);
      ensureDir(path.dirname(targetPath));
      if (!fs.existsSync(targetPath)) {
        fs.renameSync(tmpPath, targetPath);
      } else {
        fs.unlinkSync(tmpPath);
      }
      return { sha256, sizeBytes, blobPath: targetPath };
    } catch (err) {
      if (fs.existsSync(tmpPath)) {
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          // ignore cleanup failure
        }
      }
      throw err;
    }
  }

  exists(sha256: string): boolean {
    return fs.existsSync(this.getBlobPath(sha256));
  }

  createReadStream(sha256: string): fs.ReadStream {
    return fs.createReadStream(this.getBlobPath(sha256));
  }

  readPrefix(sha256: string, maxBytes: number): { buffer: Buffer; totalBytes: number; truncated: boolean } {
    const filePath = this.getBlobPath(sha256);
    const stat = fs.statSync(filePath);
    const toRead = Math.min(stat.size, maxBytes);
    const buf = Buffer.alloc(toRead);
    const fd = fs.openSync(filePath, 'r');
    try {
      fs.readSync(fd, buf, 0, toRead, 0);
    } finally {
      fs.closeSync(fd);
    }
    return {
      buffer: buf,
      totalBytes: stat.size,
      truncated: stat.size > toRead,
    };
  }
}
