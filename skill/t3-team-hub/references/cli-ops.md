# `teamhub` CLI 运维、大文件传输与数据迁移参考（按需加载）

> 仅在需要执行**服务启停、Token/OAuth 维护、多 Hub Profile 管理、大文件流式上传/拉取、旧 `temp/team_docs/` 迁移、备份恢复或多库合并**时查阅本文件。主命令 `teamhub` 与 `t3-team-hub` 等价。

---

## 1. 服务常驻与生命周期（无黑窗后台守护）

```powershell
# 后台常驻启动（已运行自动复用；加 --open 自动免输 Token 打开 Web 看板）
teamhub start --host 0.0.0.0 --port 43210
teamhub start --host 0.0.0.0 --port 43210 --open --show-token

# 常用运维
teamhub status                # 查看 PID、健康检查、监听与局域网地址
teamhub logs --lines 80       # 查看 ~/.t3-team-hub/server/server.stdout/stderr.log
teamhub open                  # 一键在默认浏览器打开 Web 看板
teamhub restart               # 重启后台服务（轮换 Token 或升级构建后执行）
teamhub stop                  # 停止后台服务

# 前台模式（Docker / systemd / pm2 或调试时使用）
teamhub server --host 0.0.0.0 --port 43210
```

---

## 2. Token 鉴权与双模式（静态 Bearer + OAuth 2.1）

```powershell
teamhub token                       # 查看当前 readwrite / readonly Token
teamhub token --rotate              # 轮换主 Token（需 teamhub restart 生效）
teamhub token --readonly            # 生成可选的只读 Token
teamhub token --readonly --rotate   # 轮换只读 Token
```

- **静态 Bearer 模式**：Remote MCP 配 `url: http(s)://<host>:43210/mcp` + `Authorization: Bearer <token>`（局域网纯 HTTP / 脚本最稳）。
- **OAuth 2.1 模式**：MCP 客户端**仅填 URL、不填 Header**即可自动发现 `/.well-known/oauth-protected-resource` 并弹浏览器批准授权；单设备撤销在 Web 看板「OAuth 授权管理」页完成。本机 `127.0.0.1/localhost` 允许 HTTP，跨机 OAuth 多数客户端要求前置 HTTPS。

### 2.1 各客户端 MCP 注册方式速查（可选，与 Skill 安装无先后要求）

1. **T3 Code（全局 / 跨设备 `environmentId` / 单项目 `projectId`）**
   - 可在 T3 设置页手动添加，或由 Agent 调用 `t3_mcp_servers_read` + `t3_mcp_server_update` 写入（勿手改 `settings.json`）：
     - OAuth 2.1 Remote：`{ "name": "t3-team-hub", "server": { "url": "https://<hub-host>:43210/mcp" } }`
     - 静态 Bearer Remote（配合 `request_secret`）：`{ "name": "t3-team-hub", "server": { "url": "http://<lan-ip>:43210/mcp", "headers": { "Authorization": { "secretRef": "<ref>", "prefix": "Bearer " } } } }`
     - 本地 `stdio` 代理：`{ "name": "t3-team-hub", "server": { "command": "teamhub", "args": ["mcp"] } }`
2. **Claude Code CLI（全局 `~/.claude.json` 或项目根目录 `.mcp.json`）**
   - OAuth / HTTP：`claude mcp add --transport http t3-team-hub https://<hub-host>:43210/mcp`（`-s user` 全局 / `-s project` 项目级 `.mcp.json`）
   - 本地 `stdio`：`claude mcp add --transport stdio t3-team-hub -- teamhub mcp`
3. **Codex CLI（`~/.codex/config.toml`）**
   - HTTP：`[mcp_servers.t3-team-hub]` + `url = "https://<hub-host>:43210/mcp"`（或使用 `command = "teamhub"`、`args = ["mcp"]`）
4. **Cursor（`~/.cursor/mcp.json` 或项目 `.cursor/mcp.json`） / CC Switch**
   - Remote HTTP：`{ "mcpServers": { "t3-team-hub": { "url": "https://<hub-host>:43210/mcp" } } }`
   - 独立 CLI 多端同步可在 CC Switch 的 MCP 面板统一勾选；在 T3 Code 中已配同名全局服务时，底层 Provider 无需重复配置。

---

## 3. 多 Hub Profile 管理（`~/.t3-team-hub/config.json`）

```powershell
teamhub profile list
teamhub profile add team-lan http://192.0.2.10:43210 <token>
teamhub profile add personal https://hub.example.com <token>
teamhub profile use team-lan
teamhub profile remove <name>
```

- 任意客户端命令均可加 `-p <profile>` 或设环境变量 `TEAMHUB_PROFILE=<profile>` 临时切换目标中心库。
- 本地缓存自动按 `~/.t3-team-hub/cache/<profile>/` 隔离，不同 Hub 同短号不冲突。

