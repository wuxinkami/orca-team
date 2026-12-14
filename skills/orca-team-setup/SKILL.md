---
name: orca-team-setup
description: 配置 Orca 团队。用于初始化模板、编辑编排和岗位、选择模型与技能，以及审核并发布全局或项目策略。支持本地网页和对话配置。
---

# 配置 Orca 团队

`team_cli` 为[命令脚本](../orca-team/scripts/orca-team.mjs)的绝对路径，`workspace` 为项目根目录。配置无需绑定 router。先预览，用户确认保存范围和内容后再写正式配置。

## 保存范围

| 范围 | 根目录 | 写入参数 |
| --- | --- | --- |
| 全局（默认） | `~/.agents/orca-team/` | `--scope global`，不传工作区 |
| 当前项目 | `<workspace>/.agents/orca-team/` | `--scope workspace --workspace "$workspace"` |

`config.json` 的 `active_pack` 选择默认策略。同名策略优先使用项目的完整 `orchestrations/<策略>/`，否则用全局。出厂模板和旧版路由只用于预填，不能直接运行。`host.json`、`runtime/`、`session/` 和 `.setup-drafts/` 只存全局。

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
```

`set-policy` 还支持 `--fresh-worker-per-task`、`--allow-multi-pm`、`--base-branch`。`set-role` 可传 `--effort`、`--surface`、`--set-default`、`--review-lead` 和 `--review-participant`。解绑技能用 `--remove`。

重新运行 `setup form` 核对生效配置。草稿发布成功后用 `setup ui-stop --draft "$draft_file" --clean-draft` 清理。需要为本机 Agent 建立技能软链时用 `setup link --apply`。
