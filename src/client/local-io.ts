import fs from 'node:fs';
import path from 'node:path';
import { ensureDir } from '../config.js';
import type { DocRecord, HandoffRecord, TeamMode } from '../types.js';
import { HubApiClient } from './api-client.js';

export interface ImportLocalOptions {
  localDir: string;
  projectSlug: string;
  teamSlug: string;
  teamName?: string;
  mode?: TeamMode;
  branch?: string;
  dryRun?: boolean;
}

export interface ImportLocalSummary {
  projectSlug: string;
  teamSlug: string;
  importedDocs: string[];
  importedHandoffs: Array<{ filename: string; id: string }>;
  detectedMembers: Array<{ roleKey: string; threadId: string; threadLink: string }>;
}

function firstHeadingOrName(content: string, fallback: string): string {
  const m = /^#\s+(.+)$/m.exec(content);
  return m && m[1] ? m[1].trim() : fallback;
}

function parseHandoffFilename(filename: string): {
  fromRole: string;
  toRole: string;
  topic: string;
} {
  const base = filename.replace(/\.md$/i, '');
  // Expected: YYYYMMDD-HHMM-<from>-to-<to>-<topic>
  const m = /^\d{8}-\d{4}-([a-zA-Z0-9_]+)-to-([a-zA-Z0-9_]+)-(.+)$/.exec(base);
  if (m && m[1] && m[2] && m[3]) {
    return { fromRole: m[1].toLowerCase(), toRole: m[2].toLowerCase(), topic: m[3] };
  }
  const simple = /^([a-zA-Z0-9_]+)-to-([a-zA-Z0-9_]+)-(.+)$/.exec(base);
  if (simple && simple[1] && simple[2] && simple[3]) {
    return { fromRole: simple[1].toLowerCase(), toRole: simple[2].toLowerCase(), topic: simple[3] };
  }
  return { fromRole: 'lead', toRole: 'assistant', topic: base };
}

function extractMembersFromReadme(readme: string): Array<{
  roleKey: string;
  displayName: string;
  threadId: string;
  threadLink: string;
  environmentId: string;
}> {
  const members: Array<{
    roleKey: string;
    displayName: string;
    threadId: string;
    threadLink: string;
    environmentId: string;
  }> = [];
  const lines = readme.split(/\r?\n/);
  for (const line of lines) {
    if (!line.trim().startsWith('|') || line.includes('---')) continue;
    const linkMatch = /\[([^\]]+)\]\((t3-thread:\/\/v2\/([^/]+)\/([^)]+))\)/.exec(line);
    const idMatch = /`((?:mcp:launch:)?[a-f0-9-]{16,})`/.exec(line);
    if (!linkMatch && !idMatch) continue;

    const lower = line.toLowerCase();
    let roleKey = 'member';
    if (lower.includes('主负责') || lower.includes('lead')) roleKey = 'lead';
    else if (lower.includes('助理') || lower.includes('assistant')) roleKey = 'assistant';
    else if (lower.includes('经理') || lower.includes('manager')) roleKey = 'manager';
    else if (lower.includes('前端') || lower.includes('frontend')) roleKey = 'frontend';
    else if (lower.includes('后端') || lower.includes('backend')) roleKey = 'backend';
    else if (lower.includes('审查') || lower.includes('reviewer')) roleKey = 'reviewer';
    else if (lower.includes('运维') || lower.includes('ops')) roleKey = 'ops';

    const threadId = linkMatch?.[4] || idMatch?.[1] || '';
    const environmentId = linkMatch?.[3] || '';
    const threadLink = linkMatch ? linkMatch[0] : '';
    const displayName = linkMatch?.[1] || roleKey;
    if (threadId && !members.some((m) => m.roleKey === roleKey)) {
      members.push({ roleKey, displayName, threadId, threadLink, environmentId });
    }
  }
  return members;
}

