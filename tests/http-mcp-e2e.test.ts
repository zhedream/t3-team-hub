import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { HubApiClient } from '../src/client/api-client.js';
import { exportHubToDir, importLocalTeamDocs } from '../src/client/local-io.js';
import { createDirectoryLink, getSkillInstallStatus, installSkill, uninstallSkill } from '../src/client/skill-installer.js';
import { saveConfig } from '../src/config.js';
import { HubService } from '../src/domain/hub-service.js';
import { startDaemon, stopDaemon } from '../src/daemon.js';
import { startHubHttpServer, type RunningHubServer } from '../src/server/http-server.js';

describe('HTTP Server, Remote MCP, Stdio Proxy, Assets & Local Migration E2E', () => {
  let tmpDir: string;
  let hub: HubService;
  let running: RunningHubServer;
  const rwToken = 'th_test_readwrite_token';
  const roToken = 'thr_test_readonly_token';

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 't3-team-hub-e2e-'));
    hub = new HubService({
      dbPath: path.join(tmpDir, 'server', 'teamhub.db'),
      blobsDir: path.join(tmpDir, 'server', 'blobs'),
      signingSecret: 'e2e-signing-secret',
    });
    running = await startHubHttpServer({
      hub,
      host: '127.0.0.1',
      port: 0,
      token: rwToken,
      readonlyToken: roToken,
    });
  });

  afterEach(async () => {
    await running.close();
    hub.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('serves health, Web UI shell, and enforces Bearer auth + readonly token', async () => {
    const health = await fetch(`${running.url}/health`);
    assert.equal(health.status, 200);
    const healthJson = (await health.json()) as { ok: boolean };
    assert.equal(healthJson.ok, true);

    const ui = await fetch(`${running.url}/`);
    assert.equal(ui.status, 200);
    const html = await ui.text();
    assert.match(html, /t3-team-hub/);

    // Missing token -> 401
    const unauth = await fetch(`${running.url}/api/v1/info`);
    assert.equal(unauth.status, 401);

    // Readonly token -> GET ok, POST forbidden
    const roGet = await fetch(`${running.url}/api/v1/info`, {
      headers: { Authorization: `Bearer ${roToken}` },
    });
    assert.equal(roGet.status, 200);
    const roPost = await fetch(`${running.url}/api/v1/projects`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${roToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug: 'blocked-project' }),
    });
    assert.equal(roPost.status, 403);
  });

  it('connects via official Streamable HTTP MCP Client (readwrite + readonly) and signed big-file transfer', async () => {
    const client = new Client({ name: 'test-http-client', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`${running.url}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${rwToken}` } },
    });
    await client.connect(transport);

    const tools = await client.listTools();
    assert.ok(tools.tools.some((t) => t.name === 'handoff_create'));
    assert.ok(tools.tools.some((t) => t.name === 'member_rotate'));
    assert.ok(tools.tools.some((t) => t.name === 'role_restructure'));
    assert.ok(tools.tools.some((t) => t.name === 'asset_inspect'));
    assert.ok(tools.tools.some((t) => t.name === 'timeline_query'));

    // Create project, team, member, and handoff over Remote HTTP MCP
    await client.callTool({ name: 'project_upsert', arguments: { slug: 'acme-web', name: 'Acme Web 平台' } });
    await client.callTool({
      name: 'team_upsert',
      arguments: { slug: 'acme-web/release-a', projectSlugs: ['acme-web'], defaultBranch: 'release-a' },
    });
    await client.callTool({
      name: 'member_upsert',
      arguments: {
        teamSlug: 'acme-web/release-a',
        roleKey: 'lead',
        binding: { environmentId: 'env-1', deviceLabel: '主力机', threadId: 'th-release-a-lead' },
      },
    });

    const hCreate = await client.callTool({
      name: 'handoff_create',
      arguments: {
        type: '待审',
        fromTeamSlug: 'acme-web/release-a',
        fromRoleKey: 'assistant',
        toTeamSlug: 'acme-web/release-a',
        toRoleKey: 'lead',
        summary: '验证 MCP Remote 创建交接单',
        body: '# 正文\n- 检查项 A 通过',
      },
    });
    const hCreateJson = JSON.parse((hCreate.content as Array<{ text: string }>)[0]!.text) as {
      handoff: { id: string; uri: string };
      notification: { threadId: string; message: string };
    };
    assert.equal(hCreateJson.handoff.id, 'H-0001');
    assert.equal(hCreateJson.notification.threadId, 'th-release-a-lead');
    assert.match(hCreateJson.notification.message, /hub:\/\/handoff\/H-0001/);

    // Request short-lived signed upload URL via MCP, upload CSV WITHOUT master token!
    const ulRes = await client.callTool({
      name: 'asset_inspect',
      arguments: { action: 'create_upload_url', handoffId: 'H-0001' },
    });
    const ulJson = JSON.parse((ulRes.content as Array<{ text: string }>)[0]!.text) as { uploadUrl: string };
    assert.match(ulJson.uploadUrl, /\/ul\//);

    const csvContent = [
      'station_id,metric,value,status',
      'S001,NO,12.4,ok',
      'S002,SO2,89.7,ALERT_HIGH',
      'S003,O3,31.2,ok',
    ].join('\n');
    const uploadHttp = await fetch(ulJson.uploadUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/csv',
        'X-Filename': encodeURIComponent('metrics_dec.csv'),
        'X-Summary': encodeURIComponent('12月质控指标样本'),
      },
      body: csvContent,
    });
    assert.equal(uploadHttp.status, 201);
    const uploaded = (await uploadHttp.json()) as { asset: { id: string } };
    assert.equal(uploaded.asset.id, 'A-0001');

    // Preview CSV via MCP (headers + rows + signed downloadUrl)
    const prevRes = await client.callTool({
      name: 'asset_inspect',
      arguments: { action: 'preview', id: 'A-0001' },
    });
    const prevJson = JSON.parse((prevRes.content as Array<{ text: string }>)[0]!.text) as {
      preview: { kind: string; csv: { headers: string[]; sampleRows: string[][] } };
      downloadUrl: string;
    };
    assert.equal(prevJson.preview.kind, 'csv');
    assert.deepEqual(prevJson.preview.csv.headers, ['station_id', 'metric', 'value', 'status']);
    assert.equal(prevJson.preview.csv.sampleRows.length, 3);

    // Download via short-lived signed URL (no Bearer header required) and verify exact bytes
    const dlHttp = await fetch(prevJson.downloadUrl);
    assert.equal(dlHttp.status, 200);
    assert.equal(await dlHttp.text(), csvContent);

    await client.close();

    // Readonly MCP client cannot write
    const roClient = new Client({ name: 'test-ro-client', version: '1.0.0' });
    const roTransport = new StreamableHTTPClientTransport(new URL(`${running.url}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${roToken}` } },
    });
    await roClient.connect(roTransport);
    const roWrite = await roClient.callTool({ name: 'project_upsert', arguments: { slug: 'should-fail' } });
    assert.equal(roWrite.isError, true);
    assert.match((roWrite.content as Array<{ text: string }>)[0]!.text, /READONLY_TOKEN/);
    await roClient.close();
  });

  it('connects via stdio MCP proxy (dist/cli.js mcp) with local cache upload & fetch', async () => {
    const clientHome = path.join(tmpDir, 'client-home');
    saveConfig(
      {
        defaultProfile: 'test-remote',
        profiles: {
          'test-remote': { url: running.url, token: rwToken },
        },
      },
      clientHome,
    );

    const localDataPath = path.join(tmpDir, 'raw_data.json');
    const payload = JSON.stringify({ rows: [1, 2, 3], tag: 'stdio-e2e' });
    fs.writeFileSync(localDataPath, payload, 'utf8');

    const stdioTransport = new StdioClientTransport({
      command: process.execPath,
      args: [path.resolve('dist/cli.js'), 'mcp', '-p', 'test-remote', '--data', clientHome],
    });
    const stdioClient = new Client({ name: 'test-stdio-client', version: '1.0.0' });
    await stdioClient.connect(stdioTransport);

    try {
      const list = await stdioClient.listTools();
      assert.ok(list.tools.some((t) => t.name === 'hub_info'));
      assert.ok(list.tools.some((t) => t.name === 'asset_upload_local'));
      assert.ok(list.tools.some((t) => t.name === 'asset_fetch_local'));

      const up = await stdioClient.callTool({
        name: 'asset_upload_local',
        arguments: { filePath: localDataPath, summary: 'stdio uploaded json' },
      });
      const upJson = JSON.parse((up.content as Array<{ text: string }>)[0]!.text) as { asset: { id: string } };
      assert.equal(upJson.asset.id, 'A-0001');

      const fetched = await stdioClient.callTool({
        name: 'asset_fetch_local',
        arguments: { ref: 'A-0001' },
      });
      const fetchJson = JSON.parse((fetched.content as Array<{ text: string }>)[0]!.text) as {
        localPath: string;
        sizeBytes: number;
      };
      assert.ok(fetchJson.localPath.includes(path.join('cache', 'test-remote')));
      assert.equal(fs.readFileSync(fetchJson.localPath, 'utf8'), payload);
    } finally {
      await stdioClient.close();
    }
  });

  it('imports existing local temp/team_docs/ and exports clean Markdown archive + skill installer', async () => {
    const mockLocal = path.join(tmpDir, 'mock-team-docs');
    fs.mkdirSync(path.join(mockLocal, 'roles'), { recursive: true });
    fs.mkdirSync(path.join(mockLocal, 'handoff'), { recursive: true });
    fs.mkdirSync(path.join(mockLocal, 'knowledge'), { recursive: true });

    fs.writeFileSync(
      path.join(mockLocal, 'README.md'),
      `# 临时二人小队总览（release-a）\n\n| 角色 | 对话 ID | 对话链接 |\n| --- | --- | --- |\n| 主负责 | \`11111111-2222-3333-4444-555555555555\` | [发布线主负责](t3-thread://v2/env-win-1/11111111-2222-3333-4444-555555555555) |\n| 助理 | \`mcp:launch:demo-assistant-0001\` | [发布线助理](t3-thread://v2/env-win-1/mcp:launch:demo-assistant-0001) |\n`,
      'utf8',
    );
    fs.writeFileSync(path.join(mockLocal, 'decisions.md'), '# 决策\n- 移除 /legacy-auth 前缀', 'utf8');
    fs.writeFileSync(path.join(mockLocal, 'roles', 'common-rules.md'), '# 共同规则\n- 不改业务代码', 'utf8');
    fs.writeFileSync(path.join(mockLocal, 'knowledge', 'deploy.md'), '# 部署手册\n- 容器端口 8080', 'utf8');
    fs.writeFileSync(
      path.join(mockLocal, 'handoff', '20261203-0906-lead-to-assistant-sso-review.md'),
      '# SSO 首轮审查\n请检查回调页 state 校验',
      'utf8',
    );

    const apiClient = new HubApiClient({
      baseUrl: running.url,
      token: rwToken,
      profileName: 'local',
      homeDir: path.join(tmpDir, 'home'),
    });

    const imported = await importLocalTeamDocs(apiClient, {
      localDir: mockLocal,
      projectSlug: 'acme-web',
      teamSlug: 'acme-web/release-a',
      branch: 'release-a',
    });
    assert.equal(imported.detectedMembers.length, 2);
    assert.equal(imported.importedHandoffs.length, 1);
    assert.ok(imported.importedDocs.includes('decisions/main'));
    assert.ok(imported.importedDocs.includes('project:knowledge/deploy'));

    // Fetch handoff to local cache
    const fetchedH = await apiClient.fetchToLocal('H-0001');
    assert.ok(fs.existsSync(fetchedH.localPath));
    assert.match(fs.readFileSync(fetchedH.localPath, 'utf8'), /SSO 首轮审查/);

    // Export full archive
    const exportDir = path.join(tmpDir, 'exported');
    const exp = await exportHubToDir(apiClient, { outDir: exportDir, projectSlug: 'acme-web' });
    assert.ok(exp.filesWritten.some((f) => f.includes('H-0001.md')));
    assert.ok(exp.filesWritten.some((f) => f.includes('deploy.md')));

    // Skill installer (default symlink/junction to ~/.agents + custom dir + reverse status query + safe uninstall)
    const fakeUserHome = path.join(tmpDir, 'fake-user-home');
    const fakeHubHome = path.join(tmpDir, 'fake-hub-home');
    const customSkillsDir = path.join(tmpDir, 'custom-agent-skills');

    const instDefault = installSkill('agents', { userHome: fakeUserHome, hubHomeDir: fakeHubHome });
    assert.equal(instDefault.mode, 'link');
    assert.equal(instDefault.installed.length, 1);
    assert.ok(instDefault.installed[0]!.linkKind === 'symlink' || instDefault.installed[0]!.linkKind === 'junction');
    const installedPath = instDefault.installed[0]!.path;
    assert.ok(installedPath.endsWith(path.join('.agents', 'skills', 't3-team-hub')));
    assert.equal(fs.lstatSync(installedPath).isSymbolicLink(), true);
    const installedSkillMd = path.join(installedPath, 'SKILL.md');
    assert.ok(fs.existsSync(installedSkillMd));
    assert.ok(fs.existsSync(path.join(installedPath, 'references', 'cli-ops.md')));
    const hashBefore = crypto.createHash('sha256').update(fs.readFileSync(installedSkillMd)).digest('hex');
    assert.equal(hashBefore.length, 64);

    // Windows link strategy unit check: prefers 'dir' symlink and falls back to 'junction' only on EPERM/EACCES
    const winCalls: Array<string | null | undefined> = [];
    const fallbackRes = createDirectoryLink('/src', '/dst', {
      platform: 'win32',
      symlinkFn: (_s, _d, type) => {
        winCalls.push(type);
        if (type === 'dir') {
          const err = new Error('operation not permitted') as NodeJS.ErrnoException;
          err.code = 'EPERM';
          throw err;
        }
      },
    });
    assert.deepEqual(winCalls, ['dir', 'junction']);
    assert.equal(fallbackRes.linkKind, 'junction');
    assert.ok(fallbackRes.warning && fallbackRes.warning.includes('开发者模式'));

    const winDirectCalls: Array<string | null | undefined> = [];
    const directRes = createDirectoryLink('/src', '/dst', {
      platform: 'win32',
      symlinkFn: (_s, _d, type) => {
        winDirectCalls.push(type);
      },
    });
    assert.deepEqual(winDirectCalls, ['dir']);
    assert.equal(directRes.linkKind, 'symlink');
    assert.equal(directRes.warning, undefined);

    assert.throws(
      () =>
        createDirectoryLink('/src', '/dst', {
          platform: 'win32',
          symlinkFn: () => {
            const err = new Error('exists') as NodeJS.ErrnoException;
            err.code = 'EEXIST';
            throw err;
          },
        }),
      /exists/,
    );

    // Reinstalling over an existing legitimate symlink pointing to source must still succeed
    const reinstallRes = installSkill('agents', { userHome: fakeUserHome, hubHomeDir: fakeHubHome });
    assert.equal(reinstallRes.installed.length, 1);

    // Source-overlap safety guard: reject same, nested, ancestor, and symlink-alias targets on install & uninstall
    const fakeSourceRoot = path.join(tmpDir, 'fake-skill-repo', 'skill');
    const fakeSourceDir = path.join(fakeSourceRoot, 't3-team-hub');
    fs.mkdirSync(fakeSourceDir, { recursive: true });
    fs.writeFileSync(path.join(fakeSourceDir, 'SKILL.md'), '# test skill\n', 'utf8');

    // Same directory as source
    assert.throws(
      () => installSkill('agents', { sourceDir: fakeSourceDir, customDir: fakeSourceDir, hubHomeDir: fakeHubHome }),
      /overlaps with source directory/,
    );
    assert.throws(
      () => uninstallSkill('agents', { sourceDir: fakeSourceDir, customDir: fakeSourceDir, hubHomeDir: fakeHubHome }),
      /overlaps with source directory/,
    );
    // Parent directory (resolves directly to fakeSourceDir)
    assert.throws(
      () => installSkill('agents', { sourceDir: fakeSourceDir, customDir: fakeSourceRoot, hubHomeDir: fakeHubHome }),
      /overlaps with source directory/,
    );
    // Nested inside source (even if subfolder doesn't exist yet)
    assert.throws(
      () =>
        installSkill('agents', {
          sourceDir: fakeSourceDir,
          customDir: path.join(fakeSourceDir, 'nested'),
          hubHomeDir: fakeHubHome,
        }),
      /overlaps with source directory/,
    );
    // Symlink alias pointing to source parent
    const aliasParent = path.join(tmpDir, 'alias-skill-parent');
    createDirectoryLink(fakeSourceRoot, aliasParent);
    assert.throws(
      () => installSkill('agents', { sourceDir: fakeSourceDir, customDir: aliasParent, hubHomeDir: fakeHubHome }),
      /overlaps with source directory/,
    );
    // Shared-prefix sibling directory MUST remain allowed
    const siblingDir = path.join(fakeSourceRoot, 't3-team-hub-sibling');
    const siblingRes = installSkill('agents', {
      sourceDir: fakeSourceDir,
      customDir: siblingDir,
      hubHomeDir: fakeHubHome,
    });
    assert.equal(siblingRes.installed.length, 1);
    uninstallSkill('agents', { sourceDir: fakeSourceDir, customDir: siblingDir, hubHomeDir: fakeHubHome });
    // Source file must remain completely untouched after all guard tests
    assert.equal(fs.readFileSync(path.join(fakeSourceDir, 'SKILL.md'), 'utf8'), '# test skill\n');

    // Also install into a custom directory & cursor copy
    installSkill('agents', { userHome: fakeUserHome, hubHomeDir: fakeHubHome, customDir: customSkillsDir });
    installSkill('cursor', { userHome: fakeUserHome, hubHomeDir: fakeHubHome, mode: 'copy' });

    // Reverse lookup finds all 3 locations with accurate states!
    const status = getSkillInstallStatus({ userHome: fakeUserHome, hubHomeDir: fakeHubHome });
    assert.equal(status.installs.length, 3);
    assert.ok(status.installs.some((s) => s.agent === 'agents' && s.state === 'linked' && s.pointsToCurrentSource));
    assert.ok(status.installs.some((s) => s.agent === 'custom' && s.state === 'linked' && s.pointsToCurrentSource));
    assert.ok(status.installs.some((s) => s.agent === 'cursor' && s.state === 'copied'));

    // Uninstall all-installed removes ONLY links/copies and NEVER deletes repo source!
    const uninst = uninstallSkill('agents', {
      userHome: fakeUserHome,
      hubHomeDir: fakeHubHome,
      allInstalled: true,
    });
    assert.equal(uninst.removed.length, 3);
    assert.equal(fs.existsSync(installedPath), false);
    assert.ok(fs.existsSync(path.join(instDefault.source, 'SKILL.md')));
    assert.equal(getSkillInstallStatus({ userHome: fakeUserHome, hubHomeDir: fakeHubHome }).installs.length, 0);
  });

  it('starts, reuses, and stops detached background daemon cleanly', async () => {
    const daemonHome = path.join(tmpDir, 'daemon-home');
    const cliDist = path.resolve('dist/cli.js');
    const started = await startDaemon({
      homeDir: daemonHome,
      host: '127.0.0.1',
      port: 0,
      cliEntryPath: cliDist,
    });
    assert.equal(started.reused, false);
    assert.ok(started.runtime.pid > 0);

    try {
      const health = await fetch(`${started.runtime.url}/health`);
      assert.equal(health.status, 200);

      // Calling startDaemon again reuses the running process
      const reused = await startDaemon({ homeDir: daemonHome, cliEntryPath: cliDist });
      assert.equal(reused.reused, true);
      assert.equal(reused.runtime.pid, started.runtime.pid);
    } finally {
      const stopped = await stopDaemon(daemonHome);
      assert.equal(stopped.stopped, true);
    }
  });

  it('supports grouped handoff chains, vertical timeline chain bodies, cascade close, and zombie cleanup over HTTP', async () => {
    hub.upsertTeam({ slug: 'web/main', projectSlugs: ['web'], defaultBranch: 'main' });
    const h1 = hub.createHandoff({
      type: '派活',
      fromTeamSlug: 'web/main',
      fromRoleKey: 'lead',
      toTeamSlug: 'web/main',
      toRoleKey: 'assistant',
      title: '垂直时间线联调',
      summary: '第1轮提交',
      body: '第一轮正文内容',
    });
    const h2 = hub.createHandoff({
      type: '审查结果',
      parentId: h1.handoff.id,
      fromTeamSlug: 'web/main',
      fromRoleKey: 'assistant',
      toTeamSlug: 'web/main',
      toRoleKey: 'lead',
      verdict: 'pass',
      summary: '第2轮通过',
      body: '第二轮审查正文',
    });

    const groupedRes = (await (
      await fetch(`${running.url}/api/v1/handoffs?groupByChain=true&status=open,acked`, {
        headers: { Authorization: `Bearer ${rwToken}` },
      })
    ).json()) as { handoffs: Array<{ id: string; chainMeta?: { rootId: string; roundCount: number; rootTitle: string } }> };
    assert.equal(groupedRes.handoffs.length, 1);
    assert.equal(groupedRes.handoffs[0]?.id, h2.handoff.id);
    assert.equal(groupedRes.handoffs[0]?.chainMeta?.rootId, h1.handoff.id);
    assert.equal(groupedRes.handoffs[0]?.chainMeta?.roundCount, 2);
    assert.equal(groupedRes.handoffs[0]?.chainMeta?.rootTitle, '垂直时间线联调');

    const chainDetail = (await (
      await fetch(
        `${running.url}/api/v1/handoffs/${encodeURIComponent(h2.handoff.id)}?includeChain=true&includeChainBodies=true&full=true`,
        { headers: { Authorization: `Bearer ${rwToken}` } },
      )
    ).json()) as { chain: Array<{ id: string; body?: string }> };
    assert.equal(chainDetail.chain.length, 2);
    assert.equal(chainDetail.chain[0]?.body, '第一轮正文内容');
    assert.equal(chainDetail.chain[1]?.body, '第二轮审查正文');

    // Cascade close over HTTP
    const closeRes = await fetch(`${running.url}/api/v1/handoffs/${encodeURIComponent(h2.handoff.id)}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${rwToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'closed', cascadeChain: true }),
    });
    assert.equal(closeRes.status, 200);
    assert.equal(hub.getHandoffRaw(h1.handoff.id).status, 'closed');

    // Readonly token blocked from cleanup-zombies
    const roClean = await fetch(`${running.url}/api/v1/handoffs/cleanup-zombies`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${roToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ dryRun: true }),
    });
    assert.equal(roClean.status, 403);

    // Readwrite cleanup-zombies returns valid report
    const rwClean = (await (
      await fetch(`${running.url}/api/v1/handoffs/cleanup-zombies`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${rwToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ dryRun: true }),
      })
    ).json()) as { dryRun: boolean; affectedCount: number };
    assert.equal(rwClean.dryRun, true);
    assert.equal(rwClean.affectedCount, 0);
  });
});
