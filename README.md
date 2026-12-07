# orca-team

在一个 Orca 工作区组织可见的 Agent 团队。秘书开关窗口；负责人用原生邮件派工，写者先核对可改的路径。仅开窗时成员待命，不会自动开始改文件。

仓库包含两个配套技能：`orca-team`（团队编排与运行时 CLI）和 `orca-team-setup`（环境体检、路由初始化与角色配置）。

## 安装

需要 Node.js 20 或更新版本。实际开窗和收发邮件还需要本机安装 Orca 与目标 Agent。

### 1. 使用安装器从 GitHub 安装（推荐）

运行交互式安装器。用 `↑↓` 选择安装范围（全局 / 项目），回车确认；再用 `↑↓` 移动、空格勾选目标 Agent / CLI，回车开始安装（按 `Esc` 或 `Ctrl+C` 取消）：

```bash
npx github:wuxinkami/orca-team install
```

也可以直接用参数非交互安装（`--agent` 与 `--target` 等价，可用 `-a` 简写）：

```bash
# 安装到全局（推荐，所有 Orca 工作区直接可用）
npx github:wuxinkami/orca-team install --agent codex,claude,antigravity --global

# 安装到指定项目
npx github:wuxinkami/orca-team install --agent codex,claude --project /path/to/project
```

如果经常使用，也可以全局安装 CLI 后直接调用 `orca-team`：

```bash
npm install -g github:wuxinkami/orca-team
orca-team install
orca-team status --global
orca-team doctor
orca-team init --global --apply
```

### 2. 支持的目标 CLI 与路径

每次安装会同时并排安装 `orca-team` 与 `orca-team-setup`（保持技能间相对脚本路径可用），共用同一目录的目标会自动去重只装一次：

| 目标名 (`--agent`) | 全局路径 (`--global`) | 项目路径 (`--project`) |
| --- | --- | --- |
| `codex` / `pi` / `agents` | `~/.agents/skills/` | `.agents/skills/` |
| `claude` | `$CLAUDE_CONFIG_DIR/skills/` 或 `~/.claude/skills/` | `.claude/skills/` |
| `antigravity` / `gemini` | `~/.gemini/skills/` | `.gemini/skills/` |
| `cursor` | `~/.cursor/skills/` | `.cursor/skills/` |
| `opencode` | `~/.config/opencode/skills/` | `.opencode/skills/` |

### 3. 升级、备份与卸载

- **升级**：重新运行 `npx github:wuxinkami/orca-team install ...` 即升级。安装器通过 `.orca-team-install.json` 校验文件 SHA-256，若本地改过技能文件，升级前自动备份为 `*.local-<时间>`。
- **已有目录保护**：若目标路径存在非本安装器管理的目录或软链，默认拒绝覆盖；传 `--force` 时旧目录会完整移入 `.orca-team-backups/`，软链仅解除链接而不改动原目录。
- **状态与卸载**：

```bash
npx github:wuxinkami/orca-team status --global
npx github:wuxinkami/orca-team uninstall --global
# 若有本地修改且确认删除，追加 --force
```

### 4. 其他安装方式

- **通过 `skills.sh`**：`npx skills@latest add wuxinkami/orca-team`
- **本地源码开发软链**：

```bash
git clone https://github.com/wuxinkami/orca-team.git
cd orca-team
node skills/orca-team/scripts/orca-team.mjs setup doctor --json
node skills/orca-team/scripts/orca-team.mjs setup link --target codex --apply --json
node skills/orca-team/scripts/orca-team.mjs setup init --scope global --apply --json
```

## 初始化与使用

安装技能后，先初始化全局路由（只补缺失文件，不覆盖已有配置）：

```bash
npx github:wuxinkami/orca-team doctor
npx github:wuxinkami/orca-team init --global --apply
```

### 给一轮工作选择模式

[编排包目录](skills/orca-team/orchestrations/)中的每个包自带一份 `manifest.json`、流程说明和岗位文档。新增完整的合法包目录后，CLI 会自动发现，不用修改包名列表。用 `setup pack list` 查看本机有哪些模式及其入口岗位。

以下示例把 `workspace` 设为业务项目根目录，由用户指定的秘书启动一轮访谈，再把任务原话投给该包的入口成员（`team_cli` 指向已安装技能中的 `orca-team/scripts/orca-team.mjs`）：

```bash
workspace=/absolute/path/to/project
team_cli="$HOME/.agents/skills/orca-team/scripts/orca-team.mjs"
node "$team_cli" setup pack list --workspace "$workspace" --json
node "$team_cli" secretary bind --workspace "$workspace" --json
node "$team_cli" round start --workspace "$workspace" --pack mattpocock --title "访谈轮" --json
node "$team_cli" secretary open --workspace "$workspace" --role grill --forward-text '请确认导出报表的范围。' --json
node "$team_cli" round list --workspace "$workspace" --json
```

一个工作区可先后或同时使用多个包。支持 `--pack` 的命令优先用此次指定的包，否则用当前轮次显式选择的包，再回退到项目和全局 `routing.json`。开始新轮次不改路由、不关已有成员；只有 `setup pack use <pack>` 会保存长期默认包。

### 载体与历史

候选在 `routing.json` 中设 `"surface": "chat"` 或 `"surface": "terminal"` 可固定开窗方式；`cli` 也表示终端。省略载体则继承上层设置；都未设置或选择 `auto` 时，Orca 按该 Agent 的聊天或终端偏好开窗。名册登记实际打开的载体。

每轮的成员、模型、思考等级、载体、会话 ID、地址和状态由命令自动记录到 `~/.agents/orca-team/session/*.md`，无需秘书抄写。机器读取的工作区状态在 `~/.agents/orca-team/runtime/<workspace-key>/`。

| 操作 | 说明 |
| --- | --- |
| 选型、岗位表和默认技能 | [配置指南](skills/orca-team-setup/SKILL.md) |
| 开窗、查名册、切换轮次 | [团队命令](skills/orca-team/SKILL.md) |
| 派工、回执和释放路径 | [派工与技能](skills/orca-team/references/dispatch-and-skills.md)、[写权与 Git](skills/orca-team/references/write-claims-and-git.md) |
| 成员换代、独立审查 | [换代协议](skills/orca-team/references/handoff-protocol.md)、[审查与翻译](skills/orca-team/references/dual-review-and-translator.md) |

## 开发与测试

```bash
npm install
npm run check       # 校验所有 .mjs 语法、SKILL.md frontmatter 与编排包清单
npm test            # 运行全部单元测试、安装器测试与模拟 Orca 端到端测试
npm run pack:check  # 校验打包白名单，确保不混入测试或临时文件
```

开源协议见 [LICENSE](LICENSE)。
