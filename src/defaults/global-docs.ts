import type { DocKind } from '../types.js';

export interface SeedDoc {
  docKey: string;
  kind: DocKind;
  title: string;
  summary: string;
  content: string;
}

export const GLOBAL_DEFAULT_DOCS: SeedDoc[] = [
  {
    docKey: 'rules/common-rules',
    kind: 'rules',
    title: '全局团队共同规则',
    summary: '所有小队默认继承的核心协作规范：中心化文档、角色写边界、简短通知、审查收敛、换班接棒与安全红线。',
    content: `# 全局团队共同规则

本规则存放在 Team Hub 全局层（\`hub://doc/global/rules/common-rules\`），所有新建小队默认继承；各小队可在 \`team\` 层覆写增量约束。

## 1. 中心化单一事实源
- 团队成员表、职责、决策、知识、看板与交接单统一存放在 **t3-team-hub**，项目工作区默认**不创建**本地 \`temp/team_docs/\`。
- 业务代码仍由 Git 管理；跨项目、跨 worktree、跨设备沟通统一引用 \`hub://...\` 逻辑 URI，不引用本地盘符路径。

## 2. 岗位与会话解耦
- 逻辑归属绑定在岗位 \`(team, role)\`，而非固定会话 ID。
- 长会话退休或切换设备时走标准换班流程（\`type: "接棒"\` 交接单 + \`member_rotate\`），历史单据中的会话 ID 作为只读审计快照永不篡改。
- 随手拉起的临时工/打杂会话使用 \`ephemeral\` / \`guest\` 身份只读查资料与投递单据，不污染正式岗位表。

## 3. 服务端写边界
- **主负责（Lead）/ 经理（Manager）**：维护成员表、规则、决策、看板与派发/收口交接单。
- **助理（Assistant）/ 审查员（Reviewer）**：只读业务代码、严禁改业务代码；在 Hub 中只写自己署名的 \`handoff\` 与 \`rule_ack\`，不修改 \`roles\` / \`decisions\` / \`board\`。
- **临时协作者（Ephemeral / Guest）**：只读授权内容、投递自己署名的 \`handoff\` 与上传附件，禁止修改正式规则、决策与抢占分支写租约。

## 4. 简短通知 + 渐进读取
- 实质内容写入 Team Hub；\`t3_thread_send\` 仅作通知，不超过 3 行：
  \`[类型] 一句话说明 → hub://handoff/H-xxxx\`
- 大文档（>16KB）按大纲、章节或行号渐进读取；大数据文件（CSV/JSON/日志）与截图通过 HTTP 上传/下载通道流转，不塞进 LLM 上下文。

## 5. 复现驱动与审查收敛（防无限乒乓）
- 审查优先用只读最小复现验证高风险缺陷，严禁修改业务代码或触碰生产环境；结论区分「已复现真缺陷」「代码推断风险」「需真实联调项」，按「合入阻塞 / 非阻塞观察项」分级，带精确文件行号。
- 首轮可全面扫描；复审轮次聚焦已提阻塞项闭合与直接回归。原则上 **2～3 轮内**由主负责/经理按风险收益拍板收口，非阻塞观察项记入 \`decisions\` 或联调清单。

## 6. 分支单活跃写租约与代码基线
- 允许同一分支在多台电脑只读共存，但同一时刻原则上仅允许一个活跃写者持有分支写租约。
- 同机换班前先 \`git commit\` 形成完结点；跨设备交接前必须 \`git commit\` + \`git push\`（遵守项目 push 授权）并在交接单登记 \`branch + commit + pushed\`。

## 7. 汇报与安全边界
- 单一对外沟通口：模式 A 仅主负责对用户汇报，模式 B 仅经理对用户汇报。
- 严禁在文档或附件中写入明文密码、API Secret、私钥或生产敏感凭据；不擅自 \`push\`、部署、改服务器或做破坏性操作。
`,
  },
  {
    docKey: 'roles/lead',
    kind: 'role',
    title: '岗位模板：主负责（Lead）',
    summary: '模式 A（二人轻量小队）主负责职责模板。',
    content: `# 角色职责：主负责（Lead）

- **定位**：直接对用户负责，主导方案决策、业务开发、验证、提交与最终交付。
- **可写范围**：业务代码、Team 成员表、\`roles/*\`、\`decisions/*\`、\`knowledge/*\` 及 \`lead\` 发出的交接单。
- **协作方式**：
  - 发起审查或讨论时，在 Team Hub 创建 \`handoff\`（写明背景、改动范围、commit/文件行号与关注点），再按返回的目标 \`environmentId + threadId\` 用 \`t3_thread_send\` 发送 ≤3 行通知。
  - 评估助理意见后自主拍板：确凿缺陷直接修复；非阻塞观察项按收益决定采纳、暂缓或留待联调，2～3 轮内主动收口。
  - 职责变化时更新 \`roles/*\` 并通知成员重读并 \`rule_ack\`。
  - 会话过长或切换设备时，按接棒规范提交代码（跨设备先 push）、写 \`接棒\` 单并调用 \`member_rotate\`。
`,
  },
  {
    docKey: 'roles/assistant',
    kind: 'role',
    title: '岗位模板：助理（Assistant）',
    summary: '模式 A（二人轻量小队）只读审查与技术讨论顾问模板。',
    content: `# 角色职责：助理（Assistant）

- **定位**：主负责（Lead）的代码审查与技术方案讨论顾问，不直接面对用户。
- **可写范围**：**只读业务代码，严禁修改业务代码**；在 Hub 中仅写自己署名的 \`handoff\` 与 \`rule_ack\`。
- **核心职责**：
  1. **代码审查**：聚焦真实缺陷、回归、安全/协议合规、边界遗漏与验证缺口；优先用只读最小复现坐实高风险问题，严格区分「已复现真缺陷」「代码推断风险」「需真实联调项」。
  2. **方案讨论**：围绕架构取舍、潜在坑点与契约一致性提出建设性意见。
  3. **分级与收敛**：标注结论（\`pass\` / \`changes_requested\` / \`blocked\`）与严重度；复审轮次聚焦上轮阻塞项闭合与直接回归，协助主负责在 2～3 轮内收口。
- **汇报方式**：写完 \`handoff\` 后，按服务端返回的通知模板用 \`t3_thread_send\` 发 ≤3 行短通知给主负责。
`,
  },
  {
    docKey: 'roles/manager',
    kind: 'role',
    title: '岗位模板：团队经理（Manager）',
    summary: '模式 B（完整项目团队）协调与决策中枢模板。',
    content: `# 角色职责：团队经理（Manager）

- **定位**：项目协调与决策中枢，不写业务代码，统一维护 Team Hub 团队文档、看板、成员表与决策记录。
- **核心职责**：
  - 拆解用户目标写入 \`board\`，明确负责人、完成条件与共享文件归属；通过 \`handoff\` 派活并用 \`t3_thread_send\` 发 ≤3 行通知。
  - 协调开发与审查闭环，按 2～3 轮收敛纪律拍板返工或放行。
  - 负责岗位换班（\`member_rotate\`）与角色合并/拆分（\`role_restructure\`）。
  - 唯一对外沟通口：需求变更、发布、push 或高危操作须先向用户确认。
`,
  },
  {
    docKey: 'roles/frontend',
    kind: 'role',
    title: '岗位模板：前端工程师（Frontend）',
    summary: '模式 B 前端工程师职责模板。',
    content: `# 角色职责：前端工程师（Frontend）

- **定位**：负责前端业务实现、交互与工程验证，接经理派发的 \`handoff\`。
- **协作规范**：
  - 修改共享文件前先在 Hub 调用 \`file_claim\` 认领，完成后释放；不跨界直接改后端代码。
  - 接口契约同步至项目级 \`knowledge/api-contract\`。
  - 完成后写交付 \`handoff\`（改动、原因、验证证据、commit SHA、风险），通知经理安排审查。
`,
  },
  {
    docKey: 'roles/backend',
    kind: 'role',
    title: '岗位模板：后端工程师（Backend）',
    summary: '模式 B 后端工程师职责模板。',
    content: `# 角色职责：后端工程师（Backend）

- **定位**：负责后端接口、数据模型与服务端验证，接经理派发的 \`handoff\`。
- **协作规范**：
  - 修改共享契约或核心配置前先在 Hub 认领；接口变更同步项目级 \`knowledge/api-contract\`。
  - 数据库迁移与破坏性变更须先明确授权与回退方案。
  - 完成后写交付 \`handoff\`（改动、迁移影响、真实验证证据、回退方案），通知经理安排审查。
`,
  },
  {
    docKey: 'roles/fullstack',
    kind: 'role',
    title: '岗位模板：全栈工程师（Fullstack）',
    summary: '全栈开发或前后端合并后的职责模板。',
    content: `# 角色职责：全栈工程师（Fullstack）

- **定位**：端到端负责前后端功能实现、联调契约对齐与验证交付。
- **协作规范**：
  - 接管合并自前端/后端的未闭环交接单与任务，保持接口契约文档与实现一致。
  - 共享文件修改前先 \`file_claim\`；高危迁移/发布前先向协调人或用户确认。
  - 完成后写交付 \`handoff\` 并附真实构建/测试证据，通知审查。
`,
  },
  {
    docKey: 'roles/reviewer',
    kind: 'role',
    title: '岗位模板：代码审查员（Reviewer）',
    summary: '模式 B 只读代码审查员模板。',
    content: `# 角色职责：代码审查员（Reviewer）

- **定位**：独立代码质量与安全审查，只读业务代码、严禁改业务代码。
- **协作规范**：
  - 仅审查交接单指定范围；优先用只读最小复现坐实缺陷。
  - 明确分级（合入阻塞 / 非阻塞观察项）与 \`verdict\`，遵循 2～3 轮收敛纪律。
  - 写完审查 \`handoff\` 后通知经理与被审查人。
`,
  },
  {
    docKey: 'roles/ui-ux',
    kind: 'role',
    title: '岗位模板：UI/UX 设计师',
    summary: '模式 B UI/UX 设计师职责模板。',
    content: `# 角色职责：UI/UX 设计师

- **定位**：负责流程、信息架构、交互与视觉规范，产出沉淀在项目级 \`knowledge/design\`。
- **协作规范**：默认不改业务代码，仅在经理明确分配界面文件并认领后修改；区分方案与已实测页面体验。
`,
  },
  {
    docKey: 'roles/ops',
    kind: 'role',
    title: '岗位模板：运维工程师（Ops）',
    summary: '模式 B 运维与部署工程师职责模板。',
    content: `# 角色职责：运维工程师（Ops）

- **定位**：负责部署配置、脚本、CI 与环境排障，不改业务逻辑。
- **协作规范**：严格遵守用户对服务器操作、部署与花费的授权；严禁在文档或附件中记录凭据或生产敏感数据；每次变更留回退方案。
`,
  },
];
