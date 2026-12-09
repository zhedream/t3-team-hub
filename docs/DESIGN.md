# t3-team-hub 需求与架构设计文档

> **版本**：V1.0  
> **项目**：`t3-team-hub`  
> **技术栈**：Node.js (>=22 / 推荐 24) + TypeScript + 内置 `node:sqlite` + `@modelcontextprotocol/sdk`  
> **CLI 命令**：`teamhub`（别名 `t3-team-hub`）  
> **独立 Skill**：`$t3-team-hub`（保留原 `$t3-team-boot` 不破坏）

---

## 1. 背景与痛点

在 T3 Code 多会话协作实践中，传统的本地 `temp/team_docs/` 模式存在三类核心断层：

1. **跨 worktree 割裂**：同一仓库不同分支在不同目录（如主目录 `master` 与独立 worktree `release-a`），各自的 `temp/team_docs/` 位于 `.gitignore` 中且互不可见；规则需要重复维护，分支间变基/同步靠口头转述，删除 worktree 容易丢失历史决策与审查记录。
2. **跨项目无聚合视图**：多项目并行开发及周报/复盘汇总时，各项目的决策、审查记录与待办散落各处，缺少统一查询与跨项目派活/交接通道。
3. **跨设备路径失效**：T3 Code 已通过 Linked Environments 打通跨设备**控制面**（`t3_thread_launch` / `t3_thread_send` + `environmentId`），但文档仍在各自机器的本地磁盘上，绝对路径和盘符无法互通。
4. **大文档与大数据附件难交接**：本地路径天然支持渐进读取和脚本处理，但直接把几十 KB 文档或几十 MB CSV/日志塞进聊天或 MCP 参数会瞬间撑爆发送方和接收方的上下文。

---

## 2. 核心定位与架构边界

- **控制面仍归 T3 Code**：会话创建、消息通知唤醒、跨设备会话读写由 T3 Code 原生工具（`t3_thread_launch`、`t3_thread_send`、`t3_thread_read` + `environmentId`）负责。
- **数据面收口到 `t3-team-hub`**：所有团队元数据、角色规则、看板、决策、知识、交接单与附件全部集中托管到单一中心 HTTP 服务，**项目工作区默认不再落地本地 `team_docs/`**。
- **纯中心化，不搞分布式**：中心服务是唯一真相库；联网即读写，断网即明确报错，不做离线本地多主缓存和冲突合并（CRDT），保持架构极简、零脑裂。
- **部署位置无关**：中心服务监听标准 `HOST:PORT`（默认 `127.0.0.1:43210`，跨机运行设 `--host 0.0.0.0`），跑在本机、局域网主力机、Tailscale 节点或云服务器（配 HTTPS 反代）均为同一份程序与同一套协议。

---

## 3. 系统拓扑与四件套分工

```text
  [本机 Agent]   [局域网/跨设备 Agent]   [云端 Agent]   [人用浏览器]
       │                  │                  │              │
       └──────────────────┴──────────────────┴──────────────┘
                          ▼  HTTP(S) + Bearer Token
        ┌──────────────────────────────────────────────────────┐
        │  t3-team-hub Server (Node 24 + TS + node:sqlite)     │
        │                                                      │
        │  ├─ /mcp         Streamable HTTP MCP（AI 主力入口）   │
        │  ├─ /api/v1/*    REST API + 流式附件上传/下载         │
        │  ├─ /dl/:sig     5 分钟短时签名下载/上传通道           │
        │  └─ /            轻量 Web 看板（人审阅 / 管理 / 导出）│
        │                        │                             │
        │                        ▼                             │
        │         ~/.t3-team-hub/server/teamhub.db (WAL+FTS5)  │
        │         ~/.t3-team-hub/server/blobs/<sha256>         │
        └──────────────────────────────────────────────────────┘
                                 ▲
           (可选：CLI `teamhub mcp` 提供 stdio → HTTP 代理与直落缓存)
```

