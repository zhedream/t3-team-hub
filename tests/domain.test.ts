import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { HubService } from '../src/domain/hub-service.js';
import { HubError } from '../src/types.js';

describe('HubService core domain', () => {
  let tmpDir: string;
  let hub: HubService;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 't3-team-hub-domain-'));
    hub = new HubService({
      dbPath: path.join(tmpDir, 'teamhub.db'),
      blobsDir: path.join(tmpDir, 'blobs'),
      signingSecret: 'test-secret-key',
    });
  });

  afterEach(() => {
    hub.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('seeds global defaults and supports global-to-team inheritance + optimistic locking + rule_ack', () => {
    const globals = hub.listDocs({ scope: 'global' });
    assert.ok(globals.some((d) => d.docKey === 'rules/common-rules'));
    assert.ok(globals.some((d) => d.docKey === 'roles/lead'));
    assert.ok(globals.some((d) => d.docKey === 'roles/assistant'));

    hub.upsertTeam({ slug: 'acme-web/master', projectSlugs: ['acme-web'], defaultBranch: 'master' });

    // Inherit global template when team override does not exist yet
    const inherited = hub.getDoc({
      scope: 'team',
      scopeKey: 'acme-web/master',
      docKey: 'rules/common-rules',
    });
    assert.equal(inherited.inheritedFromGlobal, true);
    assert.match(inherited.view.content || '', /全局团队共同规则/);

    // Put team override doc (v1)
    const put1 = hub.putDoc({
      scope: 'team',
      scopeKey: 'acme-web/master',
      docKey: 'rules/common-rules',
      title: '主干补充规则',
      content: '## 补充\n- 严禁目录联接 pnpm node_modules',
      actor: { teamSlug: 'acme-web/master', roleKey: 'lead' },
    });
    assert.equal(put1.created, true);
    assert.equal(put1.doc.version, 1);

    // Merged view includes both global and team override
    const merged = hub.getDoc({
      scope: 'team',
      scopeKey: 'acme-web/master',
      docKey: 'rules/common-rules',
      inheritGlobal: true,
    });
    assert.equal(merged.inheritedFromGlobal, true);
    assert.match(merged.view.content || '', /严禁目录联接 pnpm node_modules/);

    // Rule ack v1
    hub.ackRule({
      uri: put1.doc.uri,
      teamSlug: 'acme-web/master',
      roleKey: 'assistant',
      threadId: 'th-asst-1',
    });
    let acks = hub.listRuleAcks('acme-web/master');
    assert.equal(acks.length, 1);
    assert.equal(acks[0]?.stale, false);

    // Optimistic lock conflict on wrong expectedVersion
    assert.throws(
      () =>
        hub.putDoc({
          scope: 'team',
          scopeKey: 'acme-web/master',
          docKey: 'rules/common-rules',
          content: 'stale overwrite',
          expectedVersion: 99,
          actor: { teamSlug: 'acme-web/master', roleKey: 'lead' },
        }),
      (err: unknown) => err instanceof HubError && err.status === 409 && err.code === 'VERSION_CONFLICT',
    );

    // Valid v2 update makes v1 ack stale
    const put2 = hub.putDoc({
      scope: 'team',
      scopeKey: 'acme-web/master',
      docKey: 'rules/common-rules',
      content: '## 补充 v2\n- 新增发布前校验要求',
      expectedVersion: 1,
      actor: { teamSlug: 'acme-web/master', roleKey: 'lead' },
    });
    assert.equal(put2.doc.version, 2);
    assert.equal(hub.getDocVersions(put2.doc.id).length, 2);
    acks = hub.listRuleAcks('acme-web/master');
    assert.equal(acks[0]?.stale, true);
  });

  it('enforces server-side write boundaries for assistant, ephemeral, and guest roles', () => {
    hub.upsertTeam({ slug: 'app/main', projectSlugs: ['app'], defaultBranch: 'main' });
    hub.upsertMember({
      teamSlug: 'app/main',
      roleKey: 'assistant',
      seatType: 'permanent',
      binding: { environmentId: 'env-a', threadId: 'th-asst' },
    });
    hub.upsertMember({
      teamSlug: 'app/main',
      roleKey: 'temp-sql',
      seatType: 'ephemeral',
      sponsoredBy: 'lead',
      binding: { environmentId: 'env-a', threadId: 'th-temp' },
    });

    // Assistant cannot write decisions/roles or board items
    assert.throws(
      () =>
        hub.putDoc({
          scope: 'team',
          scopeKey: 'app/main',
          docKey: 'decisions/main',
          content: 'unauthorized edit',
          actor: { teamSlug: 'app/main', roleKey: 'assistant' },
        }),
      (err: unknown) => err instanceof HubError && err.status === 403 && err.code === 'ROLE_WRITE_FORBIDDEN',
    );

    // Ephemeral worker cannot mutate board or acquire branch lease
    assert.throws(
      () =>
        hub.upsertBoardItem({
          teamSlug: 'app/main',
          title: 'unauthorized task',
          actor: { teamSlug: 'app/main', roleKey: 'temp-sql' },
        }),
      (err: unknown) => err instanceof HubError && err.status === 403,
    );

    assert.throws(
      () =>
        hub.acquireBranchLease({
          projectSlug: 'app',
          branch: 'main',
          teamSlug: 'app/main',
          roleKey: 'temp-sql',
          actor: { teamSlug: 'app/main', roleKey: 'temp-sql' },
        }),
      (err: unknown) => err instanceof HubError && err.status === 403 && err.code === 'LEASE_ROLE_FORBIDDEN',
    );

    // Ad-hoc guest WITHOUT seat registration CAN submit a handoff!
    const guestDelivery = hub.createHandoff({
      type: '交接',
      fromRoleKey: 'guest:slow-sql-check',
      sponsoredBy: 'lead',
      toTeamSlug: 'app/main',
      toRoleKey: 'lead',
      summary: '已完成慢 SQL 诊断报告',
      body: '发现缺失复合索引 (station_id, created_at)。',
    });
    assert.equal(guestDelivery.handoff.id, 'H-0001');
    assert.equal(guestDelivery.handoff.fromRoleKey, 'guest:slow-sql-check');
    assert.equal(guestDelivery.handoff.sponsoredBy, 'lead');
  });

  it('decouples role seats from threadIds via member_rotate while preserving historical snapshots', () => {
    hub.upsertTeam({ slug: 'acme-web/release-a', projectSlugs: ['acme-web'], defaultBranch: 'release-a' });
    hub.upsertMember({
      teamSlug: 'acme-web/release-a',
      roleKey: 'lead',
      displayName: '发布线主负责',
      binding: {
        environmentId: 'env-desktop',
        deviceLabel: '主力台式机',
        threadId: 'thread-lead-old',
        threadLink: '[发布线主负责](t3-thread://v2/env-desktop/thread-lead-old)',
        workspacePath: '/worktrees/release-a',
        branch: 'release-a',
      },
      acquireBranchLease: { headCommit: 'aaa1111' },
    });
    hub.upsertMember({
      teamSlug: 'acme-web/release-a',
      roleKey: 'assistant',
      binding: {
        environmentId: 'env-desktop',
        deviceLabel: '主力台式机',
        threadId: 'thread-asst-1',
      },
    });

    // Handoff sent before rotation records old thread snapshot
    const h1 = hub.createHandoff({
      type: '审查结果',
      fromTeamSlug: 'acme-web/release-a',
      fromRoleKey: 'assistant',
      toTeamSlug: 'acme-web/release-a',
      toRoleKey: 'lead',
      summary: '首轮审查发现 1 个阻塞项',
      body: '详情见行号',
      verdict: 'changes_requested',
    });
    assert.equal(h1.handoff.toThreadId, 'thread-lead-old');
    assert.equal(h1.notification.environmentId, 'env-desktop');

    // Create rotation handoff with git push baseline, then rotate to laptop B
    const rotHandoff = hub.createHandoff({
      type: '接棒',
      fromTeamSlug: 'acme-web/release-a',
      fromRoleKey: 'lead',
      toTeamSlug: 'acme-web/release-a',
      toRoleKey: 'lead',
      summary: '切到笔记本继续推进 release-a',
      body: '已 push 到 origin/release-a',
      gitRef: { branch: 'release-a', commit: 'bbb2222', pushed: true },
    });

    const rotated = hub.rotateMember({
      teamSlug: 'acme-web/release-a',
      roleKey: 'lead',
      handoffId: rotHandoff.handoff.id,
      headCommit: 'bbb2222',
      newBinding: {
        environmentId: 'env-laptop',
        deviceLabel: '开发笔记本',
        threadId: 'thread-lead-new-laptop',
        threadLink: '[发布线主负责-笔记本](t3-thread://v2/env-laptop/thread-lead-new-laptop)',
        workspacePath: '/code/acme-web',
        branch: 'release-a',
      },
    });

    assert.equal(rotated.previousBinding?.threadId, 'thread-lead-old');
    assert.equal(rotated.newBinding.threadId, 'thread-lead-new-laptop');
    assert.equal(rotated.branchLease?.environmentId, 'env-laptop');
    assert.equal(rotated.branchLease?.headCommit, 'bbb2222');
    assert.equal(rotated.notifications.length, 1);
    assert.equal(rotated.notifications[0]?.targetRoleKey, 'assistant');
    assert.match(rotated.notifications[0]?.message || '', /\[换班\]/);

    // Historical handoff snapshot MUST remain unchanged!
    assert.equal(hub.getHandoffRaw(h1.handoff.id).toThreadId, 'thread-lead-old');

    // New handoff from assistant automatically routes to Laptop B!
    const h2 = hub.createHandoff({
      type: '审查结果',
      parentId: h1.handoff.id,
      fromTeamSlug: 'acme-web/release-a',
      fromRoleKey: 'assistant',
      toTeamSlug: 'acme-web/release-a',
      toRoleKey: 'lead',
      summary: '二轮复审通过',
      body: '全部阻塞项闭合',
      verdict: 'pass',
    });
    assert.equal(h2.handoff.round, 2);
    assert.equal(h2.handoff.chainId, h1.handoff.id);
    assert.equal(h2.notification.environmentId, 'env-laptop');
    assert.equal(h2.notification.threadId, 'thread-lead-new-laptop');
  });

  it('supports role merge (frontend + backend -> fullstack) with redirect and role split', () => {
    hub.upsertTeam({ slug: 'crm/main', mode: 'full', projectSlugs: ['crm'], defaultBranch: 'main' });
    hub.upsertMember({ teamSlug: 'crm/main', roleKey: 'frontend', binding: { environmentId: 'e1', threadId: 'th-fe' } });
    hub.upsertMember({ teamSlug: 'crm/main', roleKey: 'backend', binding: { environmentId: 'e1', threadId: 'th-be' } });

    const hFe = hub.createHandoff({
      type: '派活',
      fromTeamSlug: 'crm/main',
      fromRoleKey: 'manager',
      toTeamSlug: 'crm/main',
      toRoleKey: 'frontend',
      summary: '完成列表页筛选',
      body: 'details',
    });
    const tBe = hub.upsertBoardItem({
      teamSlug: 'crm/main',
      title: '后端分页接口',
      assigneeRole: 'backend',
    });
    hub.claimFile({
      teamSlug: 'crm/main',
      projectSlug: 'crm',
      filePath: 'src/api/schema.ts',
      ownerRole: 'backend',
    });

    // Merge frontend + backend -> fullstack
    const merged = hub.restructureRoles({
      teamSlug: 'crm/main',
      action: 'merge',
      sourceRoles: ['frontend', 'backend'],
      targetRoles: [
        {
          roleKey: 'fullstack',
          displayName: '全栈工程师',
          binding: { environmentId: 'e2', threadId: 'th-fs', deviceLabel: '开发笔记本' },
        },
      ],
      actor: { teamSlug: 'crm/main', roleKey: 'manager' },
    });

    assert.equal(merged.migrated.handoffs, 1);
    assert.equal(merged.migrated.boardItems, 1);
    assert.equal(merged.migrated.fileClaims, 1);
    assert.equal(hub.getHandoffRaw(hFe.handoff.id).toRoleKey, 'fullstack');
    assert.equal(hub.getBoard('crm/main').items.find((i) => i.id === tBe.id)?.assigneeRole, 'fullstack');

    // Sending to old "frontend" role auto-redirects to "fullstack" with warning!
    const afterMerge = hub.createHandoff({
      type: '讨论',
      fromTeamSlug: 'crm/main',
      fromRoleKey: 'manager',
      toTeamSlug: 'crm/main',
      toRoleKey: 'frontend',
      summary: '给旧前端发的测试单',
      body: '应自动转到 fullstack',
    });
    assert.equal(afterMerge.handoff.toRoleKey, 'fullstack');
    assert.equal(afterMerge.notification.resolvedFromRole, 'frontend');
    assert.equal(afterMerge.notification.threadId, 'th-fs');
    assert.match(afterMerge.notification.warning || '', /已合并至 fullstack/);

    // Split fullstack -> frontend-v2 + backend-v2 with explicit reassignment
    const split = hub.restructureRoles({
      teamSlug: 'crm/main',
      action: 'split',
      sourceRoles: ['fullstack'],
      targetRoles: [{ roleKey: 'fe-next' }, { roleKey: 'be-next' }],
      reassignments: { [tBe.id]: 'be-next', [hFe.handoff.id]: 'fe-next' },
      actor: { teamSlug: 'crm/main', roleKey: 'manager' },
    });
    assert.equal(split.migrated.boardItems, 1);
    assert.equal(split.migrated.handoffs, 1);
    assert.equal(hub.getTeamRoles('crm/main').find((r) => r.roleKey === 'fullstack')?.status, 'retired');
  });

  it('enforces single active branch write lease with conflict details and explicit takeover', () => {
    hub.upsertTeam({ slug: 'web/release-a', projectSlugs: ['web'], defaultBranch: 'release-a' });
    hub.acquireBranchLease({
      projectSlug: 'web',
      branch: 'release-a',
      teamSlug: 'web/release-a',
      roleKey: 'lead',
      environmentId: 'env-desktop',
      deviceLabel: '桌面主机',
      headCommit: '111aaaa',
    });

    // Second device blocked without takeover
    assert.throws(
      () =>
        hub.acquireBranchLease({
          projectSlug: 'web',
          branch: 'release-a',
          teamSlug: 'web/release-a',
          roleKey: 'lead',
          environmentId: 'env-laptop',
          deviceLabel: '开发笔记本',
          headCommit: '111aaaa',
        }),
      (err: unknown) => err instanceof HubError && err.status === 409 && err.code === 'BRANCH_LEASE_CONFLICT',
    );

    // Explicit takeover succeeds
    const lease = hub.acquireBranchLease({
      projectSlug: 'web',
      branch: 'release-a',
      teamSlug: 'web/release-a',
      roleKey: 'lead',
      environmentId: 'env-laptop',
      deviceLabel: '开发笔记本',
      headCommit: '222bbbb',
      takeover: true,
    });
    assert.equal(lease.environmentId, 'env-laptop');
    assert.equal(lease.headCommit, '222bbbb');
  });

  it('protects context on large documents via progressive outline, section, lines, and grep', () => {
    hub.upsertProject({ slug: 'analytics' });
    const bigSections: string[] = ['# 平台年度分析报告'];
    for (let i = 1; i <= 15; i++) {
      bigSections.push(`\n## 章节 ${i}：指标明细`);
      for (let j = 1; j <= 30; j++) {
        bigSections.push(`- 指标 ${i}.${j}: 数值=${i * 100 + j} ${i === 9 && j === 15 ? '异常峰值_KEY_ALERT' : '正常'}`);
      }
    }
    const bigBody = bigSections.join('\n');
    const saved = hub.putDoc({
      scope: 'project',
      scopeKey: 'analytics',
      docKey: 'knowledge/big-report',
      title: '平台年度分析报告',
      content: bigBody,
    });

    // Default read triggers outline protection
    const autoView = hub.getDoc({ uri: saved.doc.uri });
    assert.equal(autoView.view.mode, 'outline');
    assert.equal(autoView.view.truncated, true);
    assert.ok(autoView.view.outline.length >= 15);

    // Read specific section
    const secView = hub.getDoc({ uri: saved.doc.uri }, { section: '章节 9：指标明细' });
    assert.equal(secView.view.mode, 'section');
    assert.match(secView.view.content || '', /异常峰值_KEY_ALERT/);

    // Remote grep inside large doc
    const grepView = hub.getDoc({ uri: saved.doc.uri }, { query: '异常峰值_KEY_ALERT' });
    assert.equal(grepView.view.mode, 'search');
    assert.equal(grepView.view.matches?.length, 1);
  });

  it('supports Chinese/English search and cross-project weekly timeline aggregation', () => {
    hub.upsertTeam({ slug: 'acme-web/master', projectSlugs: ['acme-web'] });
    hub.upsertTeam({ slug: 'ops-console/main', projectSlugs: ['ops-console'] });

    hub.createHandoff({
      type: '待审',
      fromTeamSlug: 'acme-web/master',
      fromRoleKey: 'lead',
      toTeamSlug: 'acme-web/master',
      toRoleKey: 'assistant',
      summary: '订单结算 API 联调',
      body: '完成订单结算前端表单和后端 API 对齐。',
    });
    hub.createHandoff({
      type: '派活',
      fromTeamSlug: 'acme-web/master',
      fromRoleKey: 'lead',
      toTeamSlug: 'ops-console/main',
      toRoleKey: 'lead',
      summary: '告警规则管理联调',
      body: '核对告警统计接口返回口径。',
    });

    const zhHits = hub.search({ query: '订单结算' });
    assert.ok(zhHits.length >= 1);
    assert.match(zhHits[0]?.title || '', /订单结算/);

    const tl = hub.queryTimeline({});
    assert.equal(tl.totals.handoffs, 2);
    assert.ok(tl.byProject.some((p) => p.projectSlug === 'acme-web'));
    assert.ok(tl.byProject.some((p) => p.projectSlug === 'ops-console'));
  });

  it('auto-advances prior chain rounds, cascades close/resolve, aggregates by chain, and cleans legacy zombies', () => {
    hub.upsertTeam({ slug: 'app/main', projectSlugs: ['app'], defaultBranch: 'main' });
    hub.upsertTeam({ slug: 'ops/main', projectSlugs: ['ops'], defaultBranch: 'main' });

    // R1 created -> open, with custom resolutionNote added while acked
    const r1 = hub.createHandoff({
      type: '派活',
      fromTeamSlug: 'app/main',
      fromRoleKey: 'lead',
      toTeamSlug: 'app/main',
      toRoleKey: 'assistant',
      title: '审查 OAuth 清理逻辑',
      summary: '首轮提交待审',
      body: 'R1 body',
    });
    hub.updateHandoff({ id: r1.handoff.id, status: 'acked', resolutionNote: '已接单开始复现' });

    // R2 continues R1 -> R1 auto-advances to resolved while preserving custom note!
    const r2 = hub.createHandoff({
      type: '审查结果',
      parentId: r1.handoff.id,
      fromTeamSlug: 'app/main',
      fromRoleKey: 'assistant',
      toTeamSlug: 'app/main',
      toRoleKey: 'lead',
      verdict: 'changes_requested',
      summary: '发现 1 个边界问题',
      body: 'R2 body',
    });
    assert.deepEqual(r2.autoResolvedIds, [r1.handoff.id]);
    const r1AfterR2 = hub.getHandoffRaw(r1.handoff.id);
    assert.equal(r1AfterR2.status, 'resolved');
    assert.match(r1AfterR2.resolutionNote, /已接单开始复现/);
    assert.match(r1AfterR2.resolutionNote, new RegExp(`已由 ${r2.handoff.id} 续接`));

    // Only 1 open chain should be counted in hub_info and team_get.openHandoffs
    assert.equal(hub.getHubInfo().counts.openHandoffs, 1);
    assert.equal(hub.getHubInfo().counts.totalChains, 1);
    const detail = hub.getTeamDetail('app/main');
    assert.equal(detail.openHandoffs.length, 1);
    assert.equal(detail.openHandoffs[0]?.id, r2.handoff.id);
    assert.equal(detail.openHandoffs[0]?.chainMeta?.rootId, r1.handoff.id);
    assert.equal(detail.openHandoffs[0]?.chainMeta?.rootTitle, '审查 OAuth 清理逻辑');
    assert.equal(detail.openHandoffs[0]?.chainMeta?.roundCount, 2);

    // R3 continues R2 -> R2 auto-resolves; groupByChain returns 1 grouped row with roundCount=3
    const r3 = hub.createHandoff({
      type: '回复',
      parentId: r2.handoff.id,
      fromTeamSlug: 'app/main',
      fromRoleKey: 'lead',
      toTeamSlug: 'app/main',
      toRoleKey: 'assistant',
      verdict: 'pass',
      summary: '已修复并复测通过',
      body: 'R3 body',
    });
    assert.deepEqual(r3.autoResolvedIds, [r2.handoff.id]);
    const groupedOpen = hub.listHandoffs({ groupByChain: true, status: ['open', 'acked'], type: '派活' });
    assert.equal(groupedOpen.length, 1);
    assert.equal(groupedOpen[0]?.id, r3.handoff.id);
    assert.equal(groupedOpen[0]?.chainMeta?.roundCount, 3);

    // Closing R3 cascades to entire chain (R1, R2, R3 all closed)
    const closed = hub.updateHandoff({ id: r3.handoff.id, status: 'closed', resolutionNote: '确认结案' });
    assert.equal(closed.status, 'closed');
    assert.equal(closed.cascadedIds.length, 2);
    assert.equal(hub.getHandoffRaw(r1.handoff.id).status, 'closed');
    assert.equal(hub.getHandoffRaw(r2.handoff.id).status, 'closed');
    assert.equal(hub.getHubInfo().counts.openHandoffs, 0);

    // Test cascadeChain=false keeps prior rounds untouched
    const b1 = hub.createHandoff({
      type: '讨论',
      fromTeamSlug: 'app/main',
      fromRoleKey: 'lead',
      toTeamSlug: 'ops/main',
      toRoleKey: 'lead',
      summary: '跨队讨论',
      body: 'b1',
    });
    const b2 = hub.createHandoff({
      type: '回复',
      parentId: b1.handoff.id,
      fromTeamSlug: 'ops/main',
      fromRoleKey: 'lead',
      toTeamSlug: 'app/main',
      toRoleKey: 'lead',
      summary: '跨队回复',
      body: 'b2',
    });
    hub.updateHandoff({ id: b2.handoff.id, status: 'closed', cascadeChain: false });
    assert.equal(hub.getHandoffRaw(b2.handoff.id).status, 'closed');
    assert.equal(hub.getHandoffRaw(b1.handoff.id).status, 'resolved'); // not forced to closed

    // Simulate historical zombie rows directly in SQLite (R1=open, R2=acked while R3=resolved)
    hub.db.prepare("UPDATE handoffs SET status = 'open' WHERE id = ?").run(r1.handoff.id);
    hub.db.prepare("UPDATE handoffs SET status = 'acked' WHERE id = ?").run(r2.handoff.id);
    hub.db.prepare("UPDATE handoffs SET status = 'resolved' WHERE id = ?").run(r3.handoff.id);

    // Chain-head open count STILL sees 0 active chains even before zombie cleanup!
    assert.equal(hub.getHubInfo().counts.openHandoffs, 0);

    const dry = hub.cleanupZombieHandoffs({ dryRun: true });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.affectedCount, 2);
    assert.equal(hub.getHandoffRaw(r1.handoff.id).status, 'open'); // untouched by dryRun

    const cleaned = hub.cleanupZombieHandoffs({ dryRun: false });
    assert.equal(cleaned.dryRun, false);
    assert.equal(cleaned.affectedCount, 2);
    assert.equal(hub.getHandoffRaw(r1.handoff.id).status, 'resolved');
    assert.equal(hub.getHandoffRaw(r2.handoff.id).status, 'resolved');

    // Second run is strictly idempotent
    const second = hub.cleanupZombieHandoffs({ dryRun: false });
    assert.equal(second.affectedCount, 0);

    // Regression B1 & B2: Forked sibling branches & restricted-role cascade boundary
    hub.upsertMember({
      teamSlug: 'app/main',
      roleKey: 'reviewer',
      seatType: 'permanent',
      binding: { environmentId: 'e1', threadId: 'th-rev' },
    });
    const f1 = hub.createHandoff({
      type: '派活',
      fromTeamSlug: 'app/main',
      fromRoleKey: 'manager',
      toTeamSlug: 'app/main',
      toRoleKey: 'lead',
      summary: '根任务（无 reviewer 参与）',
      body: 'root',
    });
    const f2a = hub.createHandoff({
      type: '派活',
      parentId: f1.handoff.id,
      fromTeamSlug: 'app/main',
      fromRoleKey: 'lead',
      toTeamSlug: 'app/main',
      toRoleKey: 'assistant',
      summary: '并行分支 R2a',
      body: 'branch a',
    });
    const f2b = hub.createHandoff({
      type: '待审',
      parentId: f1.handoff.id,
      fromTeamSlug: 'app/main',
      fromRoleKey: 'lead',
      toTeamSlug: 'app/main',
      toRoleKey: 'reviewer',
      summary: '并行分支 R2b',
      body: 'branch b',
    });
    // f1 was auto-resolved by f2a; both sibling R2a and R2b MUST remain open
    assert.equal(hub.getHandoffRaw(f1.handoff.id).status, 'resolved');
    assert.equal(hub.getHandoffRaw(f2a.handoff.id).status, 'open');
    assert.equal(hub.getHandoffRaw(f2b.handoff.id).status, 'open');

    // cleanupZombieHandoffs MUST NOT close active sibling leaf f2a!
    const forkCleanup = hub.cleanupZombieHandoffs({ dryRun: true });
    assert.equal(forkCleanup.affectedCount, 0);

    // Resolving f2b MUST NOT resolve sibling f2a (same round, different branch)
    hub.updateHandoff({
      id: f2b.handoff.id,
      status: 'resolved',
      actor: { teamSlug: 'app/main', roleKey: 'reviewer' },
    });
    assert.equal(hub.getHandoffRaw(f2b.handoff.id).status, 'resolved');
    assert.equal(hub.getHandoffRaw(f2a.handoff.id).status, 'open');

    // Restricted role `reviewer` closing f2b MUST NOT cascade-close f1 or f2a where reviewer is NOT a participant!
    const revClose = hub.updateHandoff({
      id: f2b.handoff.id,
      status: 'closed',
      actor: { teamSlug: 'app/main', roleKey: 'reviewer' },
    });
    assert.equal(revClose.status, 'closed');
    assert.deepEqual(revClose.cascadedIds, []);
    assert.ok(revClose.skippedIds.includes(f1.handoff.id));
    assert.ok(revClose.skippedIds.includes(f2a.handoff.id));
    assert.equal(hub.getHandoffRaw(f1.handoff.id).status, 'resolved');
    assert.equal(hub.getHandoffRaw(f2a.handoff.id).status, 'open');
  });
});
