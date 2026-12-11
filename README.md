# t3-team-hub

面向 T3 Code 多会话协作的**中心化团队文档与交接中枢**（Node 24 + TypeScript + 内置 `node:sqlite`）：

- **告别本地 `temp/team_docs/`**：解决跨 worktree、跨项目、跨设备的文档割裂与路径失效。
- **一套中心 HTTP 服务，四个切面**：
  1. **Remote Streamable HTTP MCP (`/mcp`)**：AI Agent 首选入口，跨设备零安装，填 URL + Token 即连。
  2. **REST API + 短时签名大文件通道 (`/api/v1/*`, `/dl/:sig`, `/ul/:sig`)**：大文档渐进分段读，大数据附件流式传输，双边不撑爆 LLM 上下文。
  3. **CLI (`teamhub` / `t3-team-hub`)**：服务运维、多 Hub Profile 管理、stdio MCP 代理 (`teamhub mcp`)、流式 `upload`/`fetch`、旧本地 `temp/team_docs/` 一键迁移 (`import-local`) 与归档导出 (`export`)。
  4. **轻量 Web 看板 (`/`)**：浏览器一站式查看项目、小队成员表与换班历史、审查链、文档版本历史、附件预览与跨项目周报时间线。
- **独立 Skill (`$t3-team-hub`)**：保留原 `$t3-team-boot` 不破坏，完整规范建队、换班接棒、角色合并拆分、临时工、分支写租约与大文件流转。

详细需求与架构说明见 [docs/DESIGN.md](docs/DESIGN.md)。

---

## 快速开始

需要 **Node.js >= 22.13**（推荐 Node 24，使用内置 `node:sqlite` 零原生编译依赖）与 `pnpm`。

```powershell
pnpm install
pnpm build
pnpm add -g link:.

# 后台无黑窗常驻启动（推荐；已运行会自动复用；加 --open 自动打开浏览器看板）
teamhub start --host 0.0.0.0 --port 43210 --show-token

# 常用守护管理（Windows 也可直接双击仓库根目录 start.cmd / stop.cmd）
teamhub status
teamhub logs
teamhub restart
teamhub stop
teamhub open

# 前台运行（适用于 Docker / systemd / pm2 或调试）
teamhub server --host 0.0.0.0 --port 43210
```

首次启动会自动初始化 `~/.t3-team-hub/config.json` 与 `~/.t3-team-hub/server/teamhub.db` 并生成默认 Bearer Token。

- **Web 看板**：打开 `http://<中心地址>:43210/`，粘贴 Token 即可接入（支持在「OAuth 授权管理」页一键撤销单个已授权设备）。
- **Remote MCP 接入（支持两套授权模式并存）**：
  - **模式 A：静态 Bearer Token（局域网纯 HTTP / 脚本 / 简单配置最稳）**
    - URL：`http://<中心地址>:43210/mcp`
    - Header：`Authorization: Bearer <主Token或只读Token>`
  - **模式 B：标准 MCP OAuth 2.1（PKCE S256 + 动态客户端注册 + 刷新令牌轮换）**
    - 在支持 OAuth 的 MCP 客户端里**只填 URL**（`http://127.0.0.1:43210/mcp` 或公网 `https://<域名>/mcp`），不填 Header；
    - 客户端通过 `401 WWW-Authenticate` 自动发现 `/.well-known/oauth-protected-resource` 与 `/.well-known/oauth-authorization-server` → 自动注册客户端（`/oauth/register`）→ 弹出浏览器批准页（`/oauth/authorize`，已登录 Web 看板时自动回填 Token，点一下「批准授权」即可）→ 换取 24h 访问票据 + 30d 滚动刷新票据（`/oauth/token`）；
    - 注意：本机 `127.0.0.1` / `localhost` 允许 HTTP；跨机 OAuth 多数客户端要求前置 Nginx/Caddy HTTPS 证书，纯局域网 HTTP IP 建议直接使用模式 A（静态 Bearer Token）。
- **本地 stdio MCP 代理（老客户端或需要直接落盘到本地缓存时）**：
  ```powershell
  teamhub mcp -p local
  ```

---

## 常用 CLI 命令

```powershell
# 查看 / 轮换 Token（支持额外生成只读 Token）
teamhub token
teamhub token --readonly
teamhub token --rotate

# 管理多个 Hub Profile（如个人云端 + 公司局域网 + 本机）
teamhub profile add team-lan http://192.0.2.10:43210 th_xxx
teamhub profile add personal https://hub.example.com th_yyy
teamhub profile list
teamhub profile use team-lan

# 上传与拉取大文件（流式 HTTP，不进 LLM 上下文；缓存位于 ~/.t3-team-hub/cache/<profile>/）
teamhub upload ./metrics.csv --handoff H-0001 --summary "12月质控原始数据"
teamhub fetch A-0001
teamhub fetch H-0001

# 一键迁移现有本地 temp/team_docs/ 到中心库 & 按需导出 Markdown
teamhub import-local /path/to/acme-web/temp/team_docs --project acme-web --team acme-web/master --branch master
teamhub export --out ./archive --project acme-web

# 在线热备份 / 跨机恢复（支持目录或 .tar.gz 单包，恢复前自动保留旧库安全快照）
teamhub backup --out ./hub-backup.tar.gz
teamhub restore ./hub-backup.tar.gz

# 纯离线只读检视任意 .db / 备份包 / 合并产物（不启动任何服务）
teamhub inspect ./hub-backup.tar.gz

# 多库合并（A + B + ... -> 独立新目录，绝不自动恢复；支持 --dry-run 对比预演与离线 preview.html 只读预览）
teamhub merge-db ./backup-a ./backup-b --dry-run
teamhub merge-db ./backup-a ./backup-b --out ./merged-preview --doc-strategy latest --open
# 人工确认 merged-preview/preview.html 与 merge-report.md 无误后，再手动执行恢复：
teamhub stop
teamhub restore ./merged-preview

# 终端速查
teamhub teams
teamhub handoffs --open
teamhub timeline --from 2026-12-07 --until 2026-12-11

# 安装独立技能 $t3-team-hub（仅管理 Skill 软链，不修改宿主 MCP 配置文件；与 MCP 注册无先后要求）
# 默认以标准目录符号链接（Windows 优先 SymbolicLink，未开开发者模式时自动回退 Junction）挂载到 ~/.agents/skills/t3-team-hub
teamhub install-skill
# 个别不支持 ~/.agents 的 Agent 再按需指定：codex | claude | cursor | gemini | cc-switch | all 或 --dir <路径>
teamhub install-skill --agent codex
# 反向查询所有已安装位置、软链类型 (linkKind) 与有效状态
teamhub skill-status
# 卸载（仅移除软链，不删源码）
teamhub uninstall-skill --all-installed
```

---

## 开发与测试

```powershell
pnpm check   # tsc --noEmit 类型检查
pnpm build   # 编译 dist/
pnpm test    # 单元、权限、并发、MCP (HTTP + stdio)、大文件与迁移端到端测试
```