| 组件 | 面向对象 | 职责 |
| --- | --- | --- |
| **中心服务 (`teamhub server`)** | 全局底座 | SQLite 持久化、FTS5 检索、附件存储、Token 鉴权、写边界校验、乐观锁、暴露 `/mcp` + `/api/v1/*` + `/dl/*` + Web 面板 |
| **Remote HTTP MCP (`/mcp`)** | 所有 AI Agent（首选） | 零安装跨设备接入；提供克制高内聚工具集；支持大文档防爆大纲与渐进分段读；提供短时签名链接 |
| **CLI (`teamhub` / `t3-team-hub`)** | 人 / 脚本 / 老端 | `server/status/stop/token` 服务运维、`profile` 多 Hub 管理、`mcp` stdio 桥接、`upload/fetch` 大文件通道、`import-local/export` 迁移归档、`install-skill` 安装技能 |
| **Web 面板 (`/`)** | 人（上帝视角） | 浏览全部项目/小队/成员（含 `t3-thread://` 链接）、折叠审查链、在线编辑规则与文档、上传/预览附件、跨项目周报时间线与全文搜索 |
| **独立 Skill (`$t3-team-hub`)** | AI 协作协议 | 串联 Team Hub MCP 与 T3 `t3_thread_*`；规定建队（模式 A/B）、换班接棒、角色合并/拆分、临时工接入、2～3 轮审查收敛、大文件双边不爆上下文规程 |

---

## 4. 本地目录与多 Hub Profile

所有本地配置、服务数据与客户端缓存统一收口在用户主目录 `~/.t3-team-hub/` 下：

```text
~/.t3-team-hub/
├── config.json              # 多 Hub Profile 配置（支持同时连个人云端、公司局域网、本机测试等）
├── server/                  # 仅在运行中心服务的机器上存在
│   ├── teamhub.db           # SQLite 主库（WAL + FTS5）
│   ├── blobs/               # 附件实体（按 sha256 去重）
│   └── runtime.json         # 运行中 PID、监听地址、启动时间
└── cache/                   # 客户端 fetch 下来的本地缓存
    └── <profile>/           # 按 profile 隔离，避免不同 Hub 同编号撞车
        └── A-0015_metrics.csv
```

`config.json` 示例：

```json
{
  "defaultProfile": "local",
  "profiles": {
    "local": { "url": "http://127.0.0.1:43210", "token": "th_..." },
    "team-lan": { "url": "http://192.0.2.10:43210", "token": "th_..." },
    "personal-cloud": { "url": "https://hub.example.com", "token": "th_..." }
  }
}
```

- CLI 默认使用 `defaultProfile`，可通过 `-p <profile>` / `TEAMHUB_PROFILE` 随时切换；
- T3 Code 可通过 `t3_mcp_server_update` 配置全局默认 Hub 或按 `projectId` 为特定项目绑定独立 Hub；
- **双模式鉴权并存**（面向个人多设备或信任的小团队，不做多账号注册与复杂 RBAC）：
  1. **静态 Bearer Token 模式**：一个全局主 Token（读写 `th_...`）+ 可选一个只读 Token（`thr_...`），支持 `teamhub token --rotate` 轮换；
  2. **MCP OAuth 2.1 模式**：完整支持 RFC 9728（`/.well-known/oauth-protected-resource`）、RFC 8414（`/.well-known/oauth-authorization-server`）、RFC 7591（动态客户端注册 `/oauth/register`）、OAuth 2.1 PKCE S256（`/oauth/authorize` 浏览器批准页 + `/oauth/token` 换票与刷新令牌轮换）及 RFC 7009（`/oauth/revoke`），OAuth 票据仅以 SHA-256 哈希落盘 SQLite，支持在 Web 看板按单个设备/会话撤销授权。

---

## 5. 四层数据模型与 URI 规范

### 5.1 URI 门牌号规范（彻底脱离盘符与本地路径）

- 团队：`hub://team/<teamSlug>`（建议格式 `<projectSlug>/<stream>`，如 `acme-web/release-a`）
- 文档：`hub://doc/<scope>/<key>`
  - Global：`hub://doc/global/rules/common-rules`
  - Project：`hub://doc/project/<projectSlug>/knowledge/api-contract`
  - Team：`hub://doc/team/<teamSlug>/roles/lead`
- 交接单：`hub://handoff/H-0001`
- 附件：`hub://asset/A-0001`

### 5.2 四层实体结构

1. **Global 层**：
   - 预置默认共同规则模板与各标准岗位模板（`common-rules`、`lead`、`assistant`、`manager`、`frontend`、`backend`、`ui-ux`、`ops`、`reviewer`），改一次全团队默认继承；
   - 跨项目通用知识（部署规范、服务器拓扑、通用约定）。
2. **Project 层**（如 `acme-web`、`acme-api`、`ops-console`）：
   - `knowledge/*`：同项目所有 worktree 天然共享；
   - `decisions/*`：项目级决策记录（带时间、决策人、影响范围）。
