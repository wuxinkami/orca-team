---
name: orca-team-setup
description: 配置与创作本机的 Orca 团队编排策略。用于将出厂预装模板落盘为可运行策略、在无倒计时本地网页配置台中新建或编辑完整编排策略（含 orchestration.md、各角色职责 .md 与本机模型/思考等级/载体/技能路由），并由 Agent 核查补全后交用户审核发布到全局或项目的 .agents/orca-team/orchestrations/ 目录。
---

# Orca 团队策略配置与创作

`team_cli` 是[命令脚本](../orca-team/scripts/orca-team.mjs)的绝对路径，`workspace` 是当前项目根目录。配置与创作策略不要求先绑定秘书。

**核心原则**：
- 技能自带的 `skills/orca-team/orchestrations/`（`default`、`mattpocock`）仅是**只读出厂预装模板，严禁直接运行**。
- **一个文件夹 = 一套完整可运行策略**：每套策略必须落盘到 `.agents/orca-team/orchestrations/<策略>/`（同时包含 `manifest.json`、`orchestration.md`、`roles/*.md` 与 `routing.json`），支持写入**全局** `~/.agents/orca-team/orchestrations/<策略>/`（默认）或**当前项目** `<workspace>/.agents/orca-team/orchestrations/<策略>/`。
- **同名项目优先**：运行时优先采用当前项目的 `.agents/orca-team/orchestrations/<策略>/`，项目没有再用全局；手动删除 `.agents/orca-team/orchestrations/` 即清空可运行策略（不会从出厂模板或旧版 `packs/` 自动复活）。

## 配置与创作流程（未获最终审核确认前不落盘）

支持**两种交互方式**：优先使用**临时本地网页策略配置台（推荐，支持无倒计时编辑整套策略与角色 `.md`）**，也支持纯对话表格确认。

### 方式 A：临时本地网页策略配置台（推荐）

1. **启动临时配置台（自动在系统默认浏览器打开，无倒计时自动关闭）**
   ```bash
   node "$team_cli" setup ui --workspace "$workspace" --json
   ```
   - 该命令启动一个仅监听 `127.0.0.1` 的临时 Node 页面（带一次性 token），默认调用系统默认浏览器（Edge / Chrome / Safari 等）打开，**默认不设倒计时自动关闭**（只在用户点击暂存/取消或 Agent 执行 `setup ui-stop` 时关闭）。
   - 向用户发回配置页链接并提示：在网页内可以：
     - 选择保存作用域：**全局（默认）** 或 **当前项目**（均为完整 `orchestrations/<策略>/` 文件夹）；
     - 从出厂模板（`default`、`mattpocock`）启用配置、编辑已有策略，或点 **「+ 新建自定义编排策略」** 创作全新蜂群模式（不要求有秘书、PM 或写单角色）；
     - 在同一页面完整编辑策略元数据、开关 `fresh_worker_per_task` / `allow_multi_pm`（多任务并行 PM）/ `task_worktree`（临时 Orca Worktree 模式 `ask`/`off`/`auto` 与默认基线分支）与开工确认门槛、编辑 **`orchestration.md`**、增删岗位、为 `grill`/`pm`/`reviewer` 或自定义主副角色增删副角色、打开抽屉编辑每个岗位的 **`roles/<岗位>.md`**（也可只写简述交由 Agent 补全），并按需点「查模型」拉取本机真实模型与本机已装 Skill。
   - **改完点击「暂存草稿并关闭服务」**后回到会话回复（网页绝不直接修改正式策略目录，点击后临时端口立即自动关闭）。

2. **用户回到会话回复后，读取草稿、核查并按需代写补全**
   ```bash
   node "$team_cli" setup ui-draft --workspace "$workspace" --draft "$draft_file" --json
   ```
   - 草稿保存在 `~/.agents/orca-team/.setup-drafts/draft_*.json`。
   - 仔细核查 `errors`、`warnings` 和每套启用策略的完整内容（`manifest`、`orchestration_md`、`roles_md`、Agent 拼写、思考等级/模型匹配、秘书技能隔离、`active_pack` 合法性等）。
   - **若用户对新策略或角色只写了简述**：由 Agent 依据简述与 `orca-team` 底座规范代为补全完整的 `manifest.json`、`orchestration.md` 与 `roles/*.md`（写单签发或阶段确认等权限意图不明时先向用户追问，绝不凭空扩大写权）。
   - **补全或修正后必须交由用户审核**（在会话展示完整摘要/差异，或把补全后的草稿回载进 `setup ui --workspace "$workspace" --draft "$draft_file" --json` 让用户在网页审阅修改）。

