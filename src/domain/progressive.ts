export const LARGE_DOC_BYTE_THRESHOLD = 16 * 1024;
export const LARGE_DOC_LINE_THRESHOLD = 350;

export interface HeadingOutlineItem {
  level: number;
  title: string;
  startLine: number;
  endLine: number;
}

export interface ProgressiveReadOptions {
  full?: boolean;
  outlineOnly?: boolean;
  startLine?: number;
  endLine?: number;
  section?: string;
  query?: string;
  maxLines?: number;
}

export interface ProgressiveReadResult {
  mode: 'full' | 'outline' | 'lines' | 'section' | 'search';
  truncated: boolean;
  sizeBytes: number;
  lineCount: number;
  outline: HeadingOutlineItem[];
  content?: string;
  range?: { startLine: number; endLine: number };
  matches?: Array<{ lineNumber: number; line: string; context: string }>;
  hint?: string;
}

export function extractMarkdownOutline(text: string): HeadingOutlineItem[] {
  const lines = text.split(/\r?\n/);
  const items: HeadingOutlineItem[] = [];
  let inFence = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (/^\s*(`{3,}|~{3,})/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
    if (match && match[1] && match[2]) {
      items.push({
        level: match[1].length,
        title: match[2].trim(),
        startLine: i + 1,
        endLine: lines.length,
      });
    }
  }

  for (let i = 0; i < items.length; i++) {
    const cur = items[i]!;
    let end = lines.length;
    for (let j = i + 1; j < items.length; j++) {
      const next = items[j]!;
      if (next.level <= cur.level) {
        end = next.startLine - 1;
        break;
      }
    }
    cur.endLine = end;
  }

  return items;
}

export function readMarkdownProgressive(
  text: string,
  opts: ProgressiveReadOptions = {},
): ProgressiveReadResult {
  const sizeBytes = Buffer.byteLength(text, 'utf8');
  const lines = text === '' ? [] : text.split(/\r?\n/);
  const lineCount = lines.length;
  const outline = extractMarkdownOutline(text);
  const maxLines = Math.min(Math.max(opts.maxLines ?? 250, 10), 1000);

  if (opts.query && opts.query.trim() !== '') {
    const needle = opts.query.trim().toLowerCase();
    const matches: Array<{ lineNumber: number; line: string; context: string }> = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? '';
      if (line.toLowerCase().includes(needle)) {
        const from = Math.max(0, i - 1);
        const to = Math.min(lines.length - 1, i + 1);
        const ctx = lines
          .slice(from, to + 1)
          .map((l, idx) => `${from + idx + 1}: ${l}`)
          .join('\n');
        matches.push({ lineNumber: i + 1, line, context: ctx });
        if (matches.length >= 40) break;
      }
    }
    return {
      mode: 'search',
      truncated: matches.length >= 40,
      sizeBytes,
      lineCount,
      outline,
      matches,
      hint: matches.length === 0 ? `未在文档中命中 "${opts.query}"` : undefined,
    };
  }

  if (opts.section && opts.section.trim() !== '') {
    const wanted = opts.section.trim().replace(/^#+\s*/, '').toLowerCase();
    const target =
      outline.find((h) => h.title.toLowerCase() === wanted) ??
      outline.find((h) => h.title.toLowerCase().includes(wanted));
    if (!target) {
      return {
        mode: 'outline',
        truncated: true,
        sizeBytes,
        lineCount,
        outline,
        hint: `未找到章节 "${opts.section}"，请从 outline 中选择标题或按 startLine/endLine 读取。`,
      };
    }
    const endLine = Math.min(target.endLine, target.startLine + maxLines - 1);
    const slice = lines.slice(target.startLine - 1, endLine).join('\n');
    const truncated = endLine < target.endLine;
    return {
      mode: 'section',
      truncated,
      sizeBytes,
      lineCount,
      outline,
      content: slice,
      range: { startLine: target.startLine, endLine },
      hint: truncated
        ? `章节 "${target.title}" 较长，仅展示 L${target.startLine}-L${endLine}（共至 L${target.endLine}），可用 startLine=${endLine + 1} 继续读取。`
        : undefined,
    };
  }

  if (opts.startLine !== undefined || opts.endLine !== undefined) {
    const start = Math.max(1, opts.startLine ?? 1);
    const requestedEnd = opts.endLine ?? start + maxLines - 1;
    const end = Math.min(lineCount, Math.max(start, Math.min(requestedEnd, start + maxLines - 1)));
    const slice = lines.slice(start - 1, end).join('\n');
    return {
      mode: 'lines',
      truncated: end < lineCount,
      sizeBytes,
      lineCount,
      outline,
      content: slice,
      range: { startLine: start, endLine: end },
      hint:
        end < lineCount
          ? `当前返回 L${start}-L${end}（总 ${lineCount} 行），可用 startLine=${end + 1} 续读。`
          : undefined,
    };
  }

  const isLarge = sizeBytes > LARGE_DOC_BYTE_THRESHOLD || lineCount > LARGE_DOC_LINE_THRESHOLD;
  if (opts.outlineOnly || (isLarge && !opts.full)) {
    const previewEnd = Math.min(lineCount, 60);
    return {
      mode: 'outline',
      truncated: true,
      sizeBytes,
      lineCount,
      outline,
      content: lines.slice(0, previewEnd).join('\n'),
      range: { startLine: 1, endLine: previewEnd },
      hint: `文档较大（${sizeBytes} 字节，${lineCount} 行），已启用防爆保护仅返回大纲与前 ${previewEnd} 行。请按 section / startLine+endLine / query 渐进读取，或显式传 full=true。`,
    };
  }

  return {
    mode: 'full',
    truncated: false,
    sizeBytes,
    lineCount,
    outline,
    content: text,
    range: { startLine: 1, endLine: lineCount },
  };
}

export interface AssetPreviewResult {
  kind: 'csv' | 'json' | 'text' | 'binary';
  totalBytes: number;
  sampledBytes: number;
  truncated: boolean;
  encoding?: string;
  csv?: {
    headers: string[];
    sampledRowCount: number;
    estimatedTotalLines: number;
    sampleRows: string[][];
  };
  json?: {
    topLevelType: string;
    topLevelKeys?: string[];
    arrayLength?: number;
    sample: string;
  };
  lines?: string[];
  matches?: Array<{ lineNumber: number; line: string }>;
  hint?: string;
}

export function isLikelyTextMime(mimeType: string, filename: string): boolean {
  const lower = mimeType.toLowerCase();
  if (
    lower.startsWith('text/') ||
    lower.includes('json') ||
    lower.includes('xml') ||
    lower.includes('csv') ||
    lower.includes('javascript') ||
    lower.includes('typescript') ||
    lower.includes('yaml') ||
    lower.includes('sql')
  ) {
    return true;
  }
  return /\.(md|txt|csv|tsv|json|jsonl|ndjson|log|yaml|yml|xml|sql|ts|js|py|sh|ps1|ini|conf|env|html|css)$/i.test(
    filename,
  );
}

function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

export function previewAssetSample(
  sampleBuf: Buffer,
  totalBytes: number,
  truncated: boolean,
  mimeType: string,
  filename: string,
  opts: { maxLines?: number; query?: string } = {},
): AssetPreviewResult {
  const maxLines = Math.min(Math.max(opts.maxLines ?? 30, 5), 200);
  if (!isLikelyTextMime(mimeType, filename)) {
    return {
      kind: 'binary',
      totalBytes,
      sampledBytes: sampleBuf.length,
      truncated,
      hint: `二进制附件（${mimeType}，${totalBytes} 字节），请使用下载链接或 teamhub fetch 拉取到本地查看/处理。`,
    };
  }

  const text = sampleBuf.toString('utf8');
  const lines = text.split(/\r?\n/);

  if (opts.query && opts.query.trim() !== '') {
    const needle = opts.query.trim().toLowerCase();
    const matches: Array<{ lineNumber: number; line: string }> = [];
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i] ?? '';
      if (l.toLowerCase().includes(needle)) {
        matches.push({ lineNumber: i + 1, line: l.slice(0, 500) });
        if (matches.length >= 40) break;
      }
    }
    return {
      kind: 'text',
      totalBytes,
      sampledBytes: sampleBuf.length,
      truncated,
      encoding: 'utf-8',
      matches,
      hint: truncated ? `仅在前 ${sampleBuf.length} 字节样本内搜索；完整分析请 fetch 到本地。` : undefined,
    };
  }

  if (/\.csv$/i.test(filename) || mimeType.toLowerCase().includes('csv')) {
    const nonEmpty = lines.filter((l) => l.trim().length > 0);
    const headers = nonEmpty.length > 0 ? parseCsvLine(nonEmpty[0]!) : [];
    const sampleRows = nonEmpty.slice(1, 1 + Math.min(maxLines, 20)).map(parseCsvLine);
    const avgBytesPerLine =
      nonEmpty.length > 1 ? Math.max(1, sampleBuf.length / nonEmpty.length) : sampleBuf.length || 1;
    const estimatedTotalLines = truncated ? Math.round(totalBytes / avgBytesPerLine) : nonEmpty.length;
    return {
      kind: 'csv',
      totalBytes,
      sampledBytes: sampleBuf.length,
      truncated,
      encoding: 'utf-8',
      csv: {
        headers,
        sampledRowCount: Math.max(0, nonEmpty.length - 1),
        estimatedTotalLines,
        sampleRows,
      },
      hint: truncated
        ? `大 CSV 仅抽样前 ${sampleBuf.length} 字节（约 ${estimatedTotalLines} 行），深度统计请使用 teamhub fetch 或签名 URL 拉到本地用 Python/Node 分析。`
        : undefined,
    };
  }

  if (/\.json$/i.test(filename) || mimeType.toLowerCase() === 'application/json') {
    if (!truncated) {
      try {
        const parsed = JSON.parse(text) as unknown;
        if (Array.isArray(parsed)) {
          return {
            kind: 'json',
            totalBytes,
            sampledBytes: sampleBuf.length,
            truncated: false,
            encoding: 'utf-8',
            json: {
              topLevelType: 'array',
              arrayLength: parsed.length,
              sample: JSON.stringify(parsed.slice(0, 5), null, 2).slice(0, 3000),
            },
          };
        }
        if (parsed && typeof parsed === 'object') {
          const keys = Object.keys(parsed as Record<string, unknown>);
          return {
            kind: 'json',
            totalBytes,
            sampledBytes: sampleBuf.length,
            truncated: false,
            encoding: 'utf-8',
            json: {
              topLevelType: 'object',
              topLevelKeys: keys.slice(0, 50),
              sample: JSON.stringify(parsed, null, 2).slice(0, 3000),
            },
          };
        }
      } catch {
        // fall through to plain text preview
      }
    }
  }

  return {
    kind: 'text',
    totalBytes,
    sampledBytes: sampleBuf.length,
    truncated,
    encoding: 'utf-8',
    lines: lines.slice(0, maxLines).map((l) => l.slice(0, 1000)),
    hint: truncated
      ? `大文本仅预览前 ${Math.min(maxLines, lines.length)} 行（总 ${totalBytes} 字节），完整分析请拉取到本地缓存。`
      : undefined,
  };
}