3. **Team / Stream 层**（如 `acme-web/master`、`acme-web/release-a`）：
   - 支持模式 A（二人轻量小队）与模式 B（完整项目团队），可关联 1 个或多个项目；
   - **岗位与会话解耦**：
     - `team_roles`（逻辑岗位）：`roleKey`、`seatType`（`permanent` 正式岗位 / `ephemeral` 编外临时工）、`status`（`active | standby | retired | merged`）、`replacedByRole`、`splitInto`、`sponsoredBy`、`expiresAt`、`currentBindingId`；
     - `member_bindings`（执勤会话历史与当前指针）：`environmentId`、`deviceLabel`、`threadId`、`threadLink`、`workspacePath`、`branch`、`modelConfig`、`status`（`active | retired`）、`rotatedFromHandoffId`；
   - `roles/*` 文档支持 **Global 模板继承 + Team 增量覆写**，带整数 `version` 及 `rule_acks` 成员已读回执表；
   - `board_items` 任务看板 + `file_claims` 共享文件原子认领锁。
4. **Handoff 层（全局流转核心）**：
   - 全局递增短编号 `H-0001`；
   - 逻辑收发方为 `(fromTeam, fromRole)` → `(toTeam, toRole)`，**天然支持同队、跨 worktree、跨项目、跨设备**；
   - 同时保存当时的 `fromThreadId / toThreadId` 作为不可变历史审计快照；
   - 支持 `type`：`派活 | 待审 | 审查结果 | 讨论 | 回复 | 交接 | 接棒 | 合并 | 决策 | 规则更新 | 阻塞`；
   - 支持审查链 `chainId / parentId / round` 与分级结论 `verdict`（`pass | changes_requested | blocked`）；
   - 状态流转：`open → acked → resolved → closed`；
   - 结构化扩展字段：`gitRef`（`{ branch, commit, pushed, dirtyNote }`）、`refs`（关联文件路径/行号/外链）、`assetIds`（挂载附件）。
   - 写入成功后，服务端直接查询目标岗位最新绑定，返回 `targetBinding`（含 `environmentId`、`threadId`、`threadLink`）及标准 ≤3 行 `t3_thread_send` 通知文本。

---

## 6. 关键机制与边界约束

### 6.1 岗位换班（长会话退休 / 跨电脑接棒）规范

- **换班不动历史**：旧交接单中的 `fromThreadId / toThreadId` 为只读历史快照，永不篡改；新会话接棒后自动继承该岗位下所有未闭环单据、看板任务、文件锁与写权限。
- **代码完结点规范**：
  - 同机换班：先 `git commit` 形成完结点（或明确登记 WIP/stash）；
  - 跨设备换班：必须 `git commit` + `git push`（遵守 push 授权），并在 `接棒` 单的 `gitRef` 中登记 `branch`、`commit`、`pushed: true`。
- **标准 4 步换班**：
  1. 旧会话封盘代码并创建 `type="接棒"` 交接单（含代码基线、进行中状态、未闭环 `H-xxxx`、已验证/未验证边界、踩坑与下一步）；
  2. 拉起新会话，首条提示只传 `hub://team/...` 与 `hub://handoff/H-xxxx`；
  3. 调用 `member_rotate` 原子切换指针（若旧端失联，支持 `mode="takeover"` 紧急接管）；
  4. 给同队活跃成员发 ≤3 行 `[换班]` 通知，旧会话可归档。

### 6.2 角色合并与拆分

- **合并（如 `frontend` + `backend` → `fullstack`）**：调用 `role_merge`，旧角色标 `merged` 且 `replacedByRole="fullstack"`，未闭环 Handoff、未完成任务与活跃文件锁自动移交至目标角色，并生成合并交接单；后续若有人误向旧角色发单，服务端自动提示/重定向。
- **拆分（如 `fullstack` → `frontend` + `backend`）**：调用 `role_split`（或退休旧角色 + 新建子角色），旧角色标 `retired` 并记录 `splitInto`，未完任务由协调人显式重新指派。

### 6.3 编外临时工（`ephemeral` / `guest`）

- **免注册即用**：随手新开的普通会话只要连上 Hub MCP，即可直接只读任意 `hub://...` 资源，并可使用 `fromRole: "guest:<label>"`（可选 `sponsoredBy`）投递成果交接单。
- **短期挂编**：需多轮来回时可登记为 `seatType="ephemeral"` 成员，在团队视图中折叠归类，干完一键销编，不污染正式岗位表。
- **安全限权**：`ephemeral` / `guest` 默认只允许只读、发自己署名的 `handoff`、上传附件，禁止修改 `roles` / `decisions` / `board` 或抢占分支写租约。

