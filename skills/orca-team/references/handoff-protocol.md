# 换代、停工交接与 router 交接

上下文将满、工作步骤过多、用户要求某人或全员暂停收工，或用户要求换代时，**所有岗位（含 `router`、`pm`、`grill`、`frontend`、`backend`、`reviewer`、`merger` 等全员）统一先停写并停止后台写入进程，再通过 `/handoff` 技能整理交接文档**。

**谁可以主持交接**：在岗 `router` 与在岗 `pm` 均可发起并完成换代/停工流程，包括 **PM 替 `router` 换代**，或 **PM / `router` 吩咐单人、部分成员或全员停工交接不新开**。按用户提示词判断目标范围与是否新开继任者：

| 用户意图 | 负责人执行命令 | 被交接成员执行 | 收尾命令 |
| --- | --- | --- | --- |
| 换代某岗位（含 PM 换 `router`） | `handoff request --role <岗位>` | `/handoff` → `handoff submit --handoff-file <路径>` | `handoff replace` → 核验后 `handoff complete`（自动广播新身份） |
| 换代多个指定岗位 | `handoff request --role <r1> --role <r2>` | 各自 `/handoff` → `handoff submit` | 逐个 `handoff replace` → `handoff complete` |
| 停工交接不新开（单人/多人/按任务） | `handoff stop --role <r1> [--role <r2>]` 或 `--task <t>` | 各自 `/handoff` → `handoff submit --no-reopen` | `handoff finalize-stop --all`（关窗、不新开、写汇总索引） |
| 全员停工交接不新开 | `handoff stop --all [--include-router]` | 各自 `/handoff` → `handoff submit --no-reopen` | `handoff finalize-stop --all`（关窗、清空席位、写汇总索引） |

## 快捷换代（全员 `/handoff` 技能 + 自动广播新身份）

支持两条入口，均收敛到同一套不可变快照与验证链路：

### 1. 发起换代（含 PM 替 `router` 换代）

- **用户对 `router` 或 `pm` 说换代某岗位**（如「让 pm handoff」「让 frontend 和 backend handoff」或对 PM 说「让 router handoff」）：负责人按岗位发起（多同岗成员时加 `--task`、`--seat` 或 `--member`），消息默认提醒对方用 `/handoff` 整理交接文档并回传。

```bash
# 单人换代（router 换 pm / worker，或 pm 换 router / worker）
node "$team_cli" handoff request --workspace "$workspace" --role pm --reason '工作步骤较多，主动换代' --json
node "$team_cli" handoff request --workspace "$workspace" --role router --reason 'router 上下文过长，换代' --json
# 多人换代（可重复传 --role / --seat / --member）
node "$team_cli" handoff request --workspace "$workspace" --role frontend --role backend --reason '阶段换代' --json
```

- **用户直接对目标成员本人说换代**（或收到负责人的换代单后）：成员先冻结新写入、停掉后台写者，使用 `/handoff` 技能将当前会话浓缩为交接文档（写到系统临时目录如 `/tmp/...`，交清已完成/未完成事项、用户决定与授权范围、待答问题、涉及文档/代码路径、建议加载技能及下一步），然后运行 `handoff submit` 存档并通知交接负责人：

```bash
# 收到换代单后（或业务成员自发提交给 router）
node "$team_cli" handoff submit --workspace "$workspace" --handoff-file "/tmp/member-handoff.md" --reason '工作步骤较多，主动换代' --json
# 若 router 主动发起由 PM 替自己换代，可显式指定 --to pm
node "$team_cli" handoff submit --workspace "$workspace" --to pm --handoff-file "/tmp/router-handoff.md" --json
```

### 2. 负责人一步替换（关旧开新并发送交接文档）

交接负责人（`router` 或发起该交接的在岗 `pm`）收到旧成员的交接消息后，运行一条 `handoff replace` 即可依次完成归档快照（若尚未保存）、关闭旧成员窗口并开启全新同岗窗口、向继任者投递交接文档与核验信：

