---
name: orca-team
description: 在 Orca 工作区组织可见的多智能体团队。用于开窗、加入岗位、确认分工、派工回信、审查和交接换代。
---

# Orca 团队协作

`team_cli` 为[命令脚本](scripts/orca-team.mjs)的绝对路径，`workspace` 为项目根目录。所有成员使用可见会话。只通过脚本管理成员和发送原生邮件，只读自己的收件箱。

## 先看当前任务

1. 首次办事、接单或换代核验时，从邮件头或以下命令找到生效策略，读完 `orchestration.md` 和自己的 `roles/<岗位>.md`。
2. 岗位、阶段和确认条件看 `manifest.json`。全局和项目的 `routing.json` 只作为首次创建团队时的默认值；团队启动时会把生效默认复制为本团队临时路由（路径见 `status` 的 `runtime_routing_file` 或开工表中的「本团队临时路由」），之后每次 `kickoff-plan`、开窗、续开、换代与派工默认技能/策略都直接以硬盘上这份临时路由文件为准。中途直接修改该临时路由文件或通过 `roster kickoff-confirm --schedule-json` 调整后立即对后续新开窗与换代生效（不影响已开启窗口）；改全局/项目默认值不影响已有团队。
3. 收件人只加载邮件头「本单激活技能」列出的业务技能。「无」就不加载，不从旧文档补选。router 只读 `orca-team` 和 `orca-team-setup`。
4. 业务成员可直接改任务文件，无需申请，系统不锁文件，也不检查多人同时修改。只有用户明确授权的指定成员可串行暂存、提交或合并。

```bash
node "$team_cli" status --workspace "$workspace" --json
node "$team_cli" setup pack list --workspace "$workspace" --json
```

同名策略先查项目的 `.agents/orca-team/orchestrations/<策略>/`，再查用户主目录下的同一路径。已有团队以运行时临时路由 `~/.agents/orca-team/runtime/<workspaceKey>/orchestrations/<策略>/routing.json` 为准。缺失时用 [orca-team-setup](../orca-team-setup/SKILL.md) 配置，出厂模板不能直接运行。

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
- `member leave` 只退出岗位并保留窗口；手开终端一旦加入团队即受团队管理，router 在 `member close` 或换代时可直接关闭其终端窗口（仅聊天窗和 `roster reset` 保留原窗）。

## 工作树

`local` 留在当前工作区，`per_task` 逐任务确认，`new` 隔离到子工作树。未指定基线时沿用策略基线或主工作区当前分支。

- `new` 下 router 和 PM 默认留在主工作区，其他岗位在子树开窗或加入。岗位另设 `worktree_placement` 时按配置执行。
- 同任务主副 PM 算一组，跨任务并行看 `allow_multi_pm`。单线可复用设计子树。有设计子树时，并行前先合回设计文档并关闭该树，再用 `--new-worktree` 分开任务。同任务有多棵子树时用 `--target-worktree <名称或 ID>` 指定。
- 用 `worktree list` 核对。串行合回后，成员全退且工作树干净再用 `worktree close --task "$task"`。仅在明确要丢弃未合入改动时使用 `--discard-unmerged`。

## 按需查阅

工作区命令带 `--workspace "$workspace"`。用 `node "$team_cli" --help` 查命令列表。

- [派工、续派、技能与回执](references/dispatch-and-skills.md)：查本人邮件摘要用 `mail inbox`（按需加 `--limit`、`--packet-id`、`--unread`），看单封原信全文与单头用 `mail show --msg-id`，结构化回执用 `mail reply`。
- [审查登记、汇总与翻译](references/dual-review-and-translator.md)
- [换代、停工交接与 router 交接](references/handoff-protocol.md)：**全员（含 `router`、`pm` 及所有业务岗位）交接统一使用 `/handoff` 技能**，且 **`router` 与在岗 `pm` 均可作为交接负责人**（含 PM 替 `router` 换代）。按用户提示词自动选择对象与模式：
  - **指定范围**：单人（`--role <岗位>` / `--seat` / `--member`，支持 `--role router`）、多人子集（可重复传 `--role` / `--seat` / `--member` 或 `--task <任务>`）或全员（`--all`，停 `router` 时加 `--include-router`）。
  - **换代并新开**：负责人发 `handoff request` → 旧成员停写并用 `/handoff` 产出交接文档后运行 `handoff submit --handoff-file <路径>`（被直接告知换代时也可直接自发 `handoff submit`）→ 负责人运行 `handoff replace` 一步存档、关旧（含手开加入终端）、开新并投递交接文档 → 继任者核验回信后运行 `handoff complete` 自动激活并向其余在线成员广播新身份与地址（可用 `handoff notify` 补发）。
  - **停工交接不新开（暂停）**：负责人发 `handoff stop`（或 `handoff request --no-reopen`）→ 目标成员用 `/handoff` 整理文档并运行 `handoff submit --handoff-file <路径> --no-reopen` → 负责人运行 `handoff finalize-stop`（批量用 `--all`）关窗清空席位/解绑 `router`、不新开继任者，并自动输出停工汇总文档索引全部成员的交接快照路径。
- 查在岗与待处理成员用 `roster list`（`status` 与 `roster list` 默认省略历史已关闭空席位，查全量历史席位加 `--include-closed`，展开策略完整角色矩阵用 `status --verbose`），核对实际会话用 `roster reconcile`。关闭用 `member close`，按提示核验在途任务、停写或退出证据。
- 电脑或 Orca 重启、换号重登后手动 `--resume` 恢复对话（`agy --resume` / `codex resume` / `claude --resume` / `pi --session`）时：只要安装了原生会话钩子（`setup hooks --apply`）或成员已钉住 `orca_session_id`，新窗口在启动 hook、运行命令、后台保活巡检、收到派工/邮件或 `roster reconcile` 时会**自动原地重绑回原岗位/router 身份**（不限于自动开窗，手动新开终端同样生效）。查看所有成员的会话绑定与恢复命令用 `session list`；换号后也可直接运行 `member resume --role <岗位>` 自动关闭旧窗并拉起带原会话 ID 的新窗。未能自动匹配的跨新窗格场景再使用 [`member reclaim`](references/handoff-protocol.md#重启后认领原身份)。
- 已关闭或重启后不再恢复的失联窗口（含手开加入），用 [`member close --dead --member <member_id>`](references/handoff-protocol.md#清理用户已关闭的窗口) 清理名册。可重复指定成员，仅在确认放弃剩余任务后加 `--discard-readonly`。
- 常驻岗位（默认 `router`、`pm`）的缓存保活与团队可视化管理由统一的轻量本地管理台（默认 `http://127.0.0.1:18790/`）提供：运行 `web`（或 `dashboard` / `keepalive ui`）即可打开浏览器，查看经 Orca 实时核对的在线成员、失联僵尸成员（含死 `router` 一键清理）、在线手开窗口（一键认领回失联席位或编入新岗位，解决 `--resume` 后终端 ID 变化）、幽灵团队残留清理，以及全局/工作区/单成员动态保活开关。保活规则在 `~/.agents/orca-team/config.json` 的 `keepalive` 中配置（单工具优先级高于全局，`0` 关闭，`-1` 继承全局），通过原生邮件发送 `ping -> pong` 刷新缓存；命令行支持 `web` / `keepalive start|stop|status|ui|pause|resume|set|ping|run-once`。
