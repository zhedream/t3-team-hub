import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { HubService } from '../domain/hub-service.js';
import { HubError } from '../types.js';

const actorSchema = z
  .object({
    teamSlug: z.string().optional().describe('调用方所属 teamSlug（用于写边界校验与署名）'),
    roleKey: z.string().optional().describe('调用方角色键（如 lead / assistant / manager / guest:xxx）'),
    threadId: z.string().optional().describe('调用方当前 T3 会话 threadId'),
    environmentId: z.string().optional().describe('调用方所在设备 environmentId'),
    deviceLabel: z.string().optional().describe('调用方设备名称'),
    adminOverride: z.boolean().optional().describe('仅管理员/用户明确要求豁免写边界时使用'),
  })
  .optional();

function okResult(data: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
  };
}

function errResult(err: unknown) {
  if (err instanceof HubError) {
    return {
      isError: true,
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify(
            { error: err.code, status: err.status, message: err.message, details: err.details },
            null,
            2,
          ),
        },
      ],
    };
  }
  const msg = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: 'text' as const, text: JSON.stringify({ error: 'INTERNAL_ERROR', message: msg }, null, 2) }],
  };
}

export function createHubMcpServer(
  hub: HubService,
  opts: { baseUrl: string; readonly?: boolean },
): McpServer {
  const server = new McpServer({
    name: 't3-team-hub',
    version: '0.1.0',
  });

  const guardWrite = () => {
    if (opts.readonly) {
      throw new HubError(403, 'READONLY_TOKEN', '当前连接使用只读 Token，不允许执行写操作。');
    }
  };

  // 1. hub_info
  server.registerTool(
    'hub_info',
    {
      description: '查看当前 t3-team-hub 概览、全部项目与活跃团队清单。',
      inputSchema: {},
    },
    async () => {
      try {
        return okResult({ ...hub.getHubInfo(), baseUrl: opts.baseUrl, readonly: Boolean(opts.readonly) });
      } catch (e) {
        return errResult(e);
      }
    },
  );

  // 2. project_upsert
  server.registerTool(
    'project_upsert',
    {
      description: '创建或更新项目登记（如 acme-web / acme-api / ops-console）。',
      inputSchema: {
        slug: z.string().describe('项目唯一标识，如 acme-web'),
        name: z.string().optional().describe('项目显示名称'),
        description: z.string().optional().describe('项目简介'),
        repoHint: z.string().optional().describe('仓库说明或远端地址提示'),
        defaultBranch: z.string().optional().describe('默认主分支名，如 main / master'),
      },
    },
    async (args) => {
      try {
        guardWrite();
        return okResult(hub.upsertProject(args));
      } catch (e) {
        return errResult(e);
      }
    },
  );

  // 3. project_list
  server.registerTool(
    'project_list',
    {
      description: '列出中心库中所有已登记项目。',
      inputSchema: {},
    },
    async () => {
      try {
        return okResult({ projects: hub.listProjects() });
      } catch (e) {
        return errResult(e);
      }
    },
  );

  // 4. team_upsert
  server.registerTool(
    'team_upsert',
    {
      description: '创建或更新协作小队/分支专项（如 acme-web/master、acme-web/release-a 或跨仓专项）。',
      inputSchema: {
        slug: z.string().describe('小队标识，支持斜杠如 acme-web/release-a'),
        name: z.string().optional().describe('小队名称'),
        mode: z.enum(['pair', 'full']).optional().describe('协作模式：pair(二人轻量小队) 或 full(完整项目团队)'),
        projectSlugs: z.array(z.string()).optional().describe('关联项目 slug 列表（支持跨仓多项目）'),
        defaultBranch: z.string().optional().describe('默认分支名'),
        description: z.string().optional().describe('小队目标与说明'),
        status: z.enum(['active', 'archived']).optional().describe('状态'),
      },
    },
    async (args) => {
      try {
        guardWrite();
        return okResult(hub.upsertTeam(args));
      } catch (e) {
        return errResult(e);
      }
    },
  );

  // 5. team_get
  server.registerTool(
    'team_get',
    {
      description:
        '一次拉齐指定小队的完整上下文：正式成员表、临时协作者、分支写租约、团队/项目/全局文档索引、规则回执状态、未闭环交接单摘要与看板。',
      inputSchema: {
        teamSlug: z.string().describe('小队 slug 或 hub://team/... URI'),
      },
    },
    async ({ teamSlug }) => {
      try {
        const clean = teamSlug.replace(/^hub:\/\/team\//i, '');
        return okResult(hub.getTeamDetail(clean));
      } catch (e) {
        return errResult(e);
      }
    },
  );

  // 6. member_upsert
  server.registerTool(
    'member_upsert',
    {
      description:
        '登记或更新团队岗位与执勤会话绑定。支持正式岗位 (permanent) 与临时工 (ephemeral)，可顺带申请分支单活跃写租约。',
      inputSchema: {
        teamSlug: z.string(),
        roleKey: z.string().describe('逻辑岗位键，如 lead / assistant / manager / frontend / temp-bench'),
        displayName: z.string().optional(),
        seatType: z.enum(['permanent', 'ephemeral']).optional().describe('permanent=正式编制，ephemeral=编外临时工'),
        writableScope: z.string().optional().describe('允许修改的代码/文档目录边界说明'),
        status: z.enum(['active', 'standby', 'retired', 'merged']).optional(),
        sponsoredBy: z.string().optional().describe('临时工由哪个正式岗位拉入，如 lead'),
        expiresAt: z.string().optional().describe('临时工预计过期时间 ISO'),
        binding: z
          .object({
            environmentId: z.string().optional(),
            deviceLabel: z.string().optional(),
            threadId: z.string().optional(),
            threadLink: z.string().optional(),
            workspacePath: z.string().optional(),
            branch: z.string().optional(),
            workspaceStrategy: z.string().optional(),
            modelConfig: z.string().optional(),
          })
          .optional(),
        acquireBranchLease: z
          .object({
            projectSlug: z.string().optional(),
            branch: z.string().optional(),
            headCommit: z.string().optional(),
            takeover: z.boolean().optional(),
          })
          .optional()
          .describe('写入开发岗可选同步申请分支单活跃写租约'),
        actor: actorSchema,
      },
    },
    async (args) => {
      try {
        guardWrite();
        return okResult(hub.upsertMember(args));
      } catch (e) {
        return errResult(e);
      }
    },
  );

  // 7. member_rotate
  server.registerTool(
    'member_rotate',
    {
      description:
        '岗位换班/接棒（长会话退休换新会话，或跨电脑 A→B 接棒）。保留历史单据旧 threadId 快照，原子切换逻辑岗位指针、迁移分支写租约并返回给队友的 [换班] 通知包。',
      inputSchema: {
        teamSlug: z.string(),
        roleKey: z.string(),
        mode: z.enum(['rotate', 'takeover']).optional().describe('rotate=正常接棒，takeover=旧端失联时紧急接管'),
        handoffId: z.string().optional().describe('关联的接棒交接单 ID（如 H-0018）'),
        newBinding: z.object({
          environmentId: z.string().describe('新会话所在机器 environmentId'),
          deviceLabel: z.string().optional(),
          threadId: z.string().describe('新会话 threadId'),
          threadLink: z.string().optional(),
          workspacePath: z.string().optional(),
          branch: z.string().optional(),
          workspaceStrategy: z.string().optional(),
          modelConfig: z.string().optional(),
        }),
        headCommit: z.string().optional().describe('新会话核对一致的 Git HEAD commit SHA'),
        projectSlug: z.string().optional(),
        actor: actorSchema,
      },
    },
    async (args) => {
      try {
        guardWrite();
        return okResult(hub.rotateMember(args));
      } catch (e) {
        return errResult(e);
      }
    },
  );

  // 8. role_restructure
  server.registerTool(
    'role_restructure',
    {
      description:
        '角色合并（如 frontend + backend → fullstack，自动移交未闭环单据/任务/文件锁并建立旧角色防呆重定向）或角色拆分（如 fullstack → frontend + backend）。',
      inputSchema: {
        teamSlug: z.string(),
        action: z.enum(['merge', 'split']),
        sourceRoles: z.array(z.string()).min(1).describe('被合并或被拆分的原角色键列表'),
        targetRoles: z
          .array(
            z.object({
              roleKey: z.string(),
              displayName: z.string().optional(),
              writableScope: z.string().optional(),
              binding: z
                .object({
                  environmentId: z.string().optional(),
                  deviceLabel: z.string().optional(),
                  threadId: z.string().optional(),
                  threadLink: z.string().optional(),
                  workspacePath: z.string().optional(),
                  branch: z.string().optional(),
                  modelConfig: z.string().optional(),
                })
                .optional(),
            }),
          )
          .min(1),
        reassignments: z
          .record(z.string(), z.string())
          .optional()
          .describe('split 模式下显式指派：{ "H-0012": "frontend", "T-0003": "backend" }'),
        summary: z.string().optional(),
        body: z.string().optional(),
        actor: actorSchema,
      },
    },
    async (args) => {
      try {
        guardWrite();
        return okResult(hub.restructureRoles(args));
      } catch (e) {
        return errResult(e);
      }
    },
  );

  // 9. doc_list
  server.registerTool(
    'doc_list',
    {
      description: '列出指定作用域（global / project / team）的文档元信息索引（不返正文，省上下文）。',
      inputSchema: {
        scope: z.enum(['global', 'project', 'team']).optional(),
        scopeKey: z.string().optional().describe('projectSlug 或 teamSlug；global 可省略'),
        kind: z.enum(['rules', 'role', 'decision', 'knowledge', 'overview', 'other']).optional(),
      },
    },
    async (args) => {
      try {
        return okResult({ docs: hub.listDocs(args) });
      } catch (e) {
        return errResult(e);
      }
    },
  );

  // 10. doc_get
  server.registerTool(
    'doc_get',
    {
      description:
        '读取文档（支持 hub://doc/... URI 或 scope+scopeKey+docKey）。team 作用域默认继承 global 模板；大文档（>16KB/350行）自动返回防爆大纲与行号，支持按 section / startLine+endLine / query 渐进读取。',
      inputSchema: {
        uri: z.string().optional().describe('文档 URI，如 hub://doc/global/rules/common-rules'),
        docId: z.string().optional(),
        scope: z.enum(['global', 'project', 'team']).optional(),
        scopeKey: z.string().optional(),
        docKey: z.string().optional().describe('如 rules/common-rules、roles/lead、knowledge/api-contract、decisions/main'),
        inheritGlobal: z.boolean().optional().describe('team 作用域是否自动合并 global 同名模板，默认 true'),
        full: z.boolean().optional().describe('显式要求返回全文（跳过大文档防爆大纲）'),
        outlineOnly: z.boolean().optional(),
        startLine: z.number().int().min(1).optional(),
        endLine: z.number().int().min(1).optional(),
        section: z.string().optional().describe('按 Markdown 标题精确提取某一章节'),
        query: z.string().optional().describe('在文档内搜索关键字并返回命中行及上下文'),
      },
    },
    async (args) => {
      try {
        return okResult(
          hub.getDoc(
            {
              uri: args.uri,
              docId: args.docId,
              scope: args.scope,
              scopeKey: args.scopeKey,
              docKey: args.docKey,
              inheritGlobal: args.inheritGlobal,
            },
            {
              full: args.full,
              outlineOnly: args.outlineOnly,
              startLine: args.startLine,
              endLine: args.endLine,
              section: args.section,
              query: args.query,
            },
          ),
        );
      } catch (e) {
        return errResult(e);
      }
    },
  );

  // 11. doc_put
  server.registerTool(
    'doc_put',
    {
      description:
        '创建或更新文档（自动保存历史版本，支持 expectedVersion 乐观锁防并发覆盖，并在服务端校验角色写边界）。',
      inputSchema: {
        scope: z.enum(['global', 'project', 'team']),
        scopeKey: z.string().optional().describe('projectSlug 或 teamSlug；global 时可省略'),
        kind: z.enum(['rules', 'role', 'decision', 'knowledge', 'overview', 'other']).optional(),
        docKey: z.string().describe('文档路径键，如 knowledge/api-contract、decisions/main、roles/lead'),
        title: z.string().optional(),
        summary: z.string().optional().describe('一句话摘要'),
        content: z.string().describe('Markdown 正文'),
        expectedVersion: z.number().int().min(0).optional().describe('乐观锁：上次读到的版本号（新建传 0 或省略）'),
        actor: actorSchema,
      },
    },
    async (args) => {
      try {
        guardWrite();
        return okResult(hub.putDoc(args));
      } catch (e) {
        return errResult(e);
      }
    },
  );

  // 12. rule_ack
  server.registerTool(
    'rule_ack',
    {
      description: '成员收到 [规则更新] 通知并重读后，向中心库提交版本已读回执。',
      inputSchema: {
        uri: z.string().optional().describe('规则或角色文档 URI'),
        docId: z.string().optional(),
        teamSlug: z.string(),
        roleKey: z.string(),
        threadId: z.string().optional(),
        version: z.number().int().min(1).optional(),
      },
    },
    async (args) => {
      try {
        guardWrite();
        return okResult(hub.ackRule(args));
      } catch (e) {
        return errResult(e);
      }
    },
  );

  // 13. handoff_create
  server.registerTool(
    'handoff_create',
    {
      description:
        '创建结构化交接/审查/讨论/接棒单（天然支持同队、跨 worktree、跨项目、跨设备与 guest 临时工投递）。返回全局 URI、目标最新绑定的 environmentId/threadId 及标准 ≤3 行 t3_thread_send 通知文案。',
      inputSchema: {
        type: z.enum(['派活', '待审', '审查结果', '讨论', '回复', '交接', '接棒', '合并', '决策', '规则更新', '阻塞']),
        fromTeamSlug: z.string().optional().describe('发件方小队；编外临时工可省略'),
        fromRoleKey: z.string().optional().describe('发件方角色，临时工可用 guest:<标签>'),
        fromThreadId: z.string().optional(),
        fromEnvironmentId: z.string().optional(),
        sponsoredBy: z.string().optional().describe('临时工标注是谁拉来的'),
        toTeamSlug: z.string().describe('目标小队 slug'),
        toRoleKey: z.string().describe('目标逻辑岗位键（若已合并会自动重定向并提醒）'),
        parentId: z.string().optional().describe('回复或复审时填上一轮 H-xxxx，自动串成审查链并递增 round'),
        verdict: z.enum(['pass', 'changes_requested', 'blocked']).optional(),
        projectSlugs: z.array(z.string()).optional(),
        title: z.string().optional(),
        summary: z.string().describe('一句话摘要（直接用于通知行与列表）'),
        body: z.string().describe('详细 Markdown 正文'),
        gitRef: z
          .object({
            branch: z.string().optional(),
            commit: z.string().optional(),
            pushed: z.boolean().optional(),
            dirtyNote: z.string().optional(),
          })
          .optional()
          .describe('代码基线（换班接棒与跨设备交接务必填写）'),
        refs: z.array(z.string()).optional().describe('关联文件路径、行号或外链'),
        assetIds: z.array(z.string()).optional().describe('已上传的附件 ID 列表，如 ["A-0001"]'),
        actor: actorSchema,
      },
    },
    async (args) => {
      try {
        guardWrite();
        return okResult(hub.createHandoff(args));
      } catch (e) {
        return errResult(e);
      }
    },
  );

  // 14. handoff_list
  server.registerTool(
    'handoff_list',
    {
      description: '按条件列出交接单摘要列表（不返正文，省上下文）；传 groupByChain=true 可按事项（链）聚合展示最新轮。',
      inputSchema: {
        teamSlug: z.string().optional(),
        projectSlug: z.string().optional(),
        fromRoleKey: z.string().optional(),
        toRoleKey: z.string().optional(),
        chainId: z.string().optional(),
        type: z
          .enum(['派活', '待审', '审查结果', '讨论', '回复', '交接', '接棒', '合并', '决策', '规则更新', '阻塞'])
          .optional(),
        status: z
          .union([
            z.enum(['open', 'acked', 'resolved', 'closed']),
            z.array(z.enum(['open', 'acked', 'resolved', 'closed'])),
          ])
          .optional(),
        since: z.string().optional(),
        until: z.string().optional(),
        groupByChain: z.boolean().optional().describe('是否按 chainId 聚合（每条链只返最新轮与 chainMeta 统计）'),
        limit: z.number().int().min(1).max(200).optional(),
      },
    },
    async (args) => {
      try {
        return okResult({ handoffs: hub.listHandoffs(args) });
      } catch (e) {
        return errResult(e);
      }
    },
  );

  // 15. handoff_get
  server.registerTool(
    'handoff_get',
    {
      description:
        '读取交接单（支持 H-xxxx 或 hub://handoff/H-xxxx）。大交接单自动防爆返回大纲，支持 section / startLine+endLine / query 渐进读；传 includeChain=true 可同看整条审查链。',
      inputSchema: {
        id: z.string().describe('交接单 ID 或 URI，如 H-0001 或 hub://handoff/H-0001'),
        includeChain: z.boolean().optional().describe('是否附带整条审查/交接链摘要'),
        full: z.boolean().optional(),
        outlineOnly: z.boolean().optional(),
        startLine: z.number().int().min(1).optional(),
        endLine: z.number().int().min(1).optional(),
        section: z.string().optional(),
        query: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const res = hub.getHandoff(args.id, {
          includeChain: args.includeChain,
          full: args.full,
          outlineOnly: args.outlineOnly,
          startLine: args.startLine,
          endLine: args.endLine,
          section: args.section,
          query: args.query,
        });
        const assetsWithLinks = res.assets.map((a) => {
          const dl = hub.createSignedTransferToken({ action: 'download', assetId: a.id }, 300);
          return {
            ...a,
            downloadUrl: `${opts.baseUrl}/dl/${dl.token}`,
            downloadExpiresAt: dl.expiresAt,
          };
        });
        return okResult({ ...res, assets: assetsWithLinks });
      } catch (e) {
        return errResult(e);
      }
    },
  );

  // 16. handoff_update
  server.registerTool(
    'handoff_update',
    {
      description:
        '更新交接单状态（open → acked → resolved → closed）、结论 verdict、收口备注或补充附件 ID；标记 resolved/closed 时默认级联收口同链前序/整链轮次（可设 cascadeChain=false 仅改单条）。',
      inputSchema: {
        id: z.string(),
        status: z.enum(['open', 'acked', 'resolved', 'closed']).optional(),
        verdict: z.enum(['pass', 'changes_requested', 'blocked']).optional(),
        resolutionNote: z.string().optional(),
        appendAssetIds: z.array(z.string()).optional(),
        cascadeChain: z
          .boolean()
          .optional()
          .describe('默认 true：标 resolved 时自动收口同链更早未闭环轮次，标 closed 时整条链全部 closed'),
        actor: actorSchema,
      },
    },
    async (args) => {
      try {
        guardWrite();
        return okResult(hub.updateHandoff(args));
      } catch (e) {
        return errResult(e);
      }
    },
  );

  // 17. board_manage (tasks + file claims + branch leases)
  server.registerTool(
    'board_manage',
    {
      description:
        '统一管理看板任务、共享文件原子锁（claim/release）与分支单活跃写租约（lease_acquire/lease_release/lease_list）。',
      inputSchema: {
        action: z.enum([
          'get',
          'upsert_task',
          'claim_file',
          'release_file',
          'lease_list',
          'lease_acquire',
          'lease_release',
        ]),
        teamSlug: z.string().optional(),
        projectSlug: z.string().optional(),
        task: z
          .object({
            id: z.string().optional(),
            title: z.string().optional(),
            status: z.enum(['todo', 'in_progress', 'review', 'done', 'blocked']).optional(),
            assigneeRole: z.string().nullable().optional(),
            priority: z.enum(['low', 'normal', 'high', 'urgent']).optional(),
            notes: z.string().optional(),
            relatedHandoffId: z.string().nullable().optional(),
            expectedVersion: z.number().int().optional(),
          })
          .optional(),
        fileClaim: z
          .object({
            filePath: z.string(),
            ownerRole: z.string().optional(),
            ownerThreadId: z.string().optional(),
            note: z.string().optional(),
            force: z.boolean().optional(),
          })
          .optional(),
        branchLease: z
          .object({
            branch: z.string(),
            roleKey: z.string().optional(),
            environmentId: z.string().optional(),
            deviceLabel: z.string().optional(),
            workspacePath: z.string().optional(),
            threadId: z.string().optional(),
            headCommit: z.string().optional(),
            takeover: z.boolean().optional(),
          })
          .optional(),
        actor: actorSchema,
      },
    },
    async (args) => {
      try {
        if (args.action === 'get') {
          if (!args.teamSlug) throw new HubError(400, 'MISSING_TEAM', 'teamSlug is required for board get');
          return okResult(hub.getBoard(args.teamSlug));
        }
        if (args.action === 'lease_list') {
          return okResult({ leases: hub.listBranchLeases(args.projectSlug) });
        }
        guardWrite();
        if (args.action === 'upsert_task') {
          if (!args.teamSlug || !args.task) {
            throw new HubError(400, 'INVALID_INPUT', 'teamSlug and task are required');
          }
          return okResult(hub.upsertBoardItem({ teamSlug: args.teamSlug, ...args.task, actor: args.actor }));
        }
        if (args.action === 'claim_file') {
          if (!args.teamSlug || !args.projectSlug || !args.fileClaim) {
            throw new HubError(400, 'INVALID_INPUT', 'teamSlug, projectSlug, and fileClaim are required');
          }
          return okResult(
            hub.claimFile({
              teamSlug: args.teamSlug,
              projectSlug: args.projectSlug,
              filePath: args.fileClaim.filePath,
              ownerRole: args.fileClaim.ownerRole || args.actor?.roleKey || 'lead',
              ownerThreadId: args.fileClaim.ownerThreadId || args.actor?.threadId,
              note: args.fileClaim.note,
              force: args.fileClaim.force,
              actor: args.actor,
            }),
          );
        }
        if (args.action === 'release_file') {
          if (!args.projectSlug || !args.fileClaim?.filePath) {
            throw new HubError(400, 'INVALID_INPUT', 'projectSlug and fileClaim.filePath are required');
          }
          return okResult(
            hub.releaseFile({
              projectSlug: args.projectSlug,
              filePath: args.fileClaim.filePath,
              actor: args.actor,
            }),
          );
        }
        if (args.action === 'lease_acquire') {
          if (!args.projectSlug || !args.teamSlug || !args.branchLease) {
            throw new HubError(400, 'INVALID_INPUT', 'projectSlug, teamSlug, and branchLease are required');
          }
          return okResult(
            hub.acquireBranchLease({
              projectSlug: args.projectSlug,
              teamSlug: args.teamSlug,
              branch: args.branchLease.branch,
              roleKey: args.branchLease.roleKey || args.actor?.roleKey || 'lead',
              environmentId: args.branchLease.environmentId || args.actor?.environmentId,
              deviceLabel: args.branchLease.deviceLabel || args.actor?.deviceLabel,
              workspacePath: args.branchLease.workspacePath,
              threadId: args.branchLease.threadId || args.actor?.threadId,
              headCommit: args.branchLease.headCommit,
              takeover: args.branchLease.takeover,
              actor: args.actor,
            }),
          );
        }
        if (args.action === 'lease_release') {
          if (!args.projectSlug || !args.branchLease?.branch) {
            throw new HubError(400, 'INVALID_INPUT', 'projectSlug and branchLease.branch are required');
          }
          return okResult(hub.releaseBranchLease(args.projectSlug, args.branchLease.branch));
        }
        throw new HubError(400, 'UNKNOWN_ACTION', `Unknown action: ${String(args.action)}`);
      } catch (e) {
        return errResult(e);
      }
    },
  );

  // 18. asset_inspect (metadata + signed download/upload URL + CSV/JSON/text preview)
  server.registerTool(
    'asset_inspect',
    {
      description:
        '查看附件元信息、获取 5 分钟短时签名下载/上传 URL（用于 curl / Python / JS 脚本传输大文件而不撑爆上下文），或在线预览 CSV 表头/JSON 结构/文本前 N 行与关键字搜索。',
      inputSchema: {
        action: z.enum(['get', 'preview', 'create_upload_url', 'list']),
        id: z.string().optional().describe('附件 ID 或 URI，如 A-0001'),
        maxLines: z.number().int().min(5).max(200).optional(),
        query: z.string().optional().describe('在文本/CSV 样本中搜索关键字'),
        handoffId: z.string().optional(),
        docId: z.string().optional(),
        projectSlug: z.string().optional(),
        teamSlug: z.string().optional(),
        ttlSeconds: z.number().int().min(30).max(3600).optional(),
      },
    },
    async (args) => {
      try {
        if (args.action === 'list') {
          return okResult({
            assets: hub.listAssets({
              handoffId: args.handoffId,
              docId: args.docId,
              projectSlug: args.projectSlug,
              teamSlug: args.teamSlug,
            }),
          });
        }
        if (args.action === 'create_upload_url') {
          guardWrite();
          const signed = hub.createSignedTransferToken(
            {
              action: 'upload',
              handoffId: args.handoffId,
              docId: args.docId,
              projectSlug: args.projectSlug,
              teamSlug: args.teamSlug,
            },
            args.ttlSeconds ?? 300,
          );
          const uploadUrl = `${opts.baseUrl}/ul/${signed.token}`;
          return okResult({
            uploadUrl,
            expiresAt: signed.expiresAt,
            hint: `无需暴露主 Token，可用 curl -X POST -H "X-Filename: data.csv" -H "X-Summary: 摘要" --data-binary @./data.csv "${uploadUrl}" 上传大文件。`,
          });
        }
        if (!args.id) {
          throw new HubError(400, 'MISSING_ASSET_ID', 'id is required');
        }
        if (args.action === 'get') {
          const asset = hub.getAsset(args.id);
          if (!asset) throw new HubError(404, 'ASSET_NOT_FOUND', `Asset not found: ${args.id}`);
          const dl = hub.createSignedTransferToken({ action: 'download', assetId: asset.id }, args.ttlSeconds ?? 300);
          return okResult({
            asset,
            downloadUrl: `${opts.baseUrl}/dl/${dl.token}`,
            downloadExpiresAt: dl.expiresAt,
            cliFetchHint: `teamhub fetch ${asset.id}`,
          });
        }
        const previewRes = hub.previewAsset(args.id, { maxLines: args.maxLines, query: args.query });
        const dl = hub.createSignedTransferToken(
          { action: 'download', assetId: previewRes.asset.id },
          args.ttlSeconds ?? 300,
        );
        return okResult({
          ...previewRes,
          downloadUrl: `${opts.baseUrl}/dl/${dl.token}`,
          downloadExpiresAt: dl.expiresAt,
        });
      } catch (e) {
        return errResult(e);
      }
    },
  );

  // 19. hub_search
  server.registerTool(
    'hub_search',
    {
      description: '跨项目、跨 worktree 全文检索所有文档与交接单（支持中英文关键词）。',
      inputSchema: {
        query: z.string().min(1),
        projectSlug: z.string().optional(),
        teamSlug: z.string().optional(),
        entityType: z.enum(['doc', 'handoff', 'all']).optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
    },
    async (args) => {
      try {
        return okResult({ results: hub.search(args) });
      } catch (e) {
        return errResult(e);
      }
    },
  );

  // 20. timeline_query
  server.registerTool(
    'timeline_query',
    {
      description: '按日期区间与项目聚合交接单、决策和知识变更，专供周报汇总与项目复盘。',
      inputSchema: {
        from: z.string().optional().describe('起始日期，如 2026-12-07 或 ISO 时间'),
        until: z.string().optional().describe('截止日期，如 2026-12-11 或 ISO 时间'),
        projectSlugs: z.array(z.string()).optional(),
        teamSlug: z.string().optional(),
        includeOpen: z.boolean().optional().describe('是否包含尚未闭环的交接单，默认 true'),
      },
    },
    async (args) => {
      try {
        return okResult(hub.queryTimeline(args));
      } catch (e) {
        return errResult(e);
      }
    },
  );

  return server;
}