```bash
node "$team_cli" handoff replace --workspace "$workspace" --handoff-id "$handoff_id" --source-msg-id "$stop_reply_msg" --json
# 也可直接按 --role 指定（如 PM 替换 router）：
node "$team_cli" handoff replace --workspace "$workspace" --role router --json
```

手开加入（`origin: joined`）的终端一旦加入团队即受团队管理，负责人在 `handoff replace` / `handoff close-old` / `handoff finalize-stop` / `member close` 时会直接关闭旧终端并核实进程退出（确需保留旧窗可加 `--keep-window`；原生 Chat 因 Orca 无关窗命令仍为逻辑退役）。

### 3. 继任者核验并自动通知全组更新身份

继任者（含新 `router`）收到 `handoff_verify` 邮件后，只读核对归档的交接文档并回信（含 `handoff_verified: true`、`pending_item`、`next_step`）。交接负责人收到回执后运行 `handoff complete`：

```bash
node "$team_cli" handoff complete --workspace "$workspace" --handoff-id "$handoff_id" --verify-msg-id "$successor_reply_msg" --json
# 或按 --role 指定（如 PM 完成 router 换代切换任期）：
node "$team_cli" handoff complete --workspace "$workspace" --role router --verify-msg-id "$successor_reply_msg" --json
```

`handoff complete` 激活新成员（若为 `router` 则自动切换 `roster.router` 新任期并登记 `tenure_history`，PM 绝不自升为 router）后，会**自动向团队内所有其他在线成员**（覆盖主工作区与活跃任务子工作树，自动跳过已离线僵尸成员）发送原生邮件广播，明确告知已退役旧成员与当前在岗新成员的新地址、代际（`#gN`）和任务归属。如需跳过广播加 `--no-notify`；如需事后补发可单独运行：

```bash
node "$team_cli" handoff notify --workspace "$workspace" --handoff-id "$handoff_id" --json
```

## 停工交接不新开（暂停模式，支持单人 / 子集 / 全员）

当用户对 PM 或 `router` 说「让所有人先停工交接，不要新开」「先停掉 frontend 和 grill，整理交接文档后关窗」或「连 router 一起停掉收工」时：

### 1. 下发停工交接单

`handoff stop` 等价于 `handoff request --no-reopen`，支持单人、多人子集、按任务或全员（`--all` 自动排除调用者自身，需同时停 `router` 时加 `--include-router` 或显式传 `--role router`）：

```bash
# 停指定几个岗位
node "$team_cli" handoff stop --workspace "$workspace" --role frontend --role grill --reason '阶段暂停，不新开' --json
# 停某个任务的全部成员
node "$team_cli" handoff stop --workspace "$workspace" --task t01 --reason '任务暂挂' --json
# PM 或 router 通知其余全部在线成员停工交接（加 --include-router 可由 PM 一并停掉 router）
node "$team_cli" handoff stop --workspace "$workspace" --all --include-router --reason '今日收工，全部停工交接' --json
```

### 2. 被停工成员用 `/handoff` 提交停工快照

每个目标成员收到停工交接单后，停写并停掉后台写者，使用 `/handoff` 技能产出交接文档，再运行：

```bash
node "$team_cli" handoff submit --workspace "$workspace" --handoff-file "/tmp/my-handoff.md" --no-reopen --json
```

（若用户直接对某成员本人说「你现在交接停工，不要新开」，该成员也可直接运行上述带 `--no-reopen` 的 `handoff submit`。）

### 3. 负责人统一收口关窗并生成停工汇总（绝不新开）

负责人收到回传后运行 `handoff finalize-stop`（`--all` 会把已回传的成员逐一停工关窗、清空席位或解绑 `router`、标记为 `retired_no_reopen`，尚未回传的成员列在 `pending` 中等待补跑）：

```bash
node "$team_cli" handoff finalize-stop --workspace "$workspace" --all --json
# 或只收口单个成员：
node "$team_cli" handoff finalize-stop --workspace "$workspace" --role frontend --json
```