---

## 4. 大文件上传 / 拉取 与 本地 stdio 代理

```powershell
# 流式上传大文件/截图（文件内容不经过 LLM 上下文）
teamhub upload ./metrics.csv --handoff H-0001 --summary "12月质控原始数据" [-p <profile>]

# 拉取附件、交接单或文档到本地缓存（供 Python / Node 脚本处理）
teamhub fetch A-0001 [-p <profile>]
teamhub fetch H-0001 --out ./local-copy.md [-p <profile>]
teamhub fetch hub://doc/acme-web/knowledge/api-contract [-p <profile>]

# 为仅支持 stdio 的客户端启动本地代理（额外暴露 asset_fetch_local / asset_upload_local）
teamhub mcp [-p <profile>]
```

---

## 5. 旧本地 `temp/team_docs/` 导入与 Markdown 归档导出

```powershell
# 先 --dry-run 预演识别的成员、文档与历史交接单
teamhub import-local <本地team_docs目录> --project <projectSlug> --team <teamSlug> --branch <branch> --dry-run

# 确认后正式导入
teamhub import-local <本地team_docs目录> --project <projectSlug> --team <teamSlug> --branch <branch>

# 按需导出干净的 Markdown 归档
teamhub export --out ./archive [--project <slug>] [--team <slug>] [-p <profile>]
```

---

## 6. 在线热备份、安全恢复、离线检视与多库合并

### 备份与恢复（A → C 迁移）
```powershell
# 在线热备份（SQLite VACUUM INTO，不用停服务；支持目录或 .tar.gz）
teamhub backup --out ./hub-backup.tar.gz [--include-config] [--data <dir>]

# 恢复前必须先停服；恢复时自动校验完整性并生成 server.pre-restore-* 安全快照
teamhub stop
teamhub restore ./hub-backup.tar.gz [--with-config] [--data <dir>]
teamhub start --host 0.0.0.0 --port 43210
```

### 纯离线只读检视（不起服务）
```powershell
teamhub inspect <teamhub.db | backupDir | backup.tar.gz | mergedDir>
```

### 多库合并（A + B + ... → 独立新目录，绝不自动恢复）
- **安全红线**：
  - 禁止将 `--out` 指向正在使用的 `~/.t3-team-hub/server/`；
  - `merge-db` **不会自动恢复或修改任何源库与线上库**，也不启动 HTTP/MCP 服务；
  - 首个源库 `<src1>` 保留原短号，其余源库自动顺延重映射短号并重写正文 `hub://` 引用；OAuth 票据默认不合并。
- **推荐流程**：
  ```powershell
  # 1. 纯对比预演（零写盘，检查冲突 Diff 与短号映射）
  teamhub merge-db <src1> <src2> [src3...] --dry-run

  # 2. 合并到全新独立目录，并可选 --open 打开单文件离线 preview.html 核对
  teamhub merge-db <src1> <src2> [src3...] --out ./merged-preview --doc-strategy latest --open
  # --doc-strategy 可选: latest（默认，较旧保留进历史版本）| keep-first | side-by-side（旁路文档）

  # 3. 人工确认 merge-report.md 与 preview.html 无误后，再显式手动恢复
  teamhub stop
  teamhub restore ./merged-preview
  teamhub start --host 0.0.0.0 --port 43210
  ```

---

## 7. 终端速查与技能安装（默认软链 + 反向查询）

```powershell
teamhub teams [-p <profile>]
teamhub handoffs [--open] [--grouped] [--team <slug>] [-p <profile>]
teamhub cleanup-zombies [--dry-run] [-p <profile>]   # 幂等清理已有后续轮次的历史僵尸交接单
teamhub timeline --from 2026-12-07 --until 2026-12-11 [-p <profile>]

# 默认以标准目录符号链接（Windows 优先 SymbolicLink，未开开发者模式时自动回退 Junction）挂载到 ~/.agents/skills/t3-team-hub，仓库更新自动生效
teamhub install-skill
# 个别不支持 ~/.agents 的 Agent 或版本再按需指定安装（支持 codex|claude|cursor|gemini|cc-switch|all 或 --dir；禁止 --dir 与源码 skill/ 目录重叠）
teamhub install-skill --agent codex
teamhub install-skill --dir D:\custom-agent\skills
# 如确实需要独立副本而非软链，加 --copy

# 反向查询：结合安装登记表 (~/.t3-team-hub/skill-installs.json) + 全标准目录实时扫描，列出所有安装位置、链接类型 (linkKind) 与状态
teamhub skill-status

# 卸载（仅移除软链，绝不触碰仓库源码）
teamhub uninstall-skill
teamhub uninstall-skill --all-installed
```
