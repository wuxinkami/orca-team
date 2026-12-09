---
name: orca-team-setup
description: 配置本机的 Orca 团队技能。用于检查 CLI 与已装 Agent、为每套蜂群策略独立初始化或修改 routing.json、选择默认激活策略、设置执行者复用开关、配置岗位工具/模型/思考等级/载体与技能，以及安装技能入口的软链。
---

# Orca 团队配置

`team_cli` 是[命令脚本](../orca-team/scripts/orca-team.mjs)的绝对路径，`workspace` 是当前项目根目录。配置不要求先绑定秘书。

**核心原则**：每套蜂群策略（如 `default`、`mattpocock`）拥有**各自独立的 `packs/<策略>/routing.json`**，互不共享、互不覆盖；**只有已独立配置过 `routing.json` 的蜂群策略，才能被 `orca-team` 使用或设为默认激活策略**。

## 配置流程（未获最终确认前不落盘）

支持**两种交互方式**：优先使用**临时可视化配置页（推荐，方便多策略切换与一键增删副角色）**，也支持纯对话表格确认。**无论哪种方式，最终正式写入 `.agents/orca-team/` 均须经 Agent 检验并获用户确认后执行。**

### 方式 A：临时本地可视化配置页（推荐）

1. **启动临时配置页（优先在 Orca 内置浏览器打开）**
   ```bash
   node "$team_cli" setup ui --workspace "$workspace" --json
   ```
   - 该命令启动一个仅监听 `127.0.0.1` 的临时 Node 页面（带一次性 token 与自动超时关闭），优先调用 `orca tab create` 在 Orca 内置浏览器打开，非 Orca 环境自动回退系统浏览器并输出本机 URL。
   - 向用户发回配置页链接并提示：在页面中可选择**全局（默认）或当前项目**、勾选要独立配置的蜂群策略（`default`、`mattpocock` 等）、切换默认激活策略、开关 `fresh_worker_per_task`、点「+ 添加副角色」为 `grill` / `pm` / `reviewer` 增删副角色、按需点「查模型」拉取本机真实模型。**改完点击「暂存草稿并关闭服务」**后回到本会话回复（网页绝不直接修改正式 `routing.json`，点击后临时 Node 端口立即自动关闭）。

2. **用户回到会话回复后，读取并检验草稿**
   ```bash
   node "$team_cli" setup ui-draft --workspace "$workspace" --draft "$draft_file" --json
   ```
   - 草稿保存在 `~/.agents/orca-team/.setup-drafts/draft_*.json`（仍严格位于 `.agents/orca-team/` 内）。
   - 仔细核查 `errors`、`warnings` 和 `draft` 中的每个字段（如用户手写拼错 Agent 名为 `codez`、填写了本机未装 Agent、无模型却选了思考等级、技能名拼错、或 `active_pack` 未包含在已配置策略内）。
   - 若有错误或可疑项：向用户指出问题并确认修改方案（或用 `setup ui --workspace "$workspace" --draft "$draft_file" --json` 重新载入草稿让用户修改），**绝不直接强行写入错误配置**。

3. **检验无误后，由 Agent 按确认范围正式落盘并清理草稿**
   - 按用户草稿确认的 `scope`（全局统一 `--scope global` / `--global`；当前项目统一 `--scope workspace --workspace "$workspace"`），逐套策略执行正式 `setup init`、`setup set-policy`、`setup set-role`、`setup bind-skill` 与 `setup pack use` 写入 `.agents/orca-team/`。
   - 正式落盘成功后，关闭可能残留的临时进程并清理草稿文件：
     ```bash
     node "$team_cli" setup ui-stop --draft "$draft_file" --clean-draft --json
     ```
   - 最后对已配置策略运行 `setup form --workspace "$workspace" --pack "$pack" --markdown` 回显落盘后的完整 8 列配置表。

### 方式 B：纯对话表格配置

1. **探查现状并生成各策略的全量配置表（只读）**
   运行以下只读命令收集环境、各蜂群策略配置状态与岗位表（需要查询某款 Agent 的可选模型时，再按需调用 `orca-ide agent models --agent <id> --json`）：
   ```bash
   node "$team_cli" setup doctor --json
   node "$team_cli" setup pack list --workspace "$workspace" --json
   node "$team_cli" setup form --workspace "$workspace" --pack default --markdown
   node "$team_cli" setup form --workspace "$workspace" --pack mattpocock --markdown
   ```
   若有其他内置蜂群策略，按同样方式用 `--pack <id>` 预览。此阶段不传 `--apply`，也不运行 `setup pack use`。

2. **展示全部可配置项并请用户最终确认**
   向用户一次性完整列出全部可配置项（若用户已提出改动意图，先整理为**拟落盘的完整最终配置**再请确认）：
   - **保存位置（必确认，默认全局）**：全局 `~/.agents/orca-team/`（**默认**）还是当前项目 `<workspace>/.agents/orca-team/`；
   - **各蜂群策略独立配置状态**：列明 `default`、`mattpocock` 等全部策略当前是否已独立配置 `packs/<策略>/routing.json`（明确提示未配置策略不可被 `orca-team` 使用），并确认本次要配置哪一套或哪几套策略；
   - **默认激活的蜂群策略（`config.json` 中的 `active_pack`）**：从已配置（或本次一并配置）的策略中确认默认激活项；
   - **每套拟配置策略的执行 Agent 复用开关（`fresh_worker_per_task`）**：按策略独立配置（`false` 默认持续复用，如创建 `后端-01` 后一直复用；`true` 开启不复用，执行成员完成单次任务并释放写权后关闭/退役，下个任务新开窗口）；
   - **每套拟配置策略的岗位配置（必须原样保留 `setup form --markdown` 的完整 8 列 Markdown 表格，严禁删减 `说明` 列或改写身份列）**：
     - 8 列依次为：`身份 | 默认状态 | Agent | 模型 | 思考等级 | 载体（来源） | 默认启用 Skill | 说明`；
     - **`pm`、`reviewer` 与 `grill` 均为主副模式**：身份列必须显示为 `pm(主)` / `pm(副)`、`reviewer(主)` / `reviewer(副)`、`grill(主)` / `grill(副)`（**严禁在身份列拼接 `codex`/`agy` 等候选 ID**）；主身份的 `说明` 列须注明「最少1主0副，可以多副，主角色接管副角色统一汇总报告」；
     - 每个身份的 `说明` 列都必须保留该身份的简述用途。

   **完成标准**：用户已明确确认**保存位置（全局或当前项目）**、要配置的策略、默认激活策略以及每套策略的全部配置项。