`finalize-stop` 绝不拉起任何继任者，并自动在 `runtime/<workspaceKey>/handoffs/stop-summary-*.md` 生成**停工交接汇总文档**，集中列出每位退役成员的岗位、任务和已脱敏归档的 `/handoff` 快照路径，方便下次复工时按需恢复。

## 底层分步原语（按需单独调用）

如需分步控制或手工重试单个阶段，仍可使用底层五步原语（`--seat` 均已支持改传 `--role` / `--member` / `--task`，`save-snapshot` 支持 `--handoff-file <path>`）：

```bash
node "$team_cli" handoff request --workspace "$workspace" --seat "$seat" --reason '上下文将满' --json
# 收到旧成员的停写回执后
node "$team_cli" handoff save-snapshot --workspace "$workspace" --handoff-id "$handoff_id" --source-msg-id "$stop_reply_msg" --json
node "$team_cli" handoff close-old --workspace "$workspace" --handoff-id "$handoff_id" --stop-msg-id "$stop_reply_msg" --json
node "$team_cli" handoff spawn-successor --workspace "$workspace" --handoff-id "$handoff_id" --json
# 收到继任者对 handoff_verify 的回执后
node "$team_cli" handoff complete --workspace "$workspace" --handoff-id "$handoff_id" --verify-msg-id "$successor_reply_msg" --json
```

受管终端（含手开加入终端）须核实进程退出，断连或超时不算。聊天窗口无法强关，退役后停止派工。按确认表开继任窗口，换用未确认的候选或配置须重新确认；快照路径不可读时加 `--inline-snapshot`。

## 两封回执

