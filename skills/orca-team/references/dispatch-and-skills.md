# 派工与回信

从 `roster list` 取成员 ID 或地址作为 `member`。按岗位发送时使用生效策略的别名，可用 `--pack` 指定策略。

```bash
node "$team_cli" dispatch --workspace "$workspace" --to "$member" --task "$task" \
  --packet-id "$packet_id" --body-file "$brief" --json
node "$team_cli" mail quick-send --workspace "$workspace" --to "$member" \
  --subject '验收数据' --type question --body '使用哪个数据集？' --json
```

- 派工用 `dispatch`，或分步用 `packet build` 和 `mail send`。`--path` 可重复，只提示相关文件。确需确认收件才加 `--require-ack`。
- 普通提问用 `question`，按要求报进度用 `status`。多行用 `--body-file`，回复加 `--reply-to "$msg_id"`。
- `recipient_delivery_held` 表示宿主已收信，成员尚未唤醒。结果不明时保留原单和重试号，勿重复派工或开窗。

## 技能

普通派工读本团队临时路由（`status` 返回的 `runtime_routing_file`，即 `~/.agents/orca-team/runtime/<workspaceKey>/orchestrations/<策略>/routing.json`）的岗位默认技能。续派用 `--continues-packet`，未另指定技能或模式时沿用原单。动作技能见 `manifest.json` 的 `action_skills`，必需技能不可移除。

| `--active-skills-mode` | 作用 |
| --- | --- |
| `inherit` | 沿用默认列表 |
| `append` | 加入各个 `--skill` |
| `replace` | 只用指定技能 |
| `clear` | 清空可选技能 |

收件人按「本单激活技能」自行加载。必需技能不可用时暂停相关工作，回报阻塞原因。`--kind skill_check` 只核对来源和规则，注明“已核对、未执行”。

## 回执

用 `mail inbox` 查本人近期邮件摘要（默认最近 10 条、不含正文且不改变未读游标，可加 `--packet-id` 或 `--unread`），需要看单封原信全文或核对原单头时用 `mail show --msg-id "$msg_id"`。仅 `require_ack: true` 时先回 `accepted`。阻塞回 `blocked`，完工停写后回一次 `completed`。

```bash
node "$team_cli" mail inbox --workspace "$workspace" --limit 10 --json
node "$team_cli" mail show --workspace "$workspace" --msg-id "$msg_id" --json
```

每封回执用新 `packet_id`，`in_reply_to_packet` 填原派工单号。空行后写结果和证据。

```text
schema: orca-team/packet/v1
kind: receipt
packet_id: receipt_export_completed
in_reply_to_packet: pkt_export
phase: completed
writes_stopped: true

已停写，npm test 通过。
```

`msg_id` 填原信的消息 ID，`receipt_file` 指向回执文件。

```bash
node "$team_cli" mail reply --workspace "$workspace" --msg-id "$msg_id" --packet-file "$receipt_file" --json
```
