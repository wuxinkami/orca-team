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

先用 `roster list` 核对席位下的 `current_member.member_id` 和轮次。由有关闭权限的会话执行，可跨轮次重复传 `--member`。只清理 orca-team 开出的终端和 Chat，保留历史记录、当前分工和手开加入的窗口。

```bash
node "$team_cli" member close --workspace "$workspace" --dead --member "$member_id" --json
```

命令会重新查询 Orca。仅凭 `unverified`、断连或休眠无法退役。宿主列表不完整、仍有对应会话、正在换代或投递结果不明时，成员会保留。批量执行时逐项检查 `results` 中的 `retired` 和 `blocked`。

有未完成派工或已投递的转发任务时，默认拒绝清理该成员。确认放弃这些任务后，可加 `--discard-readonly` 和 `--reason` 记录取消原因。此操作不向宿主发送关窗指令，也不能证明后台写入已停止。

```bash
node "$team_cli" member close --workspace "$workspace" --dead --member "$first_id" --member "$second_id" \
  --discard-readonly --reason '用户已关闭窗口并放弃旧任务' --json
```

## router 交接

保留原面板。正常交接由原 router 执行第一条，原 router 失联时由用户指定的新 router 执行第二条。

```bash
node "$team_cli" router transfer --workspace "$workspace" --to-address "$new_address" --handoff-id "$handoff_id" --approval-ref "$approval_ref"
node "$team_cli" router takeover --workspace "$workspace" --approval-ref "$approval_ref"
```
