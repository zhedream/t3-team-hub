import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { getBlobsDir, getDbPath, getServerDir } from '../src/config.js';
import { createBackup, inspectBundleOffline, restoreBackup } from '../src/db/backup.js';
import { mergeDatabases } from '../src/db/merge.js';
import { HubService } from '../src/domain/hub-service.js';

function makeHub(homeDir: string): HubService {
  return new HubService({
    dbPath: getDbPath(homeDir),
    blobsDir: getBlobsDir(homeDir),
    signingSecret: 'test-secret',
  });
}

describe('Backup, Restore, Offline Inspect & Multi-DB Merge', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 't3-team-hub-bm-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('performs online WAL hot backup (dir + .tar.gz), offline inspect, and safe restore with pre-restore snapshot', async () => {
    const homeA = path.join(tmpDir, 'home-a');
    const hubA = makeHub(homeA);

    hubA.upsertProject({ slug: 'acme-web', name: 'Acme Web' });
    hubA.upsertTeam({ slug: 'acme-web/master', projectSlugs: ['acme-web'], defaultBranch: 'master' });
    const asset = hubA.createAssetFromBuffer(Buffer.from('col1,col2\n1,2\n', 'utf8'), {
      filename: 'sample.csv',
      summary: '样本数据',
      projectSlug: 'acme-web',
    });
    hubA.createHandoff({
      type: '待审',
      fromTeamSlug: 'acme-web/master',
      fromRoleKey: 'lead',
      toTeamSlug: 'acme-web/master',
      toRoleKey: 'assistant',
      summary: '热备份期间写入的交接单',
      body: `详见附件 ${asset.uri}`,
      assetIds: [asset.id],
    });

    // Hot backup while hubA is STILL OPEN (WAL active)!
    const dirBackup = path.join(tmpDir, 'backup-dir');
    const tarBackup = path.join(tmpDir, 'backup.tar.gz');
    const resDir = createBackup({ homeDir: homeA, outPath: dirBackup });
    const resTar = createBackup({ homeDir: homeA, outPath: tarBackup });
    hubA.close();

    assert.equal(resDir.archive, false);
    assert.equal(resDir.manifest.counts.handoffs, 1);
    assert.equal(resDir.manifest.counts.assets, 1);
    assert.equal(resTar.archive, true);
    assert.ok(fs.existsSync(tarBackup));

    // Offline inspect on .tar.gz archive (no server started!)
    const inspected = inspectBundleOffline(tarBackup);
    assert.equal(inspected.integrity, 'ok');
    assert.equal(inspected.counts.handoffs, 1);
    assert.equal(inspected.missingBlobs.length, 0);

    // Prepare Home C with some existing data so restore creates a pre-restore safety snapshot
    const homeC = path.join(tmpDir, 'home-c');
    const hubOldC = makeHub(homeC);
    hubOldC.upsertProject({ slug: 'old-project', name: 'Old' });
    hubOldC.close();

    const restored = await restoreBackup({ sourcePath: tarBackup, homeDir: homeC });
    assert.ok(restored.preRestoreBackup && fs.existsSync(path.join(restored.preRestoreBackup, 'teamhub.db')));
    assert.equal(restored.manifest.counts.handoffs, 1);

    // Verify Home C has exact restored records + blob contents
    const hubC = makeHub(homeC);
    try {
      assert.equal(hubC.getProject('acme-web')?.name, 'Acme Web');
      assert.equal(hubC.getProject('old-project'), null);
      const prev = hubC.previewAsset('A-0001');
      assert.equal(prev.preview.kind, 'csv');
      assert.deepEqual(prev.preview.csv?.headers, ['col1', 'col2']);
    } finally {
      hubC.close();
    }
  });

  it('merges 3 DBs into an independent directory with short-ID remap, URI rewrite, conflict diff, and offline preview.html', async () => {
    const homeA = path.join(tmpDir, 'db-a');
    const homeB = path.join(tmpDir, 'db-b');
    const homeC = path.join(tmpDir, 'db-c');

    // Source A (base): keeps H-0001, A-0001
    const hubA = makeHub(homeA);
    hubA.upsertTeam({ slug: 'acme-web/master', projectSlugs: ['acme-web'], defaultBranch: 'master' });
    hubA.upsertMember({
      teamSlug: 'acme-web/master',
      roleKey: 'lead',
      binding: { environmentId: 'env-a', deviceLabel: '主力台式机', threadId: 'th-a-lead' },
      acquireBranchLease: { headCommit: 'aaa1111' },
    });
    hubA.putDoc({
      scope: 'project',
      scopeKey: 'acme-web',
      docKey: 'knowledge/deploy',
      title: '部署手册',
      content: '# 部署手册\n- 测试服: 198.51.100.10\n- 来自 A 的旧说明',
    });
    const assetA = hubA.createAssetFromBuffer(Buffer.from('blob-from-A'), { filename: 'a.txt' });
    hubA.createHandoff({
      type: '待审',
      fromTeamSlug: 'acme-web/master',
      fromRoleKey: 'lead',
      toTeamSlug: 'acme-web/master',
      toRoleKey: 'assistant',
      summary: 'A 库的 H-0001',
      body: `查看 ${assetA.uri}`,
      assetIds: [assetA.id],
    });
    hubA.close();

    // Small timestamp separation so Source B's doc update is deterministically newer
    await new Promise((r) => setTimeout(r, 20));

    // Source B: also has H-0001, H-0002 (chain!), A-0001, conflicting doc & conflicting branch lease
    const hubB = makeHub(homeB);
    hubB.upsertTeam({ slug: 'acme-web/master', projectSlugs: ['acme-web'], defaultBranch: 'master' });
    hubB.upsertTeam({ slug: 'acme-web/release-a', projectSlugs: ['acme-web'], defaultBranch: 'release-a' });
    hubB.upsertMember({
      teamSlug: 'acme-web/master',
      roleKey: 'lead',
      binding: { environmentId: 'env-b', deviceLabel: '开发笔记本', threadId: 'th-b-lead' },
      acquireBranchLease: { headCommit: 'bbb2222' },
    });
    hubB.putDoc({
      scope: 'project',
      scopeKey: 'acme-web',
      docKey: 'knowledge/deploy',
      title: '部署手册',
      content: '# 部署手册\n- 正式服: 203.0.113.20\n- 来自 B 的新说明',
    });
    const assetB = hubB.createAssetFromBuffer(Buffer.from('blob-from-B'), { filename: 'b.txt' });
    const hB1 = hubB.createHandoff({
      type: '待审',
      fromTeamSlug: 'acme-web/release-a',
      fromRoleKey: 'lead',
      toTeamSlug: 'acme-web/release-a',
      toRoleKey: 'assistant',
      summary: 'B 库的 H-0001 含附件引用',
      body: `请检查附件 ${assetB.uri}（原单号 ${'hub://handoff/H-0001'}）`,
      assetIds: [assetB.id],
    });
    hubB.createHandoff({
      type: '审查结果',
      parentId: hB1.handoff.id,
      fromTeamSlug: 'acme-web/release-a',
      fromRoleKey: 'assistant',
      toTeamSlug: 'acme-web/release-a',
      toRoleKey: 'lead',
      summary: 'B 库的 H-0002 复审通过',
      body: `基于 ${hB1.handoff.uri} 审查通过`,
      verdict: 'pass',
    });
    hubB.close();

    // Source C: 3rd independent DB with another project
    const hubC = makeHub(homeC);
    hubC.upsertTeam({ slug: 'ops-console/main', projectSlugs: ['ops-console'], defaultBranch: 'main' });
    hubC.createHandoff({
      type: '派活',
      fromTeamSlug: 'ops-console/main',
      fromRoleKey: 'lead',
      toTeamSlug: 'ops-console/main',
      toRoleKey: 'assistant',
      summary: 'C 库的告警统计联调',
      body: '核对告警统计口径',
    });
    hubC.close();

    // Safety guard: refuses outputting into live server directory
    assert.throws(
      () =>
        mergeDatabases({
          sources: [homeA, homeB],
          outDir: getServerDir(homeA),
          homeDir: homeA,
        }),
      /安全拦截/,
    );

    // Dry-run diff without creating any merged DB
    const dryReport = mergeDatabases({
      sources: [homeA, homeB, homeC],
      dryRun: true,
    });
    assert.equal(dryReport.dryRun, true);
    assert.equal(dryReport.sources.length, 3);
    assert.equal(dryReport.resultCounts.handoffs, 4);
    assert.equal(dryReport.conflicts.docs.length, 1);
    assert.equal(dryReport.conflicts.roles.length, 1);
    assert.equal(dryReport.conflicts.branchLeases.length, 1);
    assert.equal(dryReport.remaps[0]?.handoffs['H-0001'], 'H-0002');
    assert.equal(dryReport.remaps[0]?.handoffs['H-0002'], 'H-0003');
    assert.equal(dryReport.remaps[1]?.handoffs['H-0001'], 'H-0004');

    // Full 3-way merge into independent directory (no auto-restore!)
    const mergedDir = path.join(tmpDir, 'merged-latest');
    const report = mergeDatabases({
      sources: [homeA, homeB, homeC],
      outDir: mergedDir,
      docStrategy: 'latest',
    });

    assert.equal(report.dryRun, false);
    assert.ok(report.artifacts.dbPath && fs.existsSync(report.artifacts.dbPath));
    assert.ok(report.artifacts.reportJsonPath && fs.existsSync(report.artifacts.reportJsonPath));
    assert.ok(report.artifacts.reportMdPath && fs.existsSync(report.artifacts.reportMdPath));
    assert.ok(report.artifacts.previewHtmlPath && fs.existsSync(report.artifacts.previewHtmlPath));
    assert.match(fs.readFileSync(report.artifacts.previewHtmlPath!, 'utf8'), /纯离线只读预览页/);

    // Inspect merged artifact offline (0 missing blobs!)
    const inspected = inspectBundleOffline(mergedDir);
    assert.equal(inspected.counts.handoffs, 4);
    assert.equal(inspected.counts.assets, 2);
    assert.equal(inspected.missingBlobs.length, 0);

    // Verify remapped chains, rewritten body URIs, preserved doc_versions, and rebuilt FTS5 search!
    const mergedHub = new HubService({
      dbPath: path.join(mergedDir, 'teamhub.db'),
      blobsDir: path.join(mergedDir, 'blobs'),
      signingSecret: 'verify',
    });
    try {
      const h2 = mergedHub.getHandoffRaw('H-0002');
      const h3 = mergedHub.getHandoffRaw('H-0003');
      assert.equal(h2.assetIds[0], 'A-0002');
      assert.match(h2.body, /hub:\/\/asset\/A-0002/);
      assert.match(h2.body, /hub:\/\/handoff\/H-0002/);
      assert.equal(h3.parentId, 'H-0002');
      assert.equal(h3.chainId, 'H-0002');
      assert.match(h3.body, /hub:\/\/handoff\/H-0002/);

      // Doc conflict preserved history in doc_versions (v1 from A, v2 from B)
      const doc = mergedHub.getDocRawContent({ uri: 'hub://doc/project/acme-web/knowledge/deploy' }).doc;
      assert.match(doc.content, /来自 B 的新说明/);
      const versions = mergedHub.getDocVersions(doc.id);
      assert.equal(versions.length, 2);
      assert.ok(versions.some((v) => v.content.includes('来自 A 的旧说明')));

      // Rebuilt FTS5 finds items from all 3 sources
      assert.ok(mergedHub.search({ query: '告警统计联调' }).length >= 1);
    } finally {
      mergedHub.close();
    }

    // Also verify side-by-side doc strategy creates sibling doc
    const mergedSideDir = path.join(tmpDir, 'merged-side');
    const sideReport = mergeDatabases({
      sources: [homeA, homeB],
      outDir: mergedSideDir,
      docStrategy: 'side-by-side',
    });
    assert.equal(sideReport.conflicts.docs.length, 1);
    assert.match(sideReport.conflicts.docs[0]!.resolution, /旁路文档/);

    // Verify merged artifact can be explicitly restored into a fresh Home D
    const homeD = path.join(tmpDir, 'home-d');
    const restD = await restoreBackup({ sourcePath: mergedDir, homeDir: homeD });
    assert.equal(restD.manifest.counts.handoffs, 4);
  });
});