### 6.4 同分支跨设备 Worktree 约束：单活跃写租约

- **不禁止硬盘共存只读**：允许不同机器同时检出同一分支供只读审查或后续切换。
- **约束单活跃写者**：`branch_leases` 表对每个 `(projectSlug, branch)` 维护当前唯一活跃写持有者（`environmentId`、`deviceLabel`、`workspacePath`、`teamSlug`、`roleKey`、`headCommit`）。
- 新设备尝试作为写者绑定同一分支时，若已有他机活跃租约，默认返回冲突警告并展示持有者及最后 commit；确认已 push/交接后，通过 `member_rotate` 平滑移交或显式 `takeover: true` 抢占。只读角色不受限。

### 6.5 大文档渐进式读取 & 大附件双边不爆上下文

1. **通知与列表永远只传指针/摘要**：不直接塞全文。
2. **大 Markdown 防爆保护（默认阈值 16KB / 350 行）**：
   - 小于阈值：`doc_get` / `handoff_get` 直接返全文；
   - 超过阈值：默认返回总大小、总行数、**自动解析的 Markdown 标题大纲（带起止行号）**与开头预览；Agent 可再按 `startLine/endLine`、`section`（章节标题）或 `query`（服务端远程 grep）精准拉取，或显式传 `full: true`。
3. **附件与大数据文件（双边不进 LLM 上下文）**：
   - 上传走流式 HTTP（`POST /api/v1/assets` 或 `teamhub upload` 或 Web 面板拖拽），不把大文件内容塞进 MCP JSON 参数；
   - 服务端提供 `asset_preview`（文本前 N 行、CSV 表头/行数、JSON 顶层结构、关键词搜索）；
   - 需要给本机 Python / Node 脚本做深度分析或看大图时，通过 `teamhub fetch A-0015` 或 5 分钟短时签名 URL（`/dl/:sig`）流式下载到 `~/.t3-team-hub/cache/<profile>/`，拿本地路径直接运算，只把结论写回交接单。

### 6.6 写边界与并发安全

- **服务端写边界校验**：写操作声明 `actor`（`teamSlug`, `roleKey`, 可选 `threadId`）。`assistant`、`reviewer`、`ephemeral`、`guest` 仅允许写自己署名的 `handoff`、`rule_ack` 与上传附件，修改 `roles` / `decisions` / `board` / 他人单据默认拒绝（可显式 `adminOverride: true` 供用户/管理员在 Web/CLI 豁免）。
- **乐观锁**：更新 `doc` 与 `board` 支持 `expectedVersion`，版本不匹配时返回 `409 VERSION_CONFLICT` 及当前最新版本，防止并发静默覆盖。
- **内容安全红线**：文档与附件禁止写入明文密码、API Secret、私钥或生产敏感凭据。

### 6.7 明确 V1 不做（兵来将挡）

- 多用户账号注册与复杂 RBAC 权限树；
- 源码自动同步或替代 Git；
- 离线本地写入与 CRDT 冲突合并；
- 自建 WebSocket/MQ 替代 T3 的 `t3_thread_send`；
- 复杂 DAG 审批流工作流引擎。

---

## 7. MCP 工具集与 CLI 清单

### 7.1 MCP 工具（16 个高内聚工具）

| 分组 | 工具名 | 说明 |
| --- | --- | --- |
| 基础 | `hub_info` | 查看当前 Hub 概览、项目与活跃团队计数 |
| 项目/团队 | `project_upsert` / `project_list` | 登记与列出项目 |
| | `team_upsert` / `team_get` | 创建/更新小队，或一次拉齐成员表、临时工、分支租约、文档索引与未闭环单据 |
| 成员/岗位 | `member_upsert` | 登记正式岗位或 `ephemeral` 临时工绑定 |
| | `member_rotate` | 岗位换班（长会话退休/跨设备接棒/紧急接管），自动迁移未闭环资产与分支租约 |
| | `role_restructure` | 角色合并（`merge`）或拆分退休（`split`），自动处理未闭环单据与防呆映射 |
| 文档/规则 | `doc_list` / `doc_get` / `doc_put` | 四层文档列表、支持 Global→Team 继承与大文档渐进读取、带乐观锁与版本历史写入 |
| | `rule_ack` | 成员重读规则后提交版本已读回执 |
| 交接单 | `handoff_create` / `handoff_list` / `handoff_get` / `handoff_update` | 创建交接单（直接回传目标 `environmentId/threadId` 和 ≤3 行通知文本）、摘要列表、渐进/整链读取、状态流转 |
| 看板/租约 | `board_get` / `board_upsert` | 任务看板更新、共享文件原子认领/释放（`claim/release`）、分支写租约查询/移交 |
| 附件 | `asset_get` / `asset_preview` | 查询附件元信息与 5 分钟短时签名下载/上传链接；预览文本/CSV/JSON 结构与搜索 |
| 检索/周报 | `hub_search` / `timeline_query` | 全文检索（FTS5）与跨项目时间线聚合（周报/复盘专用） |

