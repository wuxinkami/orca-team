---
name: orca-team-setup
description: 配置本机的 Orca 团队技能。用于检查 CLI 与已装 Agent、初始化路由、选择默认编排包、配置角色候选与技能，以及安装技能入口的软链。
---

# Orca 团队配置

`team_cli` 是[命令脚本](../orca-team/scripts/orca-team.mjs)的绝对路径，`workspace` 是项目根目录。配置不要求先绑定秘书。

## 初始化与选包

```bash
node "$team_cli" setup doctor --json
node "$team_cli" setup init --scope global --apply --json
node "$team_cli" setup pack list --workspace "$workspace" --json
node "$team_cli" setup form --workspace "$workspace" --pack "$pack" --markdown
```

`setup doctor` 检查 Orca、已装 Agent、配置和本地技能。`setup init` 只补缺失的路由；项目层用 `--scope workspace --workspace "$workspace"`。`init`、`set-role`、`bind-skill` 和 `link` 不加 `--apply` 只预览。
`setup pack list` 从 [orchestrations/](../orca-team/orchestrations/) 的 `<pack>/manifest.json` 发现模式，列出项目和全局配置。`setup form --pack <pack>` 只预览该模式的岗位。

- 要改长期回退包，运行 `setup pack use <pack> --workspace "$workspace"` 或 `setup pack use <pack> --global`。该命令立即保存，不关闭已有窗口。
- 只为一轮切换时，由当值秘书执行 `round start --workspace "$workspace" --pack <pack>`。命令级 `--pack` 优先于本轮模式；两者都不写路由。
- 项目 `.agents/orca-team/routing.json` 覆盖全局 `~/.agents/orca-team/routing.json`。同层优先读 `active_pack`，兼容 `active_orchestration`。岗位别名由所选包声明；同层的别名和规范名若配置不同，先核对差异再保留一份。
- 流程与岗位说明只从编排包读取；旧配置目录中的 Markdown 不读、不改、不删。本机 Orca 命令路径写在全局 `host.json`，不写入项目路由。

## 配置角色、技能和载体

```bash
node "$team_cli" setup set-role --scope workspace --workspace "$workspace" \
  --role "$role" --candidate codex --agent codex --model default --surface chat --set-default --apply
node "$team_cli" setup bind-skill --scope workspace --workspace "$workspace" --role "$role" --add "$skill_name" --apply
node "$team_cli" setup set-policy --scope global --fresh-worker-per-task true --apply
```

- **执行者复用开关（`fresh_worker_per_task`）**：可在全局 `~/.agents/orca-team/routing.json` 或项目 `.agents/orca-team/routing.json` 中设置（或运行 `setup set-policy`）。默认 `false`（关闭，创建如 `后端-01` 后持续复用）；设为 `true`（开启不复用）后，代码会在邮件头明确通知 PM 并在派工时硬校验：前后端等执行成员单次任务完工并释放写单后须关闭/退役，下个任务新开成员保证上下文干净。
- 候选未设置 `surface` 时跟随 Orca 的聊天或终端偏好。`--surface chat|terminal|auto` 可指定聊天、终端或恢复跟随；`cli` 等同 `terminal`，`default` 等同 `auto`。已有全局载体时，在项目层设置 `auto` 才会清除继承；编辑其他选项时省略该参数会保留现值。
- `--model default` 沿用本机模型；选 `--effort` 时须给出兼容模型。多岗位可用 `--from-json`。用 `--review-participant` 和 `--review-lead` 设置默认审查候选。`bind-skill` 只改岗位技能列表，不安装技能。

## 安装技能入口

- 常规安装与升级：运行 `npx github:wuxinkami/orca-team install`（带 SHA-256 回执的安全复制，支持交互多选或 `--agent <cli> --global|--project <dir>`）。
- 本地源码仓库开发软链：运行 `node "$team_cli" setup link --target codex --apply --json`，对所选 CLI 可重复 `--target`。该命令为 `orca-team` 和 `orca-team-setup` 建立软链，不覆盖同名文件，安装后保留源目录。