按[原信回执格式](dispatch-and-skills.md#回执)分别回复交接请求和核验信。各用新单号，`phase: completed`，加同一 `handoff_id`。以下控制字段每行一个，空行后写正文。

- 旧成员若使用 `/handoff` 技能提交，推荐直接运行 `handoff submit --handoff-file <路径>`（自动写入控制头与脱敏快照）；若手工原信回复，需加 `writes_frozen: true`、`detached_writers_stopped: true`，并使用 `/handoff` 产出正文（加 `handoff_source: skill_handoff`）或按下列六节填写（空项写“无”）。PM 须写明用户决定、授权范围、待答问题与相关路径。
- 继任者加 `handoff_verified: true`、具体的 `pending_item` 和 `next_step`。要求核验技能时加 `skills_verified: true`。
- 任一封要求技能证据时，用 `skill_evidence` 提交单行 JSON 数组，每项含 `skill`、`source`、`rule`。

```markdown
## 已完成
## 未完成
## 已改文件与未提交状态
## 已停后台写者
## 已知风险与阻塞
## 下一步与验证命令
```

## 误开与重置

仅误开且尚未开工时，用 `roster reset` 关闭待命终端并重置确认，重新确认后开窗。聊天成员先回停写证明，绑定当前成员和代，含 `retire_member: <member_id>` 及上述两个停写字段。再用 `member close --member <id> --stop-msg-id <msg>` 退役。

## 清理用户已关闭的窗口

先用 `roster list` 核对席位下的 `current_member.member_id` 和轮次。由有关闭权限的会话执行，可跨轮次重复传 `--member`。可清理已关闭或重启后原进程已退出（`incarnationId` 已更换）的终端、Chat 及手开加入记录，保留历史记录和当前分工，绝不向宿主发关窗指令。

```bash
node "$team_cli" member close --workspace "$workspace" --dead --member "$member_id" --json
```

命令会重新查询 Orca。仅凭 `unverified`、断连、休眠或同一进程更换句柄无法退役。宿主列表不完整、原进程或原会话仍在、正在换代或投递结果不明时，成员会保留。批量执行时逐项检查 `results` 中的 `retired` 和 `blocked`。

有未完成派工或已投递的转发任务时，默认拒绝清理该成员。确认放弃这些任务后，可加 `--discard-readonly` 和 `--reason` 记录取消原因。此操作不向宿主发送关窗指令，也不能证明后台写入已停止。

```bash
node "$team_cli" member close --workspace "$workspace" --dead --member "$first_id" --member "$second_id" \
  --discard-readonly --reason '用户已关闭窗口并放弃旧任务' --json
```

## 重启后认领原身份与会话自动重绑

成员身份通过稳定的 **`orca_session_id`** 和 CLI 原生 **`provider_session_id`**（`agy` 的 `conversationId`、`codex` 的 `session_id` / `CODEX_THREAD_ID`、`claude` 的 `session_id`、`pi` 的 `session_id` / `session_file`）持久绑定在席位与在岗 `router` 上，终端句柄 `term_...` 仅作为可自动迁移的路由地址：

1. **安装原生会话钩子（推荐一次性执行）**：运行 `node "$team_cli" setup hooks --apply --json` 为 `claude`、`codex`、`antigravity`（`agy`）、`pi` 挂载轻量会话上报钩子，不覆盖任何已有钩子。此后成员一启动就会自动沉淀原生 `provider_session_id`，手动在新终端运行 `agy --resume` / `codex resume` / `claude --resume` / `pi --session` 时会自动重绑回原席位或 `router` 并同步标签页标题（同时保留双开分脑、跨工作树、已退役旧代次与 `/clear` 漂移护栏）。
2. **查看绑定与一键换号续接**：
   - `node "$team_cli" session list --workspace "$workspace" --json` 查看全部在岗成员（含 `router`）的 `orca_session_id`、`provider_session_id` 与对应 `resume_command`。
   - 额度耗尽切换新账号登录后，可直接运行 `node "$team_cli" member resume --workspace "$workspace" --role <岗位> --json`（支持 `--role router`、`--dry-run` 预览命令、`--provider-session-id` 补填）自动关旧窗、在新终端拉起对应 CLI 的 resume（对 `codex` 自动透传 `ORCA_*` 环境变量）并原地重绑身份。
   - 若旧成员未装钩子，可用 `node "$team_cli" session bind --workspace "$workspace" --role <岗位> --provider-session-id <id> --json` 补绑。
3. **自动重绑触发点**：除 CLI 钩子即时触发外，恢复后的窗口调用任意 `orca-team` 命令、其他成员给它发信/派工、`roster reconcile` 以及 `keepalive` 后台巡检都会在满足唯一性且旧窗已退出（含旧窗退回纯 bash 壳）的条件下自动完成原地重绑。
4. **手动兜底认领（`member reclaim`）**：若没有匹配到原会话 ID（例如重启恢复同窗格但新开对话，或完全跨新标签页手动接管），仍按原流程用 `member reclaim`（同窗格可直接认领；跨新窗格传 `--approval-ref`）：

```bash
# 查看会话绑定与恢复命令
node "$team_cli" session list --workspace "$workspace" --json
# 换号后自动关旧开新并续接原会话（--dry-run 仅预览命令）
node "$team_cli" member resume --workspace "$workspace" --role pm --json
# 同窗格恢复后的窗口本人自动匹配并认领
node "$team_cli" member reclaim --workspace "$workspace" --json
# 管理者将候选终端接回原席位（跨新窗格时补 --approval-ref）
node "$team_cli" member reclaim --workspace "$workspace" --member "$old_member_id" --address "$new_term" --json
# 跨新标签页恢复后的窗口本人经用户确认认领
node "$team_cli" member reclaim --workspace "$workspace" --role pm --approval-ref '用户确认重启后认领原主PM' --json
```

原进程仍在运行或未重启同终端 `/clear` 时拒绝认领（上下文切换仍走正常换代）。终端邮箱在重启后不持久化，认领成功后检查返回结果里的 `unfinished_dispatches` 与 `active_forwarded_task_ids`，按需请发件方重发重启前未读消息。

## router 交接

保留原面板。正常交接由原 router 执行第一条，原 router 失联时由用户指定的新 router 执行第二条。

```bash
node "$team_cli" router transfer --workspace "$workspace" --to-address "$new_address" --handoff-id "$handoff_id" --approval-ref "$approval_ref"
node "$team_cli" router takeover --workspace "$workspace" --approval-ref "$approval_ref"
```