3. **用户审核确认后，原子发布到目标 `orchestrations/<策略>/` 并清理草稿**
   ```bash
   node "$team_cli" setup pack publish --scope "$scope" --workspace "$workspace" --draft "$draft_file" --apply --json
   node "$team_cli" setup ui-stop --draft "$draft_file" --clean-draft --json
   ```
   - 仅当 `--scope workspace` 时传 `--workspace "$workspace"`；全局发布使用 `--scope global`。
   - 也可以通过 `--from-json <strategy_bundle.json>` 发布 Agent 补全并经用户审核定稿的完整策略 JSON。
   - 发布完成后对已配置策略运行 `setup form --workspace "$workspace" --pack "$pack" --markdown` 回显最终生效配置表。

### 方式 B：纯对话表格配置

1. **探查现状并预览模板或已配置策略（只读）**
   ```bash
   node "$team_cli" setup doctor --json
   node "$team_cli" setup pack list --workspace "$workspace" --json
   node "$team_cli" setup form --workspace "$workspace" --pack default --markdown
   node "$team_cli" setup form --workspace "$workspace" --pack mattpocock --markdown
   ```
   此阶段不传 `--apply`，也不运行 `setup pack use`。

2. **展示全部可配置项并请用户最终确认**
   向用户一次性完整列出全部可配置项（保存范围全局/当前项目、要配置或新建的策略列表、默认激活策略 `active_pack`、`fresh_worker_per_task`、`setup form --markdown` 完整 8 列岗位表含主副标记与 `说明` 列）。

3. **按确认范围统一落盘并复核**
   - 全局（默认）：所有写入命令统一使用 `--scope global`（`setup pack use` 使用 `--global`），只写 `~/.agents/orca-team/orchestrations/<策略>/` 与 `~/.agents/orca-team/config.json`。
   - 当前项目：统一使用 `--scope workspace --workspace "$workspace"`，写 `<workspace>/.agents/orca-team/orchestrations/<策略>/` 与 `<workspace>/.agents/orca-team/config.json`。

## 目录隔离约定

- 全局全部资产与运行态**仅存放在 `~/.agents/orca-team/`**：
  - `config.json`（默认激活策略 `active_pack`）
  - `orchestrations/<策略>/`（完整策略目录：`manifest.json`、`orchestration.md`、`roles/*.md`、`routing.json`）
  - `host.json`（本机 Orca CLI 路径，仅存于全局）
  - `runtime/`（工作区运行态）、`session/`（轮次台账）与 `.setup-drafts/`（临时草稿）
- 项目级覆盖**仅存放在 `<workspace>/.agents/orca-team/`**（`config.json` 与完整 `orchestrations/<策略>/` 目录）。
- 旧版 `packs/<策略>/routing.json` 与 v1 平铺 `routing.json` 仅在 `setup` 时作为预填参考读取，不再作为运行时入口；手动删除 `.agents/orca-team/` 即可彻底清理重来。

## 命令参考（默认全局）

```bash
# 1. 从出厂模板落盘完整策略文件夹到 ~/.agents/orca-team/orchestrations/<pack>/
node "$team_cli" setup init --scope global --pack "$pack" --apply --json

# 2. 原子发布完整自定义或修改后的策略（支持 --draft 或 --from-json）
node "$team_cli" setup pack publish --scope global --draft "$draft_file" --apply --json

# 3. 修改指定策略的执行 Agent 复用、多任务并行 PM 与临时 Worktree 策略
node "$team_cli" setup set-policy --scope global --pack "$pack" --fresh-worker-per-task false --allow-multi-pm false --worktree-mode ask --base-branch dev --apply --json

# 4. 修改指定策略的岗位工具、模型、思考等级、载体与默认审查组合
node "$team_cli" setup set-role --scope global --pack "$pack" \
  --role "$role" --candidate codex --agent codex --model default --surface auto --set-default --apply --json

# 5. 修改指定策略的岗位默认 Skill
node "$team_cli" setup bind-skill --scope global --pack "$pack" --role "$role" --add "$skill_name" --apply --json

# 6. 设置默认激活策略（仅允许激活已落盘的可运行策略）
node "$team_cli" setup pack use "$active_pack" --global --json

# 7. 启动/核查/停止临时本地网页策略配置台（无倒计时）
node "$team_cli" setup ui --workspace "$workspace" --json
node "$team_cli" setup ui-draft --workspace "$workspace" --draft "$draft_file" --json
node "$team_cli" setup ui-stop --draft "$draft_file" --clean-draft --json

# 8. 为本机已装 Agent 工具建立技能入口软链
node "$team_cli" setup link --apply --json
```
