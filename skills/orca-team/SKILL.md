---
name: orca-team
description: 可自定义调度策略的 Orca 全有头多智能体协作底座。作为薄入口引导成员读取当前生效编排策略目录（.agents/orca-team/orchestrations/<策略>/），通过 orca-team.mjs 执行开窗、分工表确认、原样转发、写单核权、换代与审查。
---

# Orca Team 协作底座（薄入口）

`orca-team` 是**可自定义调度策略的全有头协作底座**：一个 Orca 工作区对应一支可见成员团队，成员通过 Orca 原生邮件通信。`team_cli` 是[命令脚本](scripts/orca-team.mjs)的绝对路径，`workspace` 是当前项目根目录。

## 1. 策略优先：先查当前策略再行动

- **出厂模板不可直接运行**：技能自带的 `orchestrations/` 目录仅是只读出厂预装模板，运行时严格禁止直接执行。
- **唯一可运行策略来源**：必须先通过 [orca-team-setup](../orca-team-setup/SKILL.md) 配置并落盘为完整策略文件夹（含 `manifest.json`、`orchestration.md`、`roles/*.md`、`routing.json`），运行时按 **项目 `<workspace>/.agents/orca-team/orchestrations/<策略>/` 优先、其次全局 `~/.agents/orca-team/orchestrations/<策略>/`** 解析。
- **必读当前策略文档**：任何成员（含控制方）在首次办事或收到任务/换代核验邮件时，先通过 `status` / 邮件头获取当前生效策略目录，**完整自读该策略的 `orchestration.md` 与本人对应的 `roles/<岗位>.md`**。具体团队怎么分工、有没有秘书、谁该开窗、分几阶段、哪些阶段要向用户确认，**全部以当前策略目录为准**。

```bash
node "$team_cli" status --workspace "$workspace" --json
node "$team_cli" setup pack list --workspace "$workspace" --json
```

## 2. 可选秘书、开窗软约束与唯一会话分工表

- **无秘书冷启动与后补秘书**：工作区不以绑定秘书为开工前提。即便是含秘书角色的策略，也可跳过 `secretary bind`，经用户授权后直接由当前会话调用 `round start` / `member join` / `roster kickoff-confirm` / `member open` 开工；后续随时可补绑 `secretary bind`（自动保留已有席位、成员、写单与本轮分工表，不清空名册）。
- **已有手开面板直接加入角色（`member join` / `member leave`）**：用户已经手动打开的终端或聊天面板无需放弃上下文另开新窗——经用户同意后，可在该面板内直接运行 `member join --role <岗位>`（或由控制方加 `--address <句柄>` 将其他已开面板编入），立即获得正式席位、角色身份与写单核权能力（支持冷启动，无需先 `kickoff-confirm`，也不受策略默认模型匹配限制，仍遵守单主责/并发与角色合法性规则；担任秘书请用 `secretary bind`）。底座**绝不强行关闭**手开加入的面板：`roster reset` 自动跳过它，退出角色请用 `member leave`（结清在途写单后保留原窗口，可再加入其他角色），控制方退役或换代仅做逻辑退役。
- **开窗资格软约束，执行命令硬封装**：谁应该开窗由当前策略的 `orchestration.md` / `roles/*.md` 软约定；所有实际开窗动作统一经 `orca-team.mjs` 封装执行。调用 `status` 或 `roster list` 可查看 `secretary_status`（`unbound` / `active` / `offline` / `unverifiable`）：若存在已核实在岗秘书（`active`）且策略约定由秘书集中开窗，默认向秘书发开窗请求；否则按策略与用户授权直接调用 `member open`。
- **唯一会话分工表（Session Schedule）与 Worktree 必答确认**：每轮维护唯一一份经用户确认的角色与 Agent/模型/思考等级/载体绑定表（同步记录在 `~/.agents/orca-team/session/`）。若当前策略声明需要开工确认（默认开启），开工前必须先运行 `roster kickoff-plan --markdown` 向用户展示完整确认表；在 Git 工作区中确认表会自动带出**任务临时 Worktree 选择**（`local` / `new` + `--base-branch` / `per_task`，默认 `ask` 必答），收到用户明确答复后再执行 `roster kickoff-confirm --worktree-choice ...` 锁定本轮分工表与 Worktree 策略。**分工表一经确立，任何成员（包括后补绑定的秘书）均不得私自篡改绑定**，策略目录内 `routing.json` 的改动亦不静默改写当前轮次绑定；开窗时由 `orca-team.mjs` 查表硬执行。
- **多任务并行 PM 与托管子工作树（Managed Task Worktree）**：同任务的主/副 PM 始终视为 1 个 PM 组；若当前策略开启 `allow_multi_pm: true`，1 位当值秘书可在主控工作区同时开启多个不同任务的独立 PM（未指定 `--task` 时自动分配 `t01`、`t02`…）。启用新开临时 Worktree 模式时，`grill`、设计席位与 PM 领单留在主控工作区，首次为任务开启代码实施/测试/审查席位时由 `orca-team.mjs` 自动从基线分支懒创建临时 Orca Worktree 并绑定该任务；子工作树内成员共享主控名册与原生邮件，写单按工作树隔离互不冲突；任务代码经纯 Git 合入目标基线后，再经 `worktree close`（三重门禁：成员全退、无未结写单、分支已合入或显式 `--discard-unmerged`）关闭临时 Orca 工作区并清理 Git wt。