*(注：在本地 stdio 代理模式 `teamhub mcp` 下，额外暴露 `asset_fetch` / `asset_upload_local` 便捷工具直接读写本机 `~/.t3-team-hub/cache/<profile>/`。)*

### 7.2 CLI 命令（`teamhub` / `t3-team-hub`）

- `teamhub server [--host 127.0.0.1] [--port 43210] [--data <dir>] [--token <token>]`
- `teamhub status` / `teamhub stop` / `teamhub token [--rotate]`
- `teamhub profile list | add <name> <url> <token> | use <name> | remove <name>`
- `teamhub mcp [--profile <name>]`（stdio 代理模式）
- `teamhub upload <filePath> [--handoff H-0001 | --doc <uri>] [--summary "..."] [-p <profile>]`
- `teamhub fetch <A-0001 | H-0001 | hub://...> [--out <path>] [-p <profile>]`
- `teamhub import-local <localTeamDocsDir> --project <slug> --team <slug> [-p <profile>]`
- `teamhub export --out <dir> [--project <slug>] [--team <slug>] [-p <profile>]`
- `teamhub backup --out <dir|file.tar.gz> [--include-config] [--data <dir>]`（SQLite `VACUUM INTO` 在线热备份 + `blobs/` + `manifest.json` 校验）
- `teamhub restore <dir|file.tar.gz> [--with-config] [--force] [--data <dir>]`（校验完整性 + 恢复前自动留 `server.pre-restore-*` 安全快照）
- `teamhub inspect <db|dir|file.tar.gz>`（纯离线只读查看任意库/备份/合并产物，不起服务）
- `teamhub merge-db <src1> <src2> [src3...] [--out <newDir>] [--dry-run] [--doc-strategy latest|keep-first|side-by-side] [--open]`（多库顺序合并到独立新目录，保留 `<src1>` 短号并重映射其余库短号与正文 URI 引用，产出 `merge-report.json` / `merge-report.md` 与零服务单文件离线只读预览页 `preview.html`，绝不自动恢复线上库）
- `teamhub install-skill [--agent agents|codex|claude|cursor|gemini|cc-switch|all] [--dir <path>] [--copy]`（默认以软链/Windows Junction 安装到 `~/.agents/skills/t3-team-hub`） / `teamhub skill-status`（反向查询所有已安装位置与软链状态） / `uninstall-skill [--all-installed]`
- `teamhub teams` / `teamhub handoffs [--open]` / `teamhub timeline --from <date> [--to <date>]`

---

## 8. V1 验收标准

1. **存储与并发**：SQLite WAL + FTS5 正常落盘，乐观锁冲突返回 `409`，历史版本完整可查。
2. **岗位解耦与生命周期**：验证 `member_rotate`（含跨设备与 `takeover`）、`role_restructure`（合并 `frontend+backend→fullstack` 及拆分）、`ephemeral/guest` 临时工读写与写边界拒绝、分支单活跃写租约拦截与显式接管。
3. **大文档与附件**：验证 >16KB 文档自动触发防爆大纲 + 行号/章节/关键词渐进读取；验证流式上传/下载、短时签名 URL、CSV/JSON/文本预览及 `teamhub fetch` 缓存落盘。
4. **多协议互通**：通过官方 MCP Client SDK 实测 Remote Streamable HTTP `/mcp` 与 `teamhub mcp` stdio 代理双通道全工具调用通过；REST API 与 Web 面板可用。
5. **真实数据迁移**：使用实际本地 `temp/team_docs/` 目录验证 `import-local` 导入与 `export` 导出闭环。
6. **工程质量**：`tsc --noEmit`、`pnpm build`、`pnpm test` 全部通过。
