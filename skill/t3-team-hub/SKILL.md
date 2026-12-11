---
name: t3-team-hub
description: 基于 t3-team-hub 中心化协作服务在 T3 Code 中建队、跨项目/跨 worktree/跨设备交接、岗位换班接棒、角色合并拆分、临时工接入、大文档渐进读取、大数据附件流转、跨项目周报汇总，以及 teamhub CLI 服务常驻、备份恢复与多库合并运维。不落盘本地 temp/team_docs/。
---

# t3-team-hub 中心化团队协作协议

本技能与 `t3-team-hub` MCP 配合使用：
- **控制面（发通知、建会话、跨设备调度）**：继续使用 T3 Code 原生工具（`t3_thread_launch`、`t3_thread_send`、`t3_thread_read` + `environmentId`）。
- **数据面（成员表、规则、职责、看板、决策、知识、交接单、附件）**：全部托管在 `t3-team-hub` 中心服务，**项目工作区不创建本地 `temp/team_docs/`**。
- **逻辑 URI 门牌号**：跨项目、跨 worktree、跨设备一律引用 `hub://team/...`、`hub://doc/...`、`hub://handoff/H-xxxx`、`hub://asset/A-xxxx`，不引用本地盘符路径。

## 0. MCP 连通检查与按需接入（与 Skill 安装无先后要求）

安装本 Skill 与注册 `t3-team-hub` MCP **不强制先后顺序**；仅当当前会话尚未挂载 `t3-team-hub` MCP 工具、或用户明确要求接入新环境/新项目时，再按客户端按需补接：
1. **T3 Code 环境（通过工具注册，不手改 `settings.json`）**：
   - 先调 `t3_mcp_servers_read`（可按需指定 `environmentId` 或 `projectId`）确认现有配置；
   - 再调 `t3_mcp_server_update` 登记 `name: "t3-team-hub"`：
     - **Remote OAuth 2.1（HTTPS 或本机 localhost，零静态密钥）**：`server: { url: "https://<hub-host>:43210/mcp" }`
     - **Remote 静态 Bearer（纯局域网 HTTP）**：先通过 `request_secret` 获取 Token，再以 `{ secretRef, prefix: "Bearer " }` 写入 `Authorization` Header（不落明文）
     - **本地 `stdio` 代理**：`server: { command: "teamhub", args: ["mcp"] }`（多 Profile 可追加 `"-p", "<profile>"`）
2. **其他 CLI / IDE 或项目级配置（Claude Code / Codex / Cursor / `.mcp.json`）**：查阅 [CLI 运维与迁移参考 §2.1](references/cli-ops.md)，按需由用户手动配置、通过 CC Switch 同步，或在获用户授权后由 Agent 协助写入。

## 1. 建队与入队（模式 A / 模式 B）

先识别协作模式：
- **模式 A（`pair` 二人轻量小队）**：当前会话任主负责（`lead`），仅拉 1 个助理（`assistant`）做只读代码审查与方案讨论；当前会话不退出。
- **模式 B（`full` 完整项目团队 / 扩员）**：独立经理（`manager`）+ 多岗位并行（`frontend` / `backend` / `fullstack` / `ui-ux` / `ops` / `reviewer`），首次建完移交经理并退出 Boot。

### 标准建队步骤
1. 调用 `hub_info` 确认中心服务连通；若团队已存在先 `team_get` 复用，不覆写历史数据。
2. 调用 `project_upsert` 与 `team_upsert`（`slug` 建议 `<project>/<branchOrStream>`，跨仓专项可填多个 `projectSlugs`）。
   - 全局规则 `hub://doc/global/rules/common-rules` 与标准岗位模板 `hub://doc/global/roles/<role>` 自动继承；仅当本小队有特殊约定时，用 `doc_put(scope="team", ...)` 写增量覆写。
3. 先读全局选型策略 `hub://doc/global/knowledge/model-policy`（若存在），再核对 T3 `orchestrator_capabilities`（本会话只查一次）及当前 `t3_worktree_status`（同分支共享 `existing_worktree`，否则绑定 `root` 或跨设备 `environmentId`）。
4. 使用 `t3_thread_launch` 创建成员顶层会话（固定 `clientRequestId` 防重）；首条消息精简（只放角色定位、≤3 条红线与必读 URI：`hub://team/<slug>`、`hub://doc/team/<slug>/rules/common-rules`、`hub://doc/team/<slug>/roles/<role>`，不粘贴全文）。
5. 立刻调用 `member_upsert` 将每个成员的 `environmentId`、`deviceLabel`、`threadId`、`threadLink`、`workspacePath`、`branch`、`modelConfig` 回填中心库；写入开发岗同步申请 `acquireBranchLease`（只读角色不申请写租约）。

## 2. 日常交接、审查链与简短通知