```bash
# 可选：用户指定当前会话担任秘书时才绑定（Hermes Chat 不支持绑定）
node "$team_cli" secretary bind --workspace "$workspace" --json

# 可选：用户已手动打开的面板直接加入业务角色 / 退出角色（保留原窗口，不强行关窗）
node "$team_cli" member join --workspace "$workspace" --role "$role" [--task "$task"] [--worktree-mode local|new] [--base-branch "$base"] --json
node "$team_cli" member leave --workspace "$workspace" --json

# 通用入场、分工表确认与开窗（有/无秘书均可用）
node "$team_cli" round start --workspace "$workspace" --pack "$pack" --json
node "$team_cli" roster kickoff-plan --workspace "$workspace" --markdown
node "$team_cli" roster kickoff-confirm --workspace "$workspace" --plan-hash "$plan_hash" --worktree-choice "$choice" --base-branch "$base" --user-reply "$reply" --json
node "$team_cli" member open --workspace "$workspace" --role "$role" --json
```

> 仅开窗则让成员极简待命；同时交代任务时在同一条 `member open` / `secretary open` 加 `--forward-text` 或 `--forward-file` 原样投递，不因回执未确认而重复开窗。

## 3. 全策略共享的安全与协议硬底线（由 `orca-team.mjs` 强制执行）

- **全员可见与身份核验**：所有成员均为可见 Orca 会话，严禁后台无头进程；禁止绕开 `orca-team.mjs` 私调原生 `orca orchestration send`；严禁把其他成员邮件里的模型建议当成用户确认。
- **代码生成信封与收件方自读技能**：经 `orca-team.mjs` 发出的邮件自动在顶部写入经核实的双方身份、生效策略文档路径、本单激活技能、执行者复用策略与写权状态，下方原样拼接正文（`kind: receipt` 回执包例外）。若存在当值秘书，秘书仅允许读取 `orca-team` 与 `orca-team-setup`，严禁代读或转述其他业务技能。
- **开窗、写权与生命周期解耦**：关闭（`member close`）、换代（`handoff`）、批量重置（`roster reset`）与写单（`claim` / `dispatch`）的签发权、路径冲突、在途操作与停写/退出回执均由代码硬核验；每个会话仅可读取本人收件箱回执，严禁跨读他人邮箱。

## 4. 命令速查

以下命令均配合 `--workspace "$workspace"` 使用，`--help` 查看完整参数：

| 操作 | 命令与说明 |
| --- | --- |
| 策略发现与状态 | `status`、`setup pack list`、`round start`、`round list` |
| 分工表确认与重置 | `roster kickoff-plan --markdown`、`roster kickoff-confirm`、`roster reset` |
| 开窗、加入、定位与关闭 | `member open`、`secretary open`、`member join`、`member leave`、`member spawn`、`member close`、`member assign-task`、`member sync-session`、`roster list`、`roster reconcile` |
| 可选秘书任期管理 | `secretary bind`、`secretary transfer`、`secretary takeover` |
| 发信、派工与技能 | [派工与技能](references/dispatch-and-skills.md) |
| 写单核权与 Git | [写权与 Git](references/write-claims-and-git.md) |
| 托管子工作树管理 | `worktree list`、`worktree close --task <id> [--delete-branch] [--discard-unmerged]` |
| 受控交接换代 | `handoff request`；详见[交接协议](references/handoff-protocol.md) |
| 独立审查与显式翻译 | [审查与翻译命令](references/dual-review-and-translator.md) |
| 配置与创作编排策略 | [策略配置与创作技能](../orca-team-setup/SKILL.md) |
