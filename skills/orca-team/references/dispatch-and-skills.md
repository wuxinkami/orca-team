# 派工、技能与原信回执

下列命令中的 `team_cli` 是[命令脚本](../scripts/orca-team.mjs)的绝对路径。`workspace` 是项目根目录，`member` 是 `roster list` 中的成员 ID 或可投递地址。

## 普通邮件与结构化派工

```bash
node "$team_cli" mail quick-send --workspace "$workspace" --to "$member" \
  --subject '验收数据' --type question --body '这次验收使用哪个数据集？' --json
node "$team_cli" dispatch --workspace "$workspace" --to "$member" --task "$task" \
  --packet-id "$packet_id" --path "$target" --body-file "$brief" --require-ack --json
```

`mail quick-send` 用于 `status` 或 `question`，不用控制头，不授写权。多行正文用 `--body-file`，原路回复用 `--reply-to "$msg_id"`。按岗位寻址时，`mail quick-send` 与 `mail send` 按生效包认别名，可用 `--pack <id>` 指定；直接用成员 ID 或地址不依赖路由。
`dispatch` 有 `--path` 时登记并封存写单，多个路径重复传入；只读派工不传路径。分步执行用 `claim acquire`、`packet build`、`mail send`。两种方式都在实际投递前核对授权；执行者仍须[自行核权](write-claims-and-git.md)。
`recipient_delivery_held` 表示宿主已收信但尚未唤醒成员。结果不明时保留原单和宿主给的重试号，不重签或重开窗口。

## 本单的技能

| `--active-skills-mode` | 封存进本单的技能 |
| --- | --- |
| `inherit` | 沿用岗位默认列表。 |
| `append` | 默认列表加上各个 `--skill`。 |
| `replace` | 只用本单列出的技能。 |
| `clear` | 本单不附加业务技能。 |

接单人在自己的 CLI 核实技能。必需技能缺失、被禁用或依赖不可用，暂停相关工作，原路回 `phase: blocked` 并写明原因。`--kind skill_check` 为只读核对，回实际来源、相关规则及“已核对、未执行”。

## 从原信回执

在自己的会话查收 Orca 邮件；未读为空可用 `orchestration check --all --full --json` 找已读原信。`--require-ack` 要先回 `phase: accepted`，完工后再回同一封信。回执编号须新建；`in_reply_to_packet` 填原派工单号，`--msg-id` 填原生消息 ID。

```text
schema: orca-team/packet/v1
kind: receipt
packet_id: receipt_export_completed
in_reply_to_packet: pkt_export
phase: completed
writes_stopped: true

已停止写入。npm test 已通过。
```

运行 `node "$team_cli" mail reply --workspace "$workspace" --msg-id "$msg_id" --packet-file "$receipt_file" --json`。检查结果、测试输出或产物放在回执正文中。
