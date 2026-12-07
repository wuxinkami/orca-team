# 审查与翻译命令

下列命令中的 `team_cli` 是[命令脚本](../scripts/orca-team.mjs)的绝对路径，`workspace` 是当前工作区。

## 登记审查

```bash
node "$team_cli" review start --workspace "$workspace" --role reviewer --task "$task" \
  --participant "$lead" --participant "$peer" --lead "$lead" --json
node "$team_cli" dispatch --workspace "$workspace" --kind review --round "$round" \
  --to "$member" --task "$task" --body-file "$review_brief" --json
node "$team_cli" review record --workspace "$workspace" --round "$round" \
  --candidate "$candidate" --packet-id "$review_packet" --summary "$finding" --json
node "$team_cli" review summarize --workspace "$workspace" --round "$round" --json
```

`review start` 只登记审查轮次，不开窗。传一个 `--participant` 为单人，多人逐个传入；每人绑定一个独立的在线会话。若同一候选有多个窗口，用 `--bind "$candidate=$address"` 指定。
参与者在各自的会话用发给自己的审查单号登记意见。全部登记后，本轮主审才能汇总。`summarize` 只标记汇总，不代发原生回信。

## 绑定与核对翻译回程

```bash
node "$team_cli" translator bind --workspace "$workspace" --speaker "$speaker_address" \
  --translator "$translator_address" --round "$round" --question-id Q1 --question-id Q2 --json
node "$team_cli" translator resolve --workspace "$workspace" --round "$round" \
  --question-id Q1 --reply "$user_reply" --json
```

发言方和翻译者须是两个可核实的会话。翻译者按轮次、题号和绑定身份解析回程地址，用原生邮件向发言方传回用户原话。`resolve` 不发送邮件；返回 `grants_approval: false`，不代表用户批准执行。
