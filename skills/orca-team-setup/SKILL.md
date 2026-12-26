---
name: orca-team-setup
description: 初始化、编辑并发布全局或项目的 Orca 团队编排与岗位模型策略。
disable-model-invocation: true
---

# 配置 Orca 团队

`team_cli` 为[命令脚本](../orca-team/scripts/orca-team.mjs)的绝对路径，`workspace` 为项目根目录。配置无需绑定 router。先预览，用户确认保存范围和内容后再写正式配置。

## 保存范围

| 范围 | 根目录 | 写入参数 |
| --- | --- | --- |
| 全局（默认） | `~/.agents/orca-team/` | `--scope global`，不传工作区 |
| 当前项目 | `<workspace>/.agents/orca-team/` | `--scope workspace --workspace "$workspace"` |

`config.json` 的 `active_pack` 选择默认策略。同名策略优先使用项目的完整 `orchestrations/<策略>/`，否则用全局。出厂模板和旧版路由只用于预填，不能直接运行。全局和项目 `orchestrations/<策略>/routing.json` 是首次创建团队时的默认值：团队首次启动会把当时的生效路由复制到 `~/.agents/orca-team/runtime/<workspaceKey>/orchestrations/<策略>/routing.json`，此后该团队每次开窗、续开、换代和派工默认技能都直接以硬盘上这份临时路由为准。中途调整已有团队直接修改该临时路由（立即对后续新开窗和换代生效），或通过 `roster kickoff-confirm --schedule-json` 写入临时路由；用 `setup set-role`/`set-policy` 等改动全局或项目配置只影响后续新建团队。`host.json`、`runtime/`、`session/` 和 `.setup-drafts/` 只存全局。

## 网页配置

1. 运行以下命令，把本地链接发给用户。页面仅监听本机，默认在系统浏览器打开，无倒计时。
   ```bash
   node "$team_cli" setup ui --workspace "$workspace" --json
   ```
2. 用户可选模板、编辑已有策略或新建策略，配置岗位、模型、技能和工作树。自定义策略可不设 router 或 PM。点「暂存草稿并关闭服务」后只保存草稿。
3. 用户返回后读取草稿，按下方清单核对。需要回到网页时，在启动命令加 `--draft "$draft_file"`。
   ```bash
   node "$team_cli" setup ui-draft --workspace "$workspace" --draft "$draft_file" --json
   ```

## 对话配置

先检查环境和策略，逐套展示完整的八列岗位表，保留主副标记与说明。预览时不传 `--apply`，不执行 `setup pack use`。

```bash
node "$team_cli" setup doctor --json
node "$team_cli" setup pack list --workspace "$workspace" --json
node "$team_cli" setup form --workspace "$workspace" --pack "$pack" --markdown
```

## 核对与确认

- 核对保存范围、启用策略和默认策略。检查开工与阶段确认、并行 PM、成员复用、工作树和基线。
- 检查 `errors`、`warnings`、岗位候选、Agent 拼写、模型、思考等级、载体和技能。router 只能用 `orca-team`、`orca-team-setup`。
- 检查 `setup doctor --json` 返回的 `session_hooks` 状态：若有本机 CLI（`claude`、`codex`、`antigravity`、`pi`）尚未安装会话自动归队钩子，在确认清单中说明安装后切号重登或手动 `--resume` 可自动保留团队成员与 `router` 身份（非破坏追加，不覆盖现有钩子），并在用户确认发布时一并执行 `setup hooks --apply`（除非用户明确跳过）。
- 每套策略需有 `manifest.json`、`routing.json`、`orchestration.md` 和 `roles/*.md`。用户只写了简述时补全草稿，阶段确认意图不明时询问。
- 编排、岗位说明和摘要只写流程、职责与交付要求。可变设置引用 JSON 字段。技能由派工邮件头指定，不抄技能表。
- 向用户展示配置和补全后的差异，或让用户在网页复核。确认后按所选范围发布。

## 发布与复核

下列命令以全局为例。项目配置按上表替换范围参数。只执行用户选定的操作。

```bash
# 发布草稿。审核过的完整策略文件可改用 --from-json "$bundle_file"
node "$team_cli" setup pack publish --scope global --draft "$draft_file" --apply --json

# 从模板初始化新策略
node "$team_cli" setup init --scope global --pack "$pack" --apply --json

# 局部调整只传要改的参数
node "$team_cli" setup set-policy --scope global --pack "$pack" --worktree-mode "$mode" --apply --json
node "$team_cli" setup set-role --scope global --pack "$pack" --role "$role" \
  --candidate "$candidate" --agent "$agent" --model "$model" --apply --json
node "$team_cli" setup bind-skill --scope global --pack "$pack" --role "$role" --add "$skill_name" --apply --json

# 只激活已配置的策略
node "$team_cli" setup pack use "$active_pack" --scope global --json

# 安装会话自动归队钩子（claude/codex/antigravity/pi；已装时幂等跳过，不覆盖现有钩子；卸载加 --uninstall --apply）
node "$team_cli" setup hooks --apply --json
```

`set-policy` 还支持 `--fresh-worker-per-task`、`--allow-multi-pm`、`--base-branch`。`set-role` 可传 `--effort`、`--surface`、`--set-default`、`--review-lead` 和 `--review-participant`。解绑技能用 `--remove`。

常驻岗位缓存保活写入 `~/.agents/orca-team/config.json` 的 `keepalive` 字段（全局 `default_minutes` 与单工具 `agents.<tool>`，单工具优先级高于全局，`0` 为关闭、`-1` 为继承全局，默认监控 `roles: ["router", "pm"]`，本地管理台默认端口 `ui_port: 18790`）。可通过 `setup set-keepalive --default-minutes <N> --agent <tool> --minutes <M> --apply --json` 配置，或运行 `web` / `keepalive ui` 在浏览器本地管理台中统一查看在线/失联/手开成员、清理僵尸角色与幽灵团队、一键认领重启后的窗口、修改全局保活配置并动态开关保活。

重新运行 `setup form` 核对全局/项目默认配置。要查看某个团队实际使用的临时路由路径，运行 `status --workspace "$workspace" --json` 看 `runtime_routing_file`；直接修改该临时路由文件后立即对本团队后续开窗、换代和派工生效（无需重跑 `kickoff-confirm`）。草稿发布成功后用 `setup ui-stop --draft "$draft_file" --clean-draft` 清理。需要为本机 Agent 建立技能软链时用 `setup link --target <cli> --apply`（默认会同步安装对应 CLI 的会话自动归队钩子，传 `--no-hooks` 可跳过）。