1. **实质内容全部写入 `handoff_create`**，明确 `type`、`summary`、`body`、`gitRef`（分支/commit/是否 push）、`refs`（文件行号）与 `assetIds`；复审或回复时传 `parentId` 自动串起 R1→R2→R3 审查链。
2. **直接使用返回的目标路由**：`handoff_create` 会查目标岗位最新绑定（含已合并角色自动重定向），直接返回 `notification`（目标 `environmentId`、`threadId`、`threadLink` 及标准 ≤3 行消息）。直接调 `t3_thread_send` 发送即可，不闲聊、不粘贴正文。
3. **复现驱动与 2～3 轮收敛**：审查结论区分「已复现真缺陷」「代码推断风险」「需真实联调项」并标注 `verdict`（`pass` / `changes_requested` / `blocked`）；2～3 轮内由主负责/经理拍板收口并把长期结论写入 `decisions/main`（`doc_put`）。
4. **规则更新**：改完规则文档后向成员发 `[规则更新] <摘要> → hub://doc/...`，成员重读后调用 `rule_ack`。

## 3. 岗位换班（长会话退休 / 跨设备 A→B 接棒）

逻辑归属绑定在 `(team, role)`，历史单据旧 `threadId` 永不修改。详见 [交接与重组协议](references/protocols.md)。

1. **代码完结点**：同机交接前先 `git commit`（未完则标 WIP/stash）；跨设备交接前必须 `git commit` + `git push`（遵循项目 push 授权）并在 `gitRef` 填 `pushed: true`。
2. **写接棒单**：调用 `handoff_create(type="接棒", ...)` 写清代码基线、进行中事项、未闭环 `H-xxxx`、已验证/未验证边界、踩坑与接棒第一步。
3. **拉新会话 & 切指针**：新会话就绪后调用 `member_rotate`（若旧端失联，新端直接 `mode="takeover"` 接管），原子切换岗位指针与分支写租约。
4. **发换班通知**：按 `member_rotate` 返回的 `notifications` 给活跃队友发 ≤3 行 `[换班]` 通知，旧会话可归档。

## 4. 角色合并 / 拆分 与 临时工（Ephemeral / Guest）

- **合并（如 `frontend` + `backend` → `fullstack`）**：调用 `role_restructure(action="merge", ...)`，旧角色标 `merged` 且保留历史不断链，未闭环单据/看板任务/文件锁自动移交，后续误发给旧角色自动重定向提醒。
- **拆分（如 `fullstack` → `frontend` + `backend`）**：调用 `role_restructure(action="split", ...)`，旧角色标 `retired`，由协调人显式传 `reassignments` 指派未完事项。
- **编外临时工**：
  - 随手新开的普通会话拿到 `hub://...` URI 即可直接只读查看，干完用 `fromRole: "guest:<label>"`（可选 `sponsoredBy`）调 `handoff_create` 交作业，**无需建正式岗位**；
  - 需多轮协作的临时打杂工用 `member_upsert(seatType="ephemeral", ...)` 挂在临时区，干完归档；服务端默认限制临时工不可改正式规则/决策/看板或抢占分支写租约。

## 5. 分支单活跃写租约

- 允许同一分支在不同电脑只读共存（助理/审查员核对 `commit SHA` 即可）。
- 同一 `(project, branch)` 原则上仅允许 1 个活跃写者；遇到 `BRANCH_LEASE_CONFLICT` 冲突时，先确认原设备是否已 `git push` 并交接，再显式 `takeover: true` 接管。

## 6. 大文档渐进读取 & 大数据/图片附件（双边不撑爆上下文）

- **大文档（>16KB / 350 行）**：`doc_get` / `handoff_get` 默认返回标题大纲、行号与开头预览；再按 `section`、`startLine/endLine` 或 `query`（服务端远程 grep）精准分段读取，避免无脑传 `full=true`。
- **大数据附件（CSV / JSON / 日志）与截图**：
  - **上传（不爆发送方）**：优先用 CLI `teamhub upload <file> --handoff H-xxxx --summary "..."`；无 CLI 时调 `asset_inspect(action="create_upload_url")` 拿 5 分钟签名 URL，用 `curl -X POST --data-binary @<file> "<uploadUrl>"` 直传。
  - **探查与本地分析（不爆接收方）**：先用 `asset_inspect(action="preview", id="A-xxxx")` 看 CSV 表头/估算行数/JSON 结构/关键字；需要跑 Python/Node 深度统计或看图时，用 `teamhub fetch A-xxxx`（或 stdio 的 `asset_fetch_local` / 签名 `downloadUrl`）落盘到 `~/.t3-team-hub/cache/<profile>/` 后再由脚本分析，只把结论写回交接单。

## 7. 跨项目周报与全局检索

- 汇总多项目周报或复盘时，直接调用 `timeline_query(from="YYYY-MM-DD", until="YYYY-MM-DD")` 获取按项目分组的交接闭环、决策与知识更新；跨项目找历史决策或经验用 `hub_search`。
- 严禁在任何文档或附件中写入明文密码、Token、私钥或生产敏感凭据。

## 8. 按需查阅参考文档（Progressive Disclosure）

- **启动消息模板、接棒单正文骨架、多 Hub 切换**：按需读取 [交接与重组协议](references/protocols.md)。
- **`teamhub` CLI 运维、后台常驻、Token/OAuth、大文件 `upload/fetch`、旧本地导入导出、热备份/恢复、离线 `inspect` 与多库 `merge-db`**：按需读取 [CLI 运维与迁移参考](references/cli-ops.md)，不要在未读参考前凭猜测拼参数，且执行 `restore` / `merge-db` 严禁跳过人工核对或直接覆盖运行中的服务库。
