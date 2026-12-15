---
name: orca-team
description: 在 Orca 工作区组织可见的多智能体团队。用于开窗、加入岗位、确认分工、派工回信、审查和交接换代。
---

# Orca 团队协作

`team_cli` 为[命令脚本](scripts/orca-team.mjs)的绝对路径，`workspace` 为项目根目录。所有成员使用可见会话。只通过脚本管理成员和发送原生邮件，只读自己的收件箱。

## 先看当前任务

1. 首次办事、接单或换代核验时，从邮件头或以下命令找到生效策略，读完 `orchestration.md` 和自己的 `roles/<岗位>.md`。
2. 岗位、阶段和确认条件看 `manifest.json`，默认设置看 `routing.json`。本轮按已确认的分工表执行，修改默认值不会改写本轮分工。
3. 收件人只加载邮件头「本单激活技能」列出的业务技能。「无」就不加载，不从旧文档补选。router 只读 `orca-team` 和 `orca-team-setup`。
4. 业务成员可直接改任务文件，无需申请，系统不锁文件，也不检查多人同时修改。只有用户明确授权的指定成员可串行暂存、提交或合并。

```bash
node "$team_cli" status --workspace "$workspace" --json
node "$team_cli" setup pack list --workspace "$workspace" --json
```

同名策略先查项目的 `.agents/orca-team/orchestrations/<策略>/`，再查用户主目录下的同一路径。缺失时用 [orca-team-setup](../orca-team-setup/SKILL.md) 配置，出厂模板不能直接运行。

## 谁向用户确认

router 只管窗口、分工表确认和原样转发。实施、Git 和发布授权由主 PM 直接问用户。仅当用户指定通过 router 沟通时才逐字转达。同一问题只在一个窗口问一次，已有决定按原范围执行。

## 主副协作与收尾

开启主副分工的岗位（如主副 `grill`、`pm`、`reviewer`）：有副角色参与时，主角色须等所有副角色都回复后再汇总统一上报给用户或 PM（缺席须注明）。任务通过或完工后，主角色直接联系 PM 汇报（无 PM 时回复原发起方），不再向副角色通知停工；由 PM（或原发起方）决定是否直接关闭主副全部席位。副角色只与主角色内部协作，每轮回复意见后停写待命，不直接对外汇报，也不等待主角色停工通知。

## 开工与开窗

按策略决定谁开窗。用 `status` 或 `roster list` 核实 router 在岗（`router_status` 为 `active`）。无 router 也可经用户授权开工，后补绑定保留成员和分工。

1. 新轮次用 `round start`。策略要求开工或阶段确认时，向用户展示完整分工表。成员建议不能代替用户确认。
2. 收到明确答复后，用表中的 `plan_hash` 登记分工。确认阶段时加 `--phase <阶段 ID>`。工作树按表中要求传 `--worktree-choice` 和可选的 `--base-branch`。
3. 按表用 `member open` 或 `router open` 开窗。带任务时同条命令加 `--forward-text` 或 `--forward-file` 原样转发，否则待命。回执未到先查状态，不重复开窗。

```bash
node "$team_cli" round start --workspace "$workspace" --pack "$pack" --json
node "$team_cli" roster kickoff-plan --workspace "$workspace" --pack "$pack" --markdown
# 需要确认时等用户答复，按表尾提示补充工作树选项
node "$team_cli" roster kickoff-confirm --workspace "$workspace" --pack "$pack" --plan-hash "$plan_hash" --user-reply "$reply" --json
node "$team_cli" member open --workspace "$workspace" --role "$role" --json
```

## 使用已有窗口

- 用户指定 router 时用 `router bind`，Hermes Chat 不支持绑定。
- 经用户同意，在已有面板用 `member join --role "$role"` 加入，或由管理者加 `--address "$address"` 指定面板。可用 `--task`、`--worktree-mode` 和 `--base-branch` 指定任务与工作树。无需先确认分工或匹配默认模型，仍须符合岗位、人数和工作树要求。
- `member leave` 只退出岗位。重置跳过手开面板，换代也保留原窗口。

## 工作树

`local` 留在当前工作区，`per_task` 逐任务确认，`new` 隔离到子工作树。未指定基线时沿用策略基线或主工作区当前分支。

- `new` 下 router 和 PM 默认留在主工作区，其他岗位在子树开窗或加入。岗位另设 `worktree_placement` 时按配置执行。
- 同任务主副 PM 算一组，跨任务并行看 `allow_multi_pm`。单线可复用设计子树。有设计子树时，并行前先合回设计文档并关闭该树，再用 `--new-worktree` 分开任务。同任务有多棵子树时用 `--target-worktree <名称或 ID>` 指定。
- 用 `worktree list` 核对。串行合回后，成员全退且工作树干净再用 `worktree close --task "$task"`。仅在明确要丢弃未合入改动时使用 `--discard-unmerged`。

## 按需查阅

工作区命令带 `--workspace "$workspace"`。用 `node "$team_cli" --help` 查命令列表。

- [派工、续派、技能与回执](references/dispatch-and-skills.md)
- [审查登记、汇总与翻译](references/dual-review-and-translator.md)
- [换代、误开重置与 router 交接](references/handoff-protocol.md)
- 查成员用 `roster list`，核对实际会话用 `roster reconcile`。关闭用 `member close`，按提示核验在途任务、停写或退出证据。
- 电脑或 Orca 重启、用户 `--resume` 恢复对话后终端 ID 变化时，用 [`member reclaim`](references/handoff-protocol.md#重启后认领原身份) 原地接回原席位。
- 已关闭或重启后不再恢复的失联窗口（含手开加入），用 [`member close --dead --member <member_id>`](references/handoff-protocol.md#清理用户已关闭的窗口) 清理名册。可重复指定成员，仅在确认放弃剩余任务后加 `--discard-readonly`。
