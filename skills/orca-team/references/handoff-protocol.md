# 受管终端换代与秘书交任期

上下文将满或收到交接指令时，旧成员冻结新业务写入、停止脱离终端的后台写者。可用 `handoff` 技能整理六节正文，按以下顺序写明事实，无事项写“无”：

`## 已完成`、`## 未完成`、`## 已改文件与未提交状态`、`## 已停后台写者`、`## 已知风险与阻塞`、`## 下一步与验证命令`。

## 秘书办理五步换代

`team_cli` 是[命令脚本](../scripts/orca-team.mjs)的绝对路径。以下命令在同一 `workspace` 按序执行；`handoff_id` 取自第一步。停写回执和核验回执都由成员对本人的原生来信回复。

```bash
node "$team_cli" handoff prepare --workspace "$workspace" --seat "$seat" --reason '上下文将满' --json
node "$team_cli" handoff save-snapshot --workspace "$workspace" --handoff-id "$handoff_id" --source-msg-id "$stop_reply_msg" --json
node "$team_cli" handoff close-old --workspace "$workspace" --handoff-id "$handoff_id" --stop-msg-id "$stop_reply_msg" --json
node "$team_cli" handoff spawn-successor --workspace "$workspace" --handoff-id "$handoff_id" --json
node "$team_cli" handoff complete --workspace "$workspace" --handoff-id "$handoff_id" --verify-msg-id "$successor_reply_msg" --json
```

1. `prepare` 冻结该席位的未结写单。秘书用 `packet build --kind handoff --handoff-id` 和 `mail send` 给旧代发停写信；旧代用[原信回执](dispatch-and-skills.md)交回停写证据和六节正文。
2. `save-snapshot` 按旧代回信的消息 ID 保存原文。`close-old` 核实旧终端已退出；断连或超时不是退出证据。
3. `spawn-successor` 开一个待命面板，另发 `handoff_verify` 核验信；继任者读不到快照路径时可用 `--inline-snapshot` 随信传正文。`complete` 收到并核实新代回信后才移交。继任者还须收到续单并核权才能写入。

## 回执控制头

两封回执都以 `schema: orca-team/packet/v1`、`kind: receipt`、新的 `packet_id`、本次 `handoff_id`、所回原信的 `in_reply_to_packet` 和 `phase: completed` 开头。每个字段独占一行，空行后写正文。

| 谁回复 | 该回执另需的字段 |
| --- | --- |
| 旧代 | `writes_frozen: true`、`detached_writers_stopped: true`，正文为六节交接记录。 |
| 新代 | `handoff_verified: true`、具体的 `pending_item`、`next_step`。需核实技能时加 `skills_verified: true`、`skill_evidence`，后者是含 `skill`、`source`、`rule` 的单行 JSON 数组。 |

## 秘书交任期（保留原面板）

旧秘书运行 `secretary transfer --workspace "$workspace" --to-address "$new_address" --handoff-id "$handoff_id" --approval-ref "$approval_ref"`。
旧任期失联时，用户指定的新秘书运行 `secretary takeover --workspace "$workspace" --approval-ref "$approval_ref"`。
