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

- **Web 看板**：打开 `http://<中心地址>:43210/`，粘贴 Token 即可接入。
- **Remote MCP 接入（T3 Code / 云端 Agent 推荐）**：
  - URL：`http://<中心地址>:43210/mcp`（云服务器建议前置 Nginx/Caddy HTTPS 反代）
  - Header：`Authorization: Bearer <token>`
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

# 终端速查
teamhub teams
teamhub handoffs --open
teamhub timeline --from 2026-12-07 --until 2026-12-11

# 安装独立技能 $t3-team-hub
teamhub install-skill --agent all
```

---

## 开发与测试

```powershell
pnpm check   # tsc --noEmit 类型检查
pnpm build   # 编译 dist/
pnpm test    # 单元、权限、并发、MCP (HTTP + stdio)、大文件与迁移端到端测试
```
