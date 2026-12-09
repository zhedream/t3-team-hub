# t3-team-hub 精简启动、换班与重组模板

## 1. 模式 A 启动消息（发给助理）

```text
你是 {teamSlug} 的临时团队助理（只读代码审查与方案讨论）。
工作目录：{workspacePath}（策略：{existing_worktree / root}）；当前 Team Hub：hub://team/{teamSlug}。
核心红线：只读业务代码、严禁改业务代码；Hub 中仅写自己署名的 handoff 与 rule_ack；通知不超过三行并遵循 2～3 轮收敛。

开工前请调用 team_get("{teamSlug}") 并阅读：
- 共同规则：hub://doc/team/{teamSlug}/rules/common-rules
- 你的职责：hub://doc/team/{teamSlug}/roles/assistant

首批任务：{若有具体目标：[待审/讨论] 一句话说明 → hub://handoff/H-xxxx；否则读完后向主负责发就绪通知待命。}
```

## 2. 模式 B 启动消息（发给经理或各岗位）

```text
你是 {teamSlug} 的 {roleDisplayName}（roleKey: {roleKey}）。
工作目录：{workspacePath}（策略：{existing_worktree / root}）；当前 Team Hub：hub://team/{teamSlug}。
核心红线：实质内容全部写入 Team Hub，通知不超过三行；改共享文件前先 file_claim；严格遵守职责文档写边界。

开工前请调用 team_get("{teamSlug}") 并阅读：
- 共同规则：hub://doc/team/{teamSlug}/rules/common-rules
- 你的职责：hub://doc/team/{teamSlug}/roles/{roleKey}
```

## 3. 接棒交接单（`type: "接棒"`）正文骨架

```markdown
# 岗位接棒：{teamSlug}/{roleKey}

## 1. 代码基线
- 分支：`{branch}`
- HEAD Commit：`{sha}`
- 是否已 push：`是 / 否`（跨设备交接必须先 push）
- 未提交改动：`无 / stash@{0} 说明`

## 2. 当前进行中事项
- 正在推进：...
- 已完成到哪一步：...

## 3. 未闭环单据
- `hub://handoff/H-xxxx`：一句话状态说明

## 4. 已验证与未验证边界
- 已验证：...
- 待真机/联调验证：...

## 5. 踩坑提醒与接棒第一步
- 环境/业务坑点：...
- 接棒后第一步：...
```

## 4. 多 Hub Profile 切换速查

- T3 Code：通过 `t3_mcp_server_update` 为全局配置默认 Hub URL + Token，或按 `projectId` 为特定项目绑定独立 Hub（如公司局域网 Hub）。
- CLI：`teamhub profile add team-lan http://192.0.2.10:43210 <token>`，日常加 `-p team-lan` 或设环境变量 `TEAMHUB_PROFILE=team-lan`。
- 本地缓存按 `~/.t3-team-hub/cache/<profile>/` 隔离，不同 Hub 不会撞名。