export async function importLocalTeamDocs(
  client: HubApiClient,
  opts: ImportLocalOptions,
): Promise<ImportLocalSummary> {
  const root = path.resolve(opts.localDir);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new Error(`Local team_docs directory not found: ${root}`);
  }

  const summary: ImportLocalSummary = {
    projectSlug: opts.projectSlug,
    teamSlug: opts.teamSlug,
    importedDocs: [],
    importedHandoffs: [],
    detectedMembers: [],
  };

  const readmePath = path.join(root, 'README.md');
  const readmeContent = fs.existsSync(readmePath) ? fs.readFileSync(readmePath, 'utf8') : '';
  const detectedMembers = readmeContent ? extractMembersFromReadme(readmeContent) : [];
  summary.detectedMembers = detectedMembers.map((m) => ({
    roleKey: m.roleKey,
    threadId: m.threadId,
    threadLink: m.threadLink,
  }));

  if (!opts.dryRun) {
    await client.requestJson('POST', '/api/v1/projects', {
      slug: opts.projectSlug,
      name: opts.projectSlug,
      defaultBranch: opts.branch || 'main',
    });
    await client.requestJson('POST', '/api/v1/teams', {
      slug: opts.teamSlug,
      name: opts.teamName || (readmeContent ? firstHeadingOrName(readmeContent, opts.teamSlug) : opts.teamSlug),
      mode: opts.mode || (fs.existsSync(path.join(root, 'board.md')) ? 'full' : 'pair'),
      projectSlugs: [opts.projectSlug],
      defaultBranch: opts.branch || '',
      description: `Imported from ${root}`,
    });
    for (const m of detectedMembers) {
      await client.requestJson('POST', '/api/v1/members/upsert', {
        teamSlug: opts.teamSlug,
        roleKey: m.roleKey,
        displayName: m.displayName,
        seatType: 'permanent',
        binding: {
          environmentId: m.environmentId,
          threadId: m.threadId,
          threadLink: m.threadLink,
          branch: opts.branch || '',
        },
        actor: { roleKey: 'admin', adminOverride: true },
      });
    }
  }

  // Import README.md -> team overview
  if (readmeContent) {
    summary.importedDocs.push('overview');
    if (!opts.dryRun) {
      await client.requestJson('POST', '/api/v1/docs/put', {
        scope: 'team',
        scopeKey: opts.teamSlug,
        kind: 'overview',
        docKey: 'overview',
        title: firstHeadingOrName(readmeContent, '团队总览'),
        summary: '从本地 team_docs/README.md 导入',
        content: readmeContent,
        actor: { roleKey: 'admin', adminOverride: true },
      });
    }
  }

  // Import decisions.md
  const decisionsPath = path.join(root, 'decisions.md');
  if (fs.existsSync(decisionsPath)) {
    const content = fs.readFileSync(decisionsPath, 'utf8');
    summary.importedDocs.push('decisions/main');
    if (!opts.dryRun) {
      await client.requestJson('POST', '/api/v1/docs/put', {
        scope: 'team',
        scopeKey: opts.teamSlug,
        kind: 'decision',
        docKey: 'decisions/main',
        title: firstHeadingOrName(content, '决策记录'),
        summary: '从本地 decisions.md 导入',
        content,
        actor: { roleKey: 'admin', adminOverride: true },
      });
    }
  }

  // Import roles/*.md
  const rolesDir = path.join(root, 'roles');
  if (fs.existsSync(rolesDir) && fs.statSync(rolesDir).isDirectory()) {
    for (const file of fs.readdirSync(rolesDir).filter((f) => f.endsWith('.md')).sort()) {
      const content = fs.readFileSync(path.join(rolesDir, file), 'utf8');
      const stem = file.replace(/\.md$/i, '');
      const docKey = stem === 'common-rules' ? 'rules/common-rules' : `roles/${stem}`;
      const kind = stem === 'common-rules' ? 'rules' : 'role';
      summary.importedDocs.push(docKey);
      if (!opts.dryRun) {
        await client.requestJson('POST', '/api/v1/docs/put', {
          scope: 'team',
          scopeKey: opts.teamSlug,
          kind,
          docKey,
          title: firstHeadingOrName(content, stem),
          summary: `从本地 roles/${file} 导入`,
          content,
          actor: { roleKey: 'admin', adminOverride: true },
        });
      }
    }
  }

  // Import knowledge/*.md -> project-level shared knowledge
  const knowledgeDir = path.join(root, 'knowledge');
  if (fs.existsSync(knowledgeDir) && fs.statSync(knowledgeDir).isDirectory()) {
    for (const file of fs.readdirSync(knowledgeDir).filter((f) => f.endsWith('.md')).sort()) {
      const content = fs.readFileSync(path.join(knowledgeDir, file), 'utf8');
      const stem = file.replace(/\.md$/i, '');
      const docKey = `knowledge/${stem}`;
      summary.importedDocs.push(`project:${docKey}`);
      if (!opts.dryRun) {
        await client.requestJson('POST', '/api/v1/docs/put', {
          scope: 'project',
          scopeKey: opts.projectSlug,
          kind: 'knowledge',
          docKey,
          title: firstHeadingOrName(content, stem),
          summary: `从本地 knowledge/${file} 导入`,
          content,
          actor: { roleKey: 'admin', adminOverride: true },
        });
      }
    }
  }

  // Import handoff/*.md chronologically
  const handoffDir = path.join(root, 'handoff');
  if (fs.existsSync(handoffDir) && fs.statSync(handoffDir).isDirectory()) {
    const files = fs.readdirSync(handoffDir).filter((f) => f.endsWith('.md')).sort();
    for (const file of files) {
      const content = fs.readFileSync(path.join(handoffDir, file), 'utf8');
      const meta = parseHandoffFilename(file);
      const title = firstHeadingOrName(content, meta.topic);
      const handoffType =
        meta.fromRole === 'assistant' || meta.fromRole === 'reviewer' ? '审查结果' : '待审';
      if (opts.dryRun) {
        summary.importedHandoffs.push({ filename: file, id: '(dry-run)' });
      } else {
        const res = await client.requestJson<{ handoff: HandoffRecord }>('POST', '/api/v1/handoffs', {
          type: handoffType,
          fromTeamSlug: opts.teamSlug,
          fromRoleKey: meta.fromRole,
          toTeamSlug: opts.teamSlug,
          toRoleKey: meta.toRole,
          projectSlugs: [opts.projectSlug],
          title,
          summary: `[历史导入] ${title}`,
          body: content,
          refs: [`local-import:${file}`],
          actor: { roleKey: 'admin', adminOverride: true },
        });
        await client.requestJson('PATCH', `/api/v1/handoffs/${encodeURIComponent(res.handoff.id)}`, {
          status: 'closed',
          resolutionNote: `从本地 ${file} 导入的历史单据`,
          actor: { roleKey: 'admin', adminOverride: true },
        });
        summary.importedHandoffs.push({ filename: file, id: res.handoff.id });
      }
    }
  }

  return summary;
}