3. **按确认范围统一落盘并复核**
   - 确认写入**全局（默认）**：所有写入命令统一使用 `--scope global`（`setup pack use` 使用 `--global`），只写 `~/.agents/orca-team/packs/<策略>/routing.json` 与 `~/.agents/orca-team/config.json`。
   - 确认写入**当前项目**：所有写入命令统一使用 `--scope workspace --workspace "$workspace"`（`setup pack use` 使用 `--workspace "$workspace"`），只写 `<workspace>/.agents/orca-team/packs/<策略>/routing.json` 与 `<workspace>/.agents/orca-team/config.json`。
   - 同一轮确认的所有修改必须落入用户指定的同一范围，不跨层混写，且每条命令显式传 `--pack "$pack"` 防止写错策略。落盘完成后对已配置策略重新运行 `setup form --workspace "$workspace" --pack "$pack" --markdown` 回显最终生效配置。

## 目录隔离约定

- 全局配置与全部运行态**全部且仅存放在 `~/.agents/orca-team/`**：
  - `config.json`（默认激活策略 `active_pack`）
  - `packs/<策略>/routing.json`（每套蜂群策略各自独立的路由配置，如 `packs/default/routing.json`、`packs/mattpocock/routing.json`）
  - `host.json`（本机 Orca CLI 路径，固定仅存于全局）
  - `runtime/`（全部工作区运行态）与 `session/`（轮次台账）
- 项目级覆盖配置**仅存放在 `<workspace>/.agents/orca-team/`**（可选 `config.json` 与 `packs/<策略>/routing.json`）；
- 所有配置与运行态文件严格限制在 `.agents/orca-team/` 文件夹内，不写入其他任何位置；手动删除该文件夹即可彻底清理配置与运行态并重新初始化。

## 命令参考（默认全局）

以下命令示例均按**全局（默认）**给出；若用户确认写入**当前项目**，统一把 `--scope global` 替换为 `--scope workspace --workspace "$workspace"`，把 `setup pack use ... --global` 替换为 `setup pack use ... --workspace "$workspace"`。

```bash
# 1. 为指定策略独立初始化 packs/<pack>/routing.json（不加 --apply 只预览；不自动初始化其他策略）
node "$team_cli" setup init --scope global --pack "$pack" --apply --json

# 2. 为指定策略设置执行 Agent 复用开关（false 持续复用 / true 单任务新开；项目层传 inherit 恢复继承全局）
node "$team_cli" setup set-policy --scope global --pack "$pack" --fresh-worker-per-task false --apply --json

# 3. 为指定策略配置岗位工具、模型、思考等级、载体与默认审查组合（多岗位可用 --from-json）
node "$team_cli" setup set-role --scope global --pack "$pack" \
  --role "$role" --candidate codex --agent codex --model default --surface auto --set-default --apply --json

# 4. 为指定策略配置岗位默认启用的 Skill（只改列表，不安装技能）
node "$team_cli" setup bind-skill --scope global --pack "$pack" --role "$role" --add "$skill_name" --apply --json

# 5. 设置默认激活的蜂群策略（写入 config.json；仅允许激活已配置过的策略，立即保存且不关闭已有窗口）
node "$team_cli" setup pack use "$active_pack" --global --json
```

- 项目 `.agents/orca-team/packs/<pack>/routing.json` 仅覆盖全局同策略的 `routing.json`，策略之间完全隔离。岗位别名由所选包声明；同层别名与规范名冲突时先核对差异再保留一份。
- 候选未设 `surface` 时跟随 Orca 的聊天或终端偏好；`--surface chat|terminal|auto` 分别指定聊天、终端或恢复跟随（`cli` 等同 `terminal`，`default` 等同 `auto`）。已有全局载体时，项目层设 `auto` 才会清除继承；编辑其他选项时省略该参数会保留现值。
- `--model default` 沿用本机默认模型；指定 `--effort` 时须同时指定兼容模型。用 `--review-lead` 与 `--review-participant` 配置默认审查组合，用 `--enabled true|false` 与 `--default-active true|false` 调整岗位启用状态。
- 仅为一轮切换蜂群策略时，由当值秘书执行 `round start --workspace "$workspace" --pack <pack>`（仅允许切到已配置过的策略，不改 `config.json`）。流程与岗位说明均从 [orchestrations/](../orca-team/orchestrations/) 读取。

## 安装技能入口

- 常规安装与升级：运行 `npx github:wuxinkami/orca-team install`（安装技能本身到各 CLI 的 skills 目录，与 `.agents/orca-team/` 配置/运行态目录分离）。
- 本地源码仓库开发软链：运行 `node "$team_cli" setup link --target codex --apply --json`（可重复 `--target`），建立 `orca-team` 与 `orca-team-setup` 软链，不覆盖同名文件。
