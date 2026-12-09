# AGENTS.md — t3-team-hub 开发章程

- **架构红线**：
  - 纯中心化单一事实源（SQLite WAL + FTS5），不做离线本地写缓存或 CRDT 合并。
  - 岗位 `(team, role)` 与执勤会话 `(environmentId, threadId)` 严格解耦；历史交接单中的 `fromThreadId / toThreadId` 为不可变审计快照。
  - 所有文档/交接单超过防爆阈值（默认 16KB / 350 行）默认返回大纲与行号，支持渐进式读取。
  - 大附件与图片通过 HTTP 流式上传/下载或 5 分钟短时签名链接流转，不塞进 LLM/MCP 大 JSON 参数。
  - 禁止在文档或附件中写入明文密码、API Secret、私钥或生产凭据。
- **技术栈**：Node.js >=22.13 (推荐 24)、TypeScript strict (`NodeNext`)、内置 `node:sqlite`、`@modelcontextprotocol/sdk`、`zod`。
- **验证命令**：
  - `pnpm check` (`tsc --noEmit`)
  - `pnpm build` (`tsc`)
  - `pnpm test` (`tsx --test tests/*.test.ts`)
- **文档索引**：详细架构与验收标准见 [docs/DESIGN.md](docs/DESIGN.md)。