export async function exportHubToDir(
  client: HubApiClient,
  opts: { outDir: string; projectSlug?: string; teamSlug?: string },
): Promise<{ outDir: string; filesWritten: string[] }> {
  const outRoot = path.resolve(opts.outDir);
  ensureDir(outRoot);
  const filesWritten: string[] = [];

  const writeRel = (relPath: string, content: string) => {
    const full = path.join(outRoot, relPath);
    ensureDir(path.dirname(full));
    fs.writeFileSync(full, content, 'utf8');
    filesWritten.push(relPath);
  };

  // Export docs
  const docsRes = await client.requestJson<{ docs: Array<{ id: string; uri: string; scope: string; scopeKey: string; docKey: string }> }>(
    'GET',
    '/api/v1/docs',
  );
  for (const d of docsRes.docs) {
    if (opts.teamSlug && d.scope === 'team' && d.scopeKey !== opts.teamSlug) continue;
    if (opts.projectSlug && d.scope === 'project' && d.scopeKey !== opts.projectSlug) continue;
    const raw = await client.requestJson<{ doc: DocRecord }>('GET', `/api/v1/docs/raw?docId=${encodeURIComponent(d.id)}`);
    const rel =
      d.scope === 'global'
        ? path.join('global', `${d.docKey}.md`)
        : path.join(d.scope, d.scopeKey, `${d.docKey}.md`);
    writeRel(rel, raw.doc.content);
  }

  // Export handoffs
  const q = new URLSearchParams({ limit: '200' });
  if (opts.teamSlug) q.set('teamSlug', opts.teamSlug);
  if (opts.projectSlug) q.set('projectSlug', opts.projectSlug);
  const hRes = await client.requestJson<{ handoffs: Array<{ id: string }> }>('GET', `/api/v1/handoffs?${q.toString()}`);
  for (const h of hRes.handoffs) {
    const raw = await client.requestJson<{ handoff: HandoffRecord }>('GET', `/api/v1/handoffs/${encodeURIComponent(h.id)}/raw`);
    const item = raw.handoff;
    const frontmatter = [
      '---',
      `id: ${item.id}`,
      `uri: ${item.uri}`,
      `chainId: ${item.chainId}`,
      `round: ${item.round}`,
      `type: ${item.type}`,
      `status: ${item.status}`,
      `from: ${item.fromTeamSlug || 'guest'}/${item.fromRoleKey}`,
      `to: ${item.toTeamSlug}/${item.toRoleKey}`,
      `createdAt: ${item.createdAt}`,
      '---',
      '',
    ].join('\n');
    writeRel(path.join('handoffs', `${item.id}.md`), `${frontmatter}${item.body}\n`);
  }

  return { outDir: outRoot, filesWritten };
}
