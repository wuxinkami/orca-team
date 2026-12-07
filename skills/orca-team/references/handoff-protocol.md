# 受管成员换代（终端与聊天）与秘书交任期

上下文将满或收到交接指令时，旧成员**必须立即冻结新业务写入、停止脱离终端的后台写者**（停写止损不得因技能核验而推迟）。动作所需技能（例如编排包 `action_skills["handoff.stop"]` 声明的 `handoff` 技能）由 `orca-team.mjs` 代码自动解析收件人本机路径并注入停写单邮件头，由旧成员自己在窗口内加载执行；**秘书严禁自行查找、读取或转述该技能**。

六节交接正文按以下顺序写明事实，无事项写“无”：

`## 已完成`、`## 未完成`、`## 已改文件与未提交状态`、`## 已停后台写者`、`## 已知风险与阻塞`、`## 下一步与验证命令`。

## 秘书办理换代（一步发起 + 核验移交）

`team_cli` 是[命令脚本](../scripts/orca-team.mjs)的绝对路径。以下命令在同一 `workspace` 按序执行；`handoff_id` 取自第一步。停写回执和核验回执都由成员对本人的原生来信回复。严禁秘书私调原生 `orca orchestration send` 发白话停写邮件。

```bash
node "$team_cli" handoff request --workspace "$workspace" --seat "$seat" --reason '上下文将满' --json
node "$team_cli" handoff save-snapshot --workspace "$workspace" --handoff-id "$handoff_id" --source-msg-id "$stop_reply_msg" --json
node "$team_cli" handoff close-old --workspace "$workspace" --handoff-id "$handoff_id" --stop-msg-id "$stop_reply_msg" --json
node "$team_cli" handoff spawn-successor --workspace "$workspace" --handoff-id "$handoff_id" --json
node "$team_cli" handoff complete --workspace "$workspace" --handoff-id "$handoff_id" --verify-msg-id "$successor_reply_msg" --json
```

1. `handoff request` 在锁内幂等创建或恢复换代单（冻结未结写单），由代码自动注入 `action_skills["handoff.stop"]` 并发送正式 `kind: handoff` 停写单（也可按旧步拆分 `handoff prepare` + `packet build --kind handoff` + `mail send`）。
2. `save-snapshot` 按旧代回信的消息 ID 核验六节正文及停写单要求的 `skill_evidence` 并保存原文。
3. `close-old` 办理旧代退役：
   - **终端（`terminal`）**：调用宿主关闭并核实真实进程退出证据；断连或超时不是退出证据。
   - **聊天（`chat`）**：核实旧代原信停写回执后在名册**逻辑退役（`retired`）**、撤销团队身份且不再派工（Orca 无 `chat close` 命令，聊天窗仍可见，绝不伪造进程退出证据）。
4. `spawn-successor` 按已确认调度表及 Orca 载体偏好（聊天或终端，不再硬编码 `terminal`）开启待命继任者，由代码统一生成信封发 `handoff_verify` 核验信；读不到快照路径时可加 `--inline-snapshot`。若换代时切换了未确认的候选或配置，须先向用户重新确认调度表。
5. `complete` 核实新代在线且回信验证通过后，才原子移交冻结写单；继任者还须收到续单并核权才能写入。

## 回执控制头

两封回执都以 `schema: orca-team/packet/v1`、`kind: receipt`、新的 `packet_id`、本次 `handoff_id`、所回原信的 `in_reply_to_packet` 和 `phase: completed` 开头。每个字段独占一行，空行后写正文。

| 谁回复 | 该回执另需的字段 |
| --- | --- |
| 旧代 | `writes_frozen: true`、`detached_writers_stopped: true`；若停写单要求技能核验，另附 `skill_evidence` 单行 JSON 数组（含 `skill`、`source`、`rule`）；正文为六节交接记录。 |
| 新代 | `handoff_verified: true`、具体的 `pending_item`、`next_step`。需核实技能时加 `skills_verified: true`、`skill_evidence`，后者是含 `skill`、`source`、`rule` 的单行 JSON 数组。 |

## 误开全关重开（无写单场景）

若只是刚开错配置、尚无未结写单，无需走完整六节交接：运行 `roster reset --workspace "$workspace" --json` 安全关闭可证待命的误开终端并清空本次开工确认态（聊天成员需先收一封绑定当前成员与代的短停写回执，含 `retire_member: <member_id>`、`writes_frozen: true`、`detached_writers_stopped: true`，再用 `member close --member <id> --stop-msg-id <msg>` 逻辑退役），随后重新执行 `roster kickoff-plan` 与 `roster kickoff-confirm` 再开窗。

## 秘书交任期（保留原面板）

旧秘书运行 `secretary transfer --workspace "$workspace" --to-address "$new_address" --handoff-id "$handoff_id" --approval-ref "$approval_ref"`。
旧任期失联时，用户指定的新秘书运行 `secretary takeover --workspace "$workspace" --approval-ref "$approval_ref"`。
