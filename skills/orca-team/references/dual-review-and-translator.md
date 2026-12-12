# 审查与翻译

## 审查

先开窗，每位参与者绑定独立在线会话。`review start` 只登记轮次。单人只传主审，多人逐个加 `--participant`。同一候选有多个窗口时加 `--bind "$candidate=$address"`。

```bash
node "$team_cli" review start --workspace "$workspace" --role reviewer --task "$task" \
  --participant "$lead" --participant "$peer" --lead "$lead" --json
node "$team_cli" dispatch --workspace "$workspace" --kind review --round "$round" \
  --to "$member" --task "$task" --body-file "$review_brief" --json
node "$team_cli" review record --workspace "$workspace" --round "$round" \
  --candidate "$candidate" --packet-id "$review_packet" --summary "$finding" --json
node "$team_cli" review summarize --workspace "$workspace" --round "$round" --json
```

用 `review start` 返回的轮次 ID 逐人派单。各自在本人会话用收到的审查单号登记。要求技能证据时，给 `review record` 加 `--skill-evidence`，传入含 `skill`、`source`、`rule` 的 JSON 数组。全部登记后由主审汇总并另回原信，`summarize` 不发信。

## 翻译

发言人和翻译者须为两个可核实的会话。

```bash
node "$team_cli" translator bind --workspace "$workspace" --speaker "$speaker_address" \
  --translator "$translator_address" --round "$round" --question-id Q1 --question-id Q2 --json
node "$team_cli" translator resolve --workspace "$workspace" --round "$round" \
  --question-id Q1 --reply "$user_reply" --json
```

翻译者按轮次和题号查回信地址，再把用户原话发给原发言人。`resolve` 只查地址，`grants_approval: false` 表示未授权。
