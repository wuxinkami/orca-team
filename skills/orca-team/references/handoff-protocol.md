# 换代与秘书交接

上下文将满或收到交接要求时，旧成员立即停写并停止后台写入进程，再自行核对邮件头要求的技能。秘书只办理交接。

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

- 旧成员加 `writes_frozen: true` 和 `detached_writers_stopped: true`。正文按下列六节填写，空项写“无”。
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

## 秘书交接

保留原面板。正常交接由原秘书执行第一条，原秘书失联时由用户指定的新秘书执行第二条。

```bash
node "$team_cli" secretary transfer --workspace "$workspace" --to-address "$new_address" --handoff-id "$handoff_id" --approval-ref "$approval_ref"
node "$team_cli" secretary takeover --workspace "$workspace" --approval-ref "$approval_ref"
```
