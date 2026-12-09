---
name: orca-team
description: 在一个 Orca 工作区组织可见的 Agent 团队。用于绑定秘书、开关成员窗口、原样转发任务、派工与核对写权、交接换代、多模型独立审查和显式翻译。
---

# Orca 团队协作

一个 Orca 工作区对应一支团队。成员在可见窗口里工作，通过 Orca 原生邮件通信。开窗、投递、接单和取得写权是四件事。

## 当值秘书

用户指定当前会话担任秘书后才绑定；Hermes Chat 不支持绑定。下面的 `team_cli` 是[命令脚本](scripts/orca-team.mjs)的绝对路径，`workspace` 是项目根目录。

- **秘书上下文隔离铁律**：秘书只允许读取 `orca-team` 与 `orca-team-setup` 技能，**严禁查找、读取、总结或转述任何其他技能**（如 `handoff`、`playwright-cli`、`tdd`、`grill-me` 等）。技能名与路径指针由代码自动注入邮件头，交由收件方自己在窗口内加载。
- **严禁绕路发信与代签确认**：严禁绕开 `orca-team.mjs` 私调原生 `orca orchestration send`；严禁将 `grill` / `pm` 等其他成员邮件里的模型/工具建议当成用户确认。
- **开工前必须先出表确认**：首次开工、跨入声明了阶段确认的实施阶段，或岗位配置变动后，必须先运行 `roster kickoff-plan --markdown` 把完整确认表（原样保留全部列含 `说明` 列；`pm`、`reviewer` 与 `grill` 按主副模式显示为 `pm(主)`/`pm(副)`、`reviewer(主)`/`reviewer(副)`、`grill(主)`/`grill(副)`，不拼接候选 ID；含全部岗位的 Agent、模型、思考等级、载体及来源、默认启用 Skill、执行者复用策略）展示给用户；收到用户明确答复后，用 `roster kickoff-confirm` 把确认后的调度表传参入账（同时写入 `~/.agents/orca-team/session/`），再执行 `secretary open`。

```bash
node "$team_cli" secretary bind --workspace "$workspace" --json
node "$team_cli" roster kickoff-plan --workspace "$workspace" --markdown
node "$team_cli" roster kickoff-confirm --workspace "$workspace" --plan-hash "$plan_hash" --user-reply "$reply" --json
node "$team_cli" secretary open --workspace "$workspace" --role "$role" --json
```

只要求开窗，就让成员待命。同时交代了任务，在同一条 `secretary open` 命令加 `--forward-text` 或 `--forward-file` 原样投递。所有经 `orca-team.mjs` 发出的调度/业务邮件都会由代码在顶部自动生成经核实的双方身份、规则路径、激活技能、执行者复用策略和写权状态，下方原样拼接正文（协议例外：`kind: receipt` 回执包保留第 1 行 K:V 控制头，不套外层信封）。不因回执未确认而重复开窗。秘书报告开窗和投递的各自结果，不读业务源码、不代写任务或跟踪开发进度。

## 调度模式与成员开工

用 `setup pack list` 查看从 [orchestrations/](orchestrations/) 发现的模式及各策略独立配置状态。**每套蜂群策略各自独立保存 `packs/<pack>/routing.json`，只有已配置过的策略才能被 `orca-team` 使用**（未配置策略会直接报 `ERR_PACK_NOT_CONFIGURED`，须先运行 `orca-team-setup` 配置）。秘书用 `round start --pack <id>` 选本轮模式；支持 `--pack <id>` 的命令也可只覆盖一次。多个模式可在同一工作区共存，两种选法都不改 `config.json` 或 `packs/<pack>/routing.json`。
成员收到任务或换代核验邮件后，按邮件头由代码给出的路径自读 `orchestrations/<pack>/orchestration.md`、`roles/<role>.md` 与激活技能。核验不授写权。
开窗载体取自已确认的调度表（默认沿用该策略独立的 `packs/<pack>/routing.json`），未指定或 `auto` 时跟随 Orca 对该 Agent 的聊天或终端设置。`orca-team.mjs` 自动把本次已确认调度模型和成员历史写入 `~/.agents/orca-team/session/`，秘书不用手改 Markdown。所有配置与运行态均仅存于全局 `~/.agents/orca-team/`（及可选项目覆盖 `<workspace>/.agents/orca-team/`），不写入其他目录，手动删除即可彻底清理并重新初始化。

## 命令速查

以下团队命令使用 `--workspace "$workspace"`；`--help` 列出命令名。

| 操作 | 命令与说明 |
| --- | --- |
| 开工确认与重置 | `roster kickoff-plan --markdown`、`roster kickoff-confirm`、`roster reset`（仅清理可证待命的误开终端并重置确认态）。 |
| 开始、查阅轮次 | `round start`、`round list`；`status` 查看团队状态。 |
| 开关、定位成员 | `secretary open`、`member close`（`chat` 成员凭 `--stop-msg-id` 逻辑退役）、`member assign-task`、`member sync-session`、`roster list`、`roster reconcile`。 |
| 发信、派工、回执 | [派工与技能](references/dispatch-and-skills.md) |
| 核对与释放写单 | [写权与 Git](references/write-claims-and-git.md) |
| 成员换代、秘书交任期 | `handoff request` 一步发起正式停写换代单；详见[交接协议](references/handoff-protocol.md) |
| 审查与翻译 | [审查与翻译命令](references/dual-review-and-translator.md) |
| 配置角色、模式、复用策略与技能 | [配置技能](../orca-team-setup/SKILL.md) |
