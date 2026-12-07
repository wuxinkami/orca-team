# 写单与 Git

谁可签发或释放写单，以本轮编排包的 `manifest.json` 与 `orchestration.md` 为准。开始新轮不会改动旧席位或旧写单的包；签发默认沿用调用者席位的包，结清按写单留存的包核验。写单不授予 Git 权限。
下列命令中的 `team_cli` 是[命令脚本](../scripts/orca-team.mjs)的绝对路径，`workspace` 是当前工作区根目录。

## 登记与核验

```bash
node "$team_cli" claim acquire --workspace "$workspace" --task "$task" --packet-id "$packet_id" --to "$member" --path "$target" --json
node "$team_cli" claim check --workspace "$workspace" --packet-id "$packet_id" --path "$target" --json
node "$team_cli" claim list --workspace "$workspace" --json
node "$team_cli" pm delegate --workspace "$workspace" --task "$task" --seat "$seat" --json
```

签发人用 `claim acquire` 预留路径，或用 [dispatch](dispatch-and-skills.md) 登记并派发。执行者在自己的会话逐个传 `--path`，只在 `allowed: true`、写单 `active` 且身份和代次相符时动笔。移动文件要覆盖源和目的路径。`pm delegate --revoke` 撤回已有委托。
若报 `ERR_SESSION_SYNC_REQUIRED`，由秘书运行 `member sync-session` 后重新核验。`ERR_SESSION_IDENTITY_DRIFT` 表示已绑定的会话变了，不可当成首次同步。

## 保存回执与释放

执行者停写后从原信回 `phase: completed`、`writes_stopped: true`。管理人可直接持原生回信释放，或先保存可核验的证据、稍后释放：

```bash
node "$team_cli" claim release --workspace "$workspace" --packet-id "$packet_id" --reason completed --evidence-msg-id "$receipt_msg" --json
# 分两次办理时，改用下面两条。
node "$team_cli" claim record-receipt --workspace "$workspace" --packet-id "$packet_id" --evidence-msg-id "$receipt_msg" --json
node "$team_cli" claim release --workspace "$workspace" --packet-id "$packet_id" --reason completed --json
```

取消时用 `--reason cancelled` 和相应停写回执。阻塞、超时或投递排队不是停写证据。执行者正在[换代](handoff-protocol.md)时，普通释放不能解锁旧单。
同一工作树只由获用户授权的指定提交者串行暂存和提交。其他写者不动共享暂存区；遇到不明的已暂存改动保留原样。
