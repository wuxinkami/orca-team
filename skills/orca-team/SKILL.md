---
name: orca-team
description: 在一个 Orca 工作区组织可见的 Agent 团队。用于绑定秘书、开关成员窗口、原样转发任务、派工与核对写权、交接换代、多模型独立审查和显式翻译。
---

# Orca 团队协作

一个 Orca 工作区对应一支团队。成员在可见窗口里工作，通过 Orca 原生邮件通信。开窗、投递、接单和取得写权是四件事。

## 当值秘书

用户指定当前会话担任秘书后才绑定；Hermes Chat 不支持绑定。下面的 `team_cli` 是[命令脚本](scripts/orca-team.mjs)的绝对路径，`workspace` 是项目根目录。

```bash
node "$team_cli" secretary bind --workspace "$workspace" --json
node "$team_cli" secretary open --workspace "$workspace" --role "$role" --json
```

只要求开窗，就让成员待命。同时交代了任务，在同一条 `secretary open` 命令加 `--forward-text` 或 `--forward-file` 原样投递。不因回执未确认而重复开窗。秘书报告开窗和投递的各自结果，不读业务源码、不代写任务或跟踪开发进度。

## 调度模式与成员开工

用 `setup pack list` 查看从 [orchestrations/](orchestrations/) 发现的模式。秘书用 `round start --pack <id>` 选本轮模式；支持 `--pack <id>` 的命令也可只覆盖一次。多个模式可在同一工作区共存，两种选法都不改 `routing.json`。
成员收到任务或换代核验邮件后，按本单的包读 `orchestrations/<pack>/orchestration.md` 与 `roles/<role>.md`。核验不授写权。
开窗载体取自 `routing.json`，未指定时跟随 Orca 对该 Agent 的聊天或终端设置。`orca-team.mjs` 自动把轮次成员历史写入 `~/.agents/orca-team/session/`，秘书不用手改 Markdown。

## 命令速查

以下团队命令使用 `--workspace "$workspace"`；`--help` 列出命令名。

| 操作 | 命令与说明 |
| --- | --- |
| 开始、查阅轮次 | `round start`、`round list`；`status` 查看团队状态。 |
| 开关、定位成员 | `secretary open`、`member close`、`member assign-task`、`member sync-session`、`roster list`、`roster reconcile`。 |
| 发信、派工、回执 | [派工与技能](references/dispatch-and-skills.md) |
| 核对与释放写单 | [写权与 Git](references/write-claims-and-git.md) |
| 成员换代、秘书交任期 | [交接协议](references/handoff-protocol.md) |
| 审查与翻译 | [审查与翻译命令](references/dual-review-and-translator.md) |
| 配置角色、默认模式与技能 | [配置技能](../orca-team-setup/SKILL.md) |
