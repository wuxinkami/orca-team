# orca-team

在 Orca 工作区里组织一个可见的多 Agent 团队。你只需像平常一样发任务，秘书会按配置帮各岗位开窗并转交原话，负责人在 Orca 原生邮件里派工，写者在改文件前先核对可改的路径。成员仅在被开窗时待命，不会擅自改代码。

本仓库提供两个配套技能：

- **`orca-team-setup`**：首次配置与日常调整用。在会话里调用它，即可完成环境检查、路由初始化、选择默认编排模式，以及为各岗位配置 Agent、模型、思考等级、载体（聊天或终端）和默认技能。
- **`orca-team`**：日常协作用。在会话里调用它，即可绑定秘书、按需开窗和推进多角色协作；每轮的成员和会话记录会自动保存到 `~/.agents/orca-team/session/`。

## 安装

需要 Node.js 20 或更新版本，且本机已安装 Orca 和你想使用的 Agent（如 Codex、Claude Code、Antigravity 等）。

### 交互式安装（推荐）

直接从 GitHub 运行安装器。用 `↑↓` 选择安装范围（全局 / 项目）回车确认，再用空格勾选目标 Agent / CLI，回车开始安装（按 `Esc` 或 `Ctrl+C` 取消）：

```bash
npx github:wuxinkami/orca-team install
```

### 非交互安装

也可以直接用参数指定目标和范围（`--agent` 与 `--target` 等价，可用 `-a` 简写）：

```bash
# 安装到全局（推荐，所有 Orca 工作区都可用）
npx github:wuxinkami/orca-team install --agent codex,claude,antigravity --global

# 只安装到指定项目
npx github:wuxinkami/orca-team install --agent codex,claude --project /path/to/project
```

如果经常需要升级或查看状态，也可以全局安装命令行工具：

```bash
npm install -g github:wuxinkami/orca-team
orca-team install
orca-team status --global
orca-team doctor
```

### 支持的 Agent / CLI 路径

安装器会同时安装 `orca-team` 和 `orca-team-setup` 两个技能。多个名称共用同一目录时会自动去重，只安装一次：

| 目标名 (`--agent`) | 全局路径 (`--global`) | 项目路径 (`--project`) |
| --- | --- | --- |
| `codex` / `pi` / `agents` | `~/.agents/skills/` | `.agents/skills/` |
| `claude` | `$CLAUDE_CONFIG_DIR/skills/` 或 `~/.claude/skills/` | `.claude/skills/` |
| `antigravity` / `gemini` | `~/.gemini/skills/` | `.gemini/skills/` |
| `cursor` | `~/.cursor/skills/` | `.cursor/skills/` |
| `opencode` | `~/.config/opencode/skills/` | `.opencode/skills/` |

也支持通过 `skills.sh` 安装：

```bash
npx skills@latest add wuxinkami/orca-team
```

## 首次配置与使用

1. **配置团队（使用 `orca-team-setup` 技能）**

   安装完成后，在 Orca 中打开你的 Agent 会话，直接调用 **`orca-team-setup`** 技能（不同 CLI 的调用方式略有差异，例如输入 `/orca-team-setup`、`$orca-team-setup`，或直接说“用 `orca-team-setup` 帮我初始化配置”）。它会引导你：
   - 检查本机 Orca 与已安装的 Agent 是否就绪；
   - 初始化全局路由（`~/.agents/orca-team/routing.json`）或当前项目的专属路由（`.agents/orca-team/routing.json`）；
   - 选择默认编排模式（内置 `default` 通用协作与 `mattpocock` 访谈驱动模式），并为各岗位配置 Agent、模型、思考等级、开窗方式和默认技能。

   > 如果想先在终端里快速做环境体检，也可以运行 `npx github:wuxinkami/orca-team doctor`。

2. **开始协作（使用 `orca-team` 技能）**

   配置好之后，在 Orca 工作区的会话里直接调用 **`orca-team`** 技能并说明你要做的事即可，后续的开窗、派工、审查与换代流程都由技能驱动，不需要手动敲底层命令。

## 升级、查看状态与卸载

- **升级**：重新运行 `npx github:wuxinkami/orca-team install ...` 即可升级。安装器通过 `.orca-team-install.json` 校验文件哈希，若你本地改过技能文件，升级前会自动备份为 `*.local-<时间>`。
- **已有目录保护**：若目标路径已有非本安装器管理的目录或软链，默认拒绝覆盖；加上 `--force` 时，旧目录会完整移入 `.orca-team-backups/`，软链只会解除链接而不会改动源目录。
- **查看状态与卸载**：

```bash
npx github:wuxinkami/orca-team status --global
npx github:wuxinkami/orca-team uninstall --global
# 若本地改过技能文件且确认删除，追加 --force
```

## 本地开发与测试

如果你要修改源码或调试技能：

```bash
git clone https://github.com/wuxinkami/orca-team.git
cd orca-team
npm install
node skills/orca-team/scripts/orca-team.mjs setup link --target codex --apply --json
npm run check
npm test
npm run pack:check
```

开源协议见 [LICENSE](LICENSE)。
