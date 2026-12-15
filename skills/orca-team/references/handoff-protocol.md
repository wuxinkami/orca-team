# 换代与 router 交接

上下文将满或收到交接要求时，旧成员立即停写并停止后台写入进程，再自行核对邮件头要求的技能。router 只办理交接。

## 换代顺序

管理者用 `handoff request` 发正式请求，取得 `handoff_id`。旧成员回信后，用同一消息 ID 保存快照并退役旧成员。

```bash
node "$team_cli" handoff request --workspace "$workspace" --seat "$seat" --reason '上下文将满' --json
# 收到旧成员的停写回执后
node "$team_cli" handoff save-snapshot --workspace "$workspace" --handoff-id "$handoff_id" --source-msg-id "$stop_reply_msg" --json
node "$team_cli" handoff close-old --workspace "$workspace" --handoff-id "$handoff_id" --stop-msg-id "$stop_reply_msg" --json
```

受管终端须核实进程退出，断连或超时不算。聊天和手开窗口保留，退役后停止派工。

按确认表开继任窗口，换用未确认的候选或配置须重新确认。快照路径不可读时加 `--inline-snapshot`。继任者只读核验，回信并通过 `complete` 后再接着做。

```bash
node "$team_cli" handoff spawn-successor --workspace "$workspace" --handoff-id "$handoff_id" --json
# 收到继任者对 handoff_verify 的回执后
node "$team_cli" handoff complete --workspace "$workspace" --handoff-id "$handoff_id" --verify-msg-id "$successor_reply_msg" --json
```

## 两封回执

按[原信回执格式](dispatch-and-skills.md#回执)分别回复交接请求和核验信。各用新单号，`phase: completed`，加同一 `handoff_id`。以下控制字段每行一个，空行后写正文。

- 旧成员加 `writes_frozen: true` 和 `detached_writers_stopped: true`。正文按下列六节填写，空项写“无”。PM 在「已完成」列明用户决定与授权范围，在「未完成」标出待答问题和提问窗口。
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

## 重启后认领原身份

电脑或 Orca 重启后，哪怕用 `agy --resume` / `claude --resume` 恢复原对话，终端句柄和进程 `incarnationId` 也会变化。先让 router 用 `router takeover` 恢复当值身份，再用 `member reclaim` 把已恢复的业务窗口原地接回原席位（保留 `member_id`、`seat_id`、角色等级、任务与未完成派工归属，历史端点归档供聊天室归属）。

1. 先查 `status` 或 `roster reconcile`，查看失联席位以及 `reclaim_candidates`（同窗格重启恢复或沿用原会话 ID 的自动匹配候选）。
2. **同窗格重启恢复或沿用原 `orca_session_id`**：恢复后的窗口本人可直接认领，无需额外审批；管理者也可传 `--address` 代为认领。
3. **关窗后新开标签页 `--resume` 恢复**：带用户明确确认传 `--approval-ref`，可用 `--member`、`--seat` 或 `--role` 指定要接回的席位。

```bash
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
