# Team Chat：Orca 1.4.290 运行时与聚焦、消息边界

调研日期：2026-12-12（Asia/Singapore）。派工：`pkt_research_team_chat_01`；对应决策票：`.scratch/team-chat/issues/01-orca-runtime-and-focus-boundaries.md`。范围仅为本机 Orca **1.4.290 / Host API 1.10**，不外推到其他版本、远端或其他操作系统。

文中的本机目录、终端、工作区和消息标识已替换为示例值，保留字段格式与对应关系。

## 结论速览

| 问题 | 已核实的边界 | 对规格的影响 |
| --- | --- | --- |
| 1. 头像聚焦 | 公开 API 支持工作区切换和 CLI pane 聚焦；本人终端切焦返回 `navigated:true`。没有公开的原生 Chat 标签页聚焦方法，也没有指定左侧 Agent 行高亮的方法 | CLI 可自动聚焦；Chat 降级为打开所属工作区并提示手动选标签。跨工作区视觉联动仍需验收 |
| 2. 主控与子工作树 | Host `workspace.id` 可为 `identity:<key>`；Host `projectId` 对应 CLI **`repoId`**，不对应 CLI durable `projectId`。父子关系需团队托管记录或 Orca lineage | 同仓、同主分支或路径前缀不能证明父子关系；无依据时展示同仓工作区 |
| 3. Worker 与 CLI | 文档与安装源码确认 Worker 是 Node 子进程，可使用 Node 文件和进程接口。宿主过滤环境，未保留终端身份及 `ORCA_CLI_COMMAND`。本机普通 Node 调 CLI 约 2.6–5.3 秒 | 显式定位并核验 CLI；单飞、去抖、限并发。尚未做真实插件 Worker 集成测试 |
| 4. 无 roster 消息归属 | 结合 CLI `agent list`、`terminal list`、worktree identity 可建立端点索引；`orca_session_id:` 既可能指 Chat，也可能指 terminal session | 映射以稳定 ID 为准；未知、关闭、换代及远端端点保留为未能归属。`run_unbound` 不是房间 ID |
| 5. 刷新 | 事件适合工作区和 Agent 状态；文件监听适合团队元数据；公开事件不含 mailbox 更新。Hook 不触发人手输入，且在 prompt 提交路径增加每插件 2 秒的等待 | 推荐事件 + 文件失效通知 + 有背压轮询，不注册 `agent.prompt.before` |
| 6. 用户直发与暂缓 | 省略 `--from` 会尝试解析调用者 Agent/终端，不会自动成为用户。没有核实受支持的原生用户发件人。`pointer_enter_pending` 是 0–3 的唤醒阶段，不能单独识别半截输入 | **本人直发仍有阻塞项；精确显示“等待半截输入结束”也尚未成立**。不得借用焦点 Agent 身份或把非零 pointer 值当成草稿标志 |

## 证据口径与一手来源

- **[D] 文档承诺**：本机选定 CLI 返回的版本匹配官方指南及帮助。
- **[S] 源码核实**：本机已安装 Orca 的发行包实现，或当前安装的 orca-team 技能实现。实现细节不等于稳定的公共接口。
- **[T] 现场实测**：本次实际执行的只读命令、本人终端聚焦及返回记录。
- **[I] 建议/推断**：依据以上事实提出的插件设计，不代表宿主已有此保证。
- **[U] 尚未验证**：需集成验证、受控投递实验或宿主新增接口才能确认。

本次没有加载插件、没有新增 Agent、没有向其他工作区发信、没有制造半截输入，也没有以伪造用户来源发送。现有邮箱记录只取本人终端；报告不收录其他工作区的消息正文或成员信息。

全程固定 CLI 为 `/home/example/.config/orca/linux-orca-cli-shim/orca`，其内容为调用 `/opt/stably-orca/resources/bin/orca-ide` 的 shim。`--version` 返回 `1.4.290`；`status --json` 的 runtime 版本一致，桌面窗口可用。[T]

| 引用 | 原始出处与定位 |
| --- | --- |
| D1 | `skills get orca-plugin-authoring` 的 Host API reference；本次保存为 `/tmp/team-chat-research-runtime/plugin-host-api.md`，第 5–20 行为版本/调用面，第 105–151 行含 agents、workspace、project、terminal 方法，第 159 行起为 Hook |
| D2 | 同指南 Events reference，保存为 `plugin-events.md`：workspace/agent 事件及 payload |
| D3 | 同指南 Manifest reference，保存为 `plugin-manifest.md`：`execution`、`main`、`capabilities`、events、hooks、statusBarItems |
| D4 | 同指南 Recipes reference，保存为 `plugin-recipes.md` 第 5–27 行：Worker bridge、启动与空闲停止 |
| D5 | `skills get orchestration` 及 `orchestration inbox/send/reply --help`，保存在同一临时证据目录 |
| S1 | `/opt/stably-orca/resources/app.asar` 内 `out/main/chunks/main-lazy-plugins-CufCQ96_.js`：`bf`/`xf` 构造 Host workspace/project 列表，字符位置约 203057/204101；`terminal.focus` handler 约 208540 |
| S2 | `app.asar.unpacked/out/main/chunks/node-cli-startup-Dwtuy4mv.js`：`ffe`（约 779946），导出 `Pa`，构造 `identity:` workspace ID |
| S3 | archive 内 `out/main/chunks/main-startup-Cwh-GDRu.js`：`mRs`/`hRs`/`gRs`/`TRs`，约 7469578–7472300，为 Worker 环境和 fork；`out/main/plugin-host-entry.js` 为加载入口 |
| S4 | 同 startup 文件的 `cas/las/uas/das/fas`，约 6872400–6876700，为 pointer 持久化；archive 内 `out/main/main-runtime.js` 的 `TQ/DQ/EQ`、`isAgentSettledForDelivery`，约 1432000–1441000，为通知文字与回车的分阶段投递 |
| S5 | `app.asar.unpacked/out/cli/orchestration/identity/terminal-identity.js`；`messages/message-send-handler.js`；`messages/message-inbox-handlers.js`：发件人解析、send/reply 参数、只读 inbox |
| S6 | 当前安装技能 `/home/example/.agents/skills/orca-team/lib/domain/worktrees.mjs`，第 15–80、112–145、154–189、364–410 行：home links、托管工作树、任务映射。该安装路径指向当前仓库技能副本；只核对上述元数据定义 |
| S7 | archive 内 `out/main/chunks/main-lazy-misc-BwMIO32E.js`，约 1557900 为 `recipient_delivery_held` warning，约 1624470 的 `Pbe` 为 reply 的路由和读取标记 |
| T1 | 版本/状态：`version.txt`、`status.json`；工作区/Agent/终端快照：`worktrees.json`、`agents.json`、`terminals.json`，均在上述临时证据目录 |
| T2 | 当前团队 `~/.agents/orca-team/runtime/ws_000000000000000000000001/roster.json` 以及本单 `claim check` |
| T3 | `focus-self.json`：仅聚焦本人终端的返回 |
| T4 | `own-inbox.json`：本人邮箱的历史记录；`timings.json`：串行子进程计时 |

源码字符位置为 Python 字符索引，供定位使用；更新版本后必须重核。临时快照只作本次取证缓存，报告下文保留了复核关键结论所需的脱敏字段。

## 1. 点击头像：CLI、原生 Chat、左侧列表

### 1.1 CLI 终端

`terminal.focus({terminalId})` 是 Worker-only 方法，需要 `workspace:write`；官方明确承诺打开终端所属工作区并聚焦 pane。返回 `{focused:false}` 可能表示较新的切焦请求胜出，或窗口没有移动到目标；不能把方法调用成功直接当成最终聚焦成功。`workspace.open({workspaceId})` 也是 Worker-only，语义与点击左侧工作区相同。[D1]

HTML/components 面板通过自己的 `plugin.request` 交给 Worker 执行；面板本身没有这两个 Host 方法。多个头像点击应取消或淘汰旧请求，按最新目标更新结果。CLI 的 `terminal switch` 走同类 runtime `terminal.focus` 路径，Host handler 将 `focus.navigated !== false` 映射为 `focused`。[D1、D4、S1]

本次实际执行：

```text
<固定 CLI> terminal switch --terminal term_00000000-0000-4000-8000-000000000001 --json
```

返回关键字段：[T3]

```json
{
  "focus": {
    "handle": "term_00000000-0000-4000-8000-000000000001",
    "tabId": "00000000-0000-4000-8000-000000000002",
    "worktreeId": "00000000-0000-4000-8000-000000000003::/home/example/Work/github/orca-team",
    "navigated": true
  }
}
```

这是本人当前工作区的终端调用证据；没有执行跨工作区切焦、通过真实插件调用 Host 方法或用截图确认左侧列表高亮。[U]

### 1.2 原生 Chat 与左侧 Agent 行

`agent list` 现场存在 `kind:"chat"` 与 `kind:"terminal"`。Host API 1.10 方法清单中没有 `chat.focus`、`sessionTab.focus` 或按 Agent session 聚焦原生 Chat 的公开方法；本机 `chat --help` 仅列 rename，`agent --help` 也没有 focus/switch。结论是**当前公开插件/CLI 接口未提供这项能力**，不等于断言 Orca 内部无法切 Chat。[D1、T1、CLI 帮助]

建议 Chat 头像先 `workspace.open`，展示已解析的标签标题/会话信息，再提示用户手动选择对应 Chat 标签；不要调用 `agent.resume` 代替，它可能在新终端启动历史会话，需要额外 `agent:launch` 且有运行副作用。[D1、I]

左侧工作区导航有 `workspace.open` 的文档保证；指定左侧 Agent 列表某行的选中/滚动/高亮没有公开方法。终端切焦可能带来宿主自身的列表联动，但本次没有视觉实测，规格不能承诺每个列表项都自动高亮。预览模式只更新聊天室选择；用户主动点头像时是否离开预览，需在产品交互中另行明确。[D1、U、I]

## 2. 工作区、团队名册与子工作树

### 2.1 必须分开的三种 ID

| 位置 | 示例值与对应转换 | 含义 |
| --- | --- | --- |
| CLI worktree `id` | `00000000-0000-4000-8000-000000000003::/home/example/Work/github/orca-team` | legacy worktree ID |
| CLI worktree `identity.key` | `wt2:local:00000000-0000-4000-8000-000000000004` | 工作区 identity |
| Host workspace `id` | `identity:wt2:local:00000000-0000-4000-8000-000000000004` | 依 S1/S2 从上述现场记录转换；未实际加载插件读取 Host 列表 |
| CLI worktree `repoId` / Host workspace `projectId` / Host project `id` | `00000000-0000-4000-8000-000000000003` | Host project 的连接键 |
| CLI worktree `projectId` | `github:wuxinkami/orca-team` | CLI durable project identity；不能直接 join Host projectId |

S1 的 `bf` 将 `e.repoId` 写入 Host `workspace.projectId`；`xf` 从 `repo.list` 构造 Host `project.list`。S2 的转换为：Git worktree 有 `identityKey` 时返回 `identity:${identityKey}`，否则保留原 id；folder 不套此转换。[S1、S2、T1]

Host `workspace.list({includeStatus:true})` 提供 `id/kind/name/project/projectId/path/branch/hostId/status`，没有 parent/children 字段。它最多取 500 个工作区，需处理 `truncated`、`statusTruncated`；`project.list` 也有 `truncated`。Host `terminal.list` 每工作区最多 50 个终端。截断应呈现“数据不完整”，不能当成成员已经退出。[D1、S1]

### 2.2 roster 精确对齐

现场 roster 的 `schema_version=1`，`members` 是 **object map**。本轮没有 `managed_worktrees` 和 `tasks` 字段，读取必须兼容缺失。本人记录包含 `worktree_id`、`worktree_address`、`worktree_path`、`worktree_branch`、`host_id`、`terminal_handle`、`orca_session_id`、`pane_key`、`pty_id`、`incarnation_id`、`gen` 等。其 `worktree_address` 已等于上表 Host identity 地址，但 `worktree_branch=null`，CLI 同时显示 `refs/heads/main`；缺 branch 不是归属失败。[T1、T2]

推荐索引/匹配顺序：[I，依据 D1、S1、S2、S6、T1、T2]

1. 从 CLI worktree 记录建立 `{Host id, identity.key, legacy id, id:<legacy id>}` 别名索引，使用 `hostId` 或有来源保证的 execution host 隔离空间。
2. 用 roster 的 `worktree_address` 精确匹配 identity/显式地址，或用 `worktree_id` 走上述别名表。不能假定 Host id 总是 legacy id，也不能无条件给所有值加 `id:`。
3. 仅在 host 已核实且唯一时，用规范化的完整 `workspace_root/worktree_path` 匹配 Host `path`；本地路径可 realpath，远端路径不能拿桌面机的 fs.realpath 处理。`null host` 不能无依据视为所有 host。branch 去掉 `refs/heads/` 后只作辅助核对。
4. 工作区范围确定后，用 `terminal_handle` 对 CLI terminal handle、`orca_session_id` 对 Agent session 建立成员关系，再用 pane/PTY/incarnation 辅助核对代次。不能按昵称合并成员，更不能把旧代次消息自动归为新代次执行记录。
5. roster 目录按其内部 `workspace_key/workspace_root/worktree_id` 核对；`ws_*` 是 runtime key，不能靠目录名或项目 basename 反推工作区。解析失败、缺失和版本不识别都需保留降级状态。

托管子工作树的实际 schema 来自 S6：

```text
roster.managed_worktrees[worktreeId] = {
  worktree_id, worktree_key, address_worktree, environment,
  name, path, branch, base_branch, repo_id, host_id,
  task_id, pm_seat_id, status, created_at, closed_at
}
roster.tasks[taskId] = {
  task_id, worktree_mode, base_branch, managed_worktree_id,
  worktree_ids, pm_seat_id, ...
}
```

另有 `~/.agents/orca-team/runtime/worktree-links.json` 的 `links[worktreeId]`，记录 `home_workspace_key/home_worktree_id/home_worktree_address/home_workspace_root/task_id/worktree_path`。它把子工作树指回主控 runtime；不能假定每个子工作树各有一套独立 roster。当前本轮没有托管子树实例，以上为源码核实，不是现场创建验证。[S6、T2]

组织架构中的岗位/任务/席位属于团队元数据，Git branch 和 worktree 路径只提供工作区分组，不能推导谁管理谁。[I]

### 2.3 普通非 orca-team Git 工作区

CLI `worktree list --json` 现场返回 `parentWorktreeId/childWorktreeIds/lineage/identity`，可作为 Host API 的补充。当前项目值为 `parentWorktreeId:null`、`childWorktreeIds:[]`、`lineage:null`。[T1]

存在 Orca 明确 parent/child 元数据时，按其 ID 建图、校验 host、处理缺失父节点，再取所选工作区的后代。仅有 Host `projectId + hostId` 时可判同一个已登记仓库实例，**不能判父子**。普通 `git worktree add` 不天然记录业务父子关系；主分支、磁盘目录嵌套和分支名不是替代证据。无 lineage 的同仓 worktree 应显示为同仓工作区，或由用户明确配置聚合范围。[D1、T1、I]

## 3. trusted-worker：文件读取、可执行定位与性能

### 3.1 可行性与信任边界

`execution:"trusted-worker"` + `main` 运行独立 Node 入口；安装源码使用 `child_process.fork`，Worker 入口按 Node 模块机制加载插件。因此机制上可读同一 OS 用户可访问的 `roster.json/write-claims.json/packets/*.json`，也可用 `node:child_process` 启动 CLI；HTML 面板通过自己的 Worker bridge 请求这些操作。[D3、D4、S3]

这部分是文档/源码核实及普通 Node 子进程实测，**未在 Orca 管理的真实插件 Worker 中执行 fs/exec 测试**。OS 权限、目录实际存在、远端文件可达性、Worker 停止/重启均会影响最终结果。Worker 在桌面宿主进程所在机器运行；SSH/WSL 的 `~/.agents` 不等于桌面机的 HOME，不可把远端 roster 当作已可读。[S3、U]

Host capabilities 是 Host RPC 的审批边界，不是 Node 的文件/进程沙箱。只声明 `workspace:read/agent:read` 不会自动把 trusted-worker 的任意 Node fs/exec 限制为只读；本方案的只读范围和发送约束需由插件自己的 Worker bridge 校验维护。[D1、D3、S3、I]

### 3.2 环境变量与 CLI 定位

S3 的 `hRs` 只复制白名单环境变量，主要包括 `PATH/HOME/USERPROFILE`、平台和临时目录、locale、SSH/DBus、证书变量及 `ORCA_USER_DATA_PATH`，并设 `GIT_TERMINAL_PROMPT=0`、`ELECTRON_RUN_AS_NODE=1`。**不复制 `ORCA_CLI_COMMAND`、`ORCA_TERMINAL_HANDLE`、`ORCA_AGENT_SESSION_ID`、`ORCA_PANE_KEY` 或 `ORCA_DEV_REPO_ROOT`**。`TRs` 的初始 cwd 为 `dirname(process.execPath)`，不是所选工作区。其白名单后处理仅清理无效 DBus 地址，没有补入这些终端身份变量。[S3；`node-daemon-startup-BgcqXEQy.js` 的 `g0`]

因此终端里的 `which orca` 和当前 `ORCA_CLI_COMMAND` 不能视为 Worker 的启动环境。建议由受控配置提供绝对 CLI 路径，启动时核对 `--version/status` 及目标 profile/runtime；失败时展示实际错误，不能静默切到另一套 Orca。保留正确的 `ORCA_USER_DATA_PATH` 等 profile 环境。[I]

本机已验证的 shim 见来源节；其目标 `resources/bin/orca-ide` 是 Bash launcher，定位自身安装包中的 Electron 与 unpacked CLI，并显式以 Node mode 运行。Linux 不能盲用裸 `orca`：非 Orca 终端环境可能解析到 GNOME 屏幕阅读器。macOS/Windows、开发版、多 profile 的自动定位未实测；Windows 的脚本/可执行启动也需平台适配，不能将本机 shim 路径硬编码进产品。[本机 launcher 源码、D5/CLI 指南、T1、U]

使用受信可执行文件和参数数组、显式 cwd、超时/输出上限，并把正文作为 body-file 或独立参数传递；不要把消息、昵称或路径拼接成 shell。CLI 命令的目标环境与文件读取的 host 应分别记录，不能因为桌面机可列远端 Agent 就声称可读远端 runtime 文件。[I]

### 3.3 调用延迟与调度

使用普通 Node v24.14.0 启动同一 CLI，串行执行，每项 n=3：[T4]

| 命令 | 三次耗时（ms） | 结果 |
| --- | --- | --- |
| `agent list --json` | 3676、2591、4558 | 全部 exit 0 |
| `orchestration inbox --terminal <本人> --limit 20 --full --json` | 3599、5297、3065 | 全部 exit 0 |

这是当前负载下包含 CLI 启动/RPC/序列化的墙钟时间，不是 Worker Host RPC benchmark，更不是 P95 或吞吐 SLA；没有做并发压力测试。[T4、U]

建议每类刷新 single-flight，同一时刻合并失效请求；CLI 总并发先限制为 1，再按真实负载评估。可见面板以完成后再排下一次的 5–10 秒间隔起步，隐藏后退避，事件负责快速状态更新。避免一秒 `setInterval` 叠加耗时五秒的子进程；发送结果不明时按宿主提供的 request/retry 指引处理，不能新建 ID 自动重复投递。[I、D5]

## 4. 没有 roster 时的消息归属

`inbox` 是历史读取；不带 `--terminal/--run` 会列**该 Orca 的所有邮箱**，与 cwd 不等价。本次没有运行无筛选 inbox。插件实现若要跨工作区汇聚需明确范围并尽早过滤；不能把“当前 cwd 的聊天室”当作全局 inbox 的隐含过滤条件。`check` 会消费邮箱，不可用作聊天室刷新。[D5、S5]

### 4.1 端点索引算法

Host `agents.list` 返回当前或指定工作区的 `terminalId/title/agent/state/sessionId/task`，并不提供 CLI Agent 的所有字段。CLI `agent list` 现场返回 `orcaSessionId/kind/worktreeId/hostId/paneKey/title/state`；CLI terminal 记录包含 `handle/worktreeId/worktreePath/tabId/leafId/ptyId/incarnationId/executionHostId`，补充完整关系。[D1、T1]

| 原始端点/字段 | 连接方式 | 保留的边界 |
| --- | --- | --- |
| `term_*` | 精确匹配 `terminal.handle` → worktree 别名索引 → Host workspace；再将 `${tabId}:${leafId}` 与 `agent.paneKey` 连接 | remint、关闭或旧 incarnation 可失配；不凭相同标题继承身份 |
| `orca_session_id:<id>` | 精确匹配 `agent.orcaSessionId`，再查其 workspace/host/kind | **前缀不代表 Chat**；terminal session 也有该形式 |
| `sender_pane_key` | 与 Agent paneKey 或 terminal tab/leaf 联接，只作辅助证据 | 可为 null；旧 pane、布局或换代也可能失效，不是永久成员 ID |
| `run:<id>` | 通过明确的 Run/coordinator 上下文解析 | Run 可跨工作区，不把整个 Run 当一间房；无可核对上下文时保持未知 |
| `dispatch:<id>` | 查 Dispatch/worker 上下文，解析其当时 assignee/session/worktree | 生命周期结束/转接/换代不能用当前昵称覆盖历史归属 |
| `run_id` | 补充任务分组和上下文 | `run_unbound` 只是无绑定 Run，不是当前工作区或全局聊天室 |

以上是基于真实字段的建议算法；没有穷举所有 remote/run/dispatch 生命周期进行实测。[T1、T4、I、U]

消息先按 `from_handle`、`to_handle` 各自解析端点，再确定与当前工作区及已核实子树的关联；跨房间的信保留两端信息，在单房间/聚合视图内按 `message.id` 去重。`工作区-昵称` 是显示标识，发送目标和数据关联必须持有隐藏的稳定端点 ID。[I]

孤儿边界包括：终端或 Chat 已关、终端 handle 重铸、Agent 清会话/换代、旧 pane、未绑定/系统来源、缺 Run/Dispatch 上下文、远端不可达、睡眠工作区、工作区/终端列表截断，以及不同 host 的同路径。保留原始端点和“未能归属”标记，不因无法定位就删信或猜同名成员。折叠信封时原样保留全文，信封中的自报身份不能覆盖宿主字段。[I]

### 4.2 不能承诺无损增量

本机 inbox 帮助仅公开 `limit/terminal/run/full`，没有 cursor/since；默认窗口为 20 行。可以缓存 `message.id/sequence` 去重，但这不是服务端增量协议：高峰超过窗口、历史消息后续变成 read/delivered，都需重读已有行。仅保存最大 sequence 后只处理新消息会漏状态变化；单纯增大 limit 也不能证明无损历史补齐。[D5、S5、I]

推荐有限历史窗口 + 状态重对账，并明确标示缺口/截断；若必须满足完整通讯审计，应先补足宿主分页/增量读取能力。当前命令未给出可保证无损的分页方案。[I、U]

## 5. 刷新架构与最小权限

| 机制 | 能提供什么 | 缺口/代价 |
| --- | --- | --- |
| `workspace.changed/created/removed` | 工作区和终端开关/改名失效；changed 新订阅会先给当前 context | 不是 mailbox 更新流；created/removed 的 `workspaceListId` 优先用于 Host 列表匹配 |
| `agent.status.changed` | 终端 Agent 的 working/blocked/waiting/done；含 pane、可选 terminal/session/workspaceListId | 文档聚焦 terminal pane，不能假定覆盖原生 Chat 全生命周期或消息 read/delivered |
| `fs.watch` runtime 目录 | roster、claims、packet 写入后提示重读 | OS 可能合并/遗漏事件；原子 rename、目录重建/删除和启动时不存在均要处理；它不是 mailbox 事件流 |
| 有背压 inbox 轮询 | 获取历史记录与后续 read/delivered/pointer 状态 | 秒级调用成本、无公开 cursor、窗口可能溢出；不能每次消费 check |
| `agent.prompt.before` | 观察/改写/拒绝 Orca 即将提交给终端 Agent 的 launch/dispatch/issue/task/terminal-send prompt | 人手提交不触发；不补全全部 inbox/Chat/用户输入；每插件最多等待 2 秒，throw/timeout 默认 pass，可配置 onError deny |

事件/Hook 语义为文档承诺；文件监听容错及轮询调度为架构建议。[D1、D2、D3、D4、I]

**推荐 A：面板 + 自有 Worker，不注册 Hook。** 启动/恢复时获取工作区和成员快照，建立 endpoint 索引；workspace/agent 事件触发局部刷新；fs.watch 只作失效通知，watch 目录并去抖重读；低频全量对账修复遗漏，inbox 采用单飞轮询。文件解析失败保留上次有效快照并标记过期，不能把半写 JSON 视为成员全部离开。[I]

Worker 的公开生命周期允许空闲停止、下次命令/事件/面板请求重启；定时器和 fs watcher 本身不能假定保证常驻。面板可见时发起带背压的刷新请求；激活时重建 watcher/订阅，停用时清理定时器、子进程及监听。必要的水位可写插件自身 storage。`statusBarItems` 加 main 有文档定义的常驻语义，但不应仅为保活增加无产品用途的状态栏项。[D3、D4、I]

最小 Host 权限建议：[D1–D3、I]

```text
读取：workspace:read、agent:read
头像/房间联动切主窗：额外 workspace:write
持久化/配置需要时：storage:own、settings:own
Worker events：workspace.changed、workspace.created、workspace.removed、agent.status.changed
hooks：无
```

方案 A 不需要 `terminal:send/terminal:read/agent:launch/history:read`。读取 runtime 或通过 CLI 发信不是另一个 Host capability；trusted-worker 的进程权限仍存在，最小 Host 清单不能当成对 Node 能力的隔离证明。方案 B 即使保持同样 read capabilities，额外 Hook 声明和 prompt 改写/拒绝能力也扩大了审批和故障影响面，却不能解决用户来源或精确暂缓态。[D1、D3、S3、I]

## 6. 用户直发、reply 与输入保护

### 6.1 省略 --from 的确定行为

S5 的 `resolveOrchestrationTerminalHandle` 按以下顺序解析：

1. 有注入 `ORCA_AGENT_SESSION_ID` 时，交给 Host 按该 session 解析；显式来源也受 session fence 约束。
2. 无该 session 时，显式 `--from` 作为来源字符串传递。
3. 否则使用 `ORCA_TERMINAL_HANDLE`；部分入口另校验其存活/重铸。
4. 没身份的 structured session 拒绝猜测；普通无身份进程则按 **caller cwd** 请求 `terminal.resolveActive`，并要求 `requireUnambiguous:true`；可能报 `no_active_sender_terminal` 或歧义。

所以：在普通 Agent 终端里省略 `--from` 往往仍是该 Agent；在真实 Worker 的过滤环境里缺少上述身份，cwd 又默认是 Electron 安装目录，**既不能保证成功，也不会自然成为“用户本人”**。不得设置焦点 Agent 的 handle 来掩盖此问题。[S3、S5]

`--from user:team-chat` 之类字符串在 CLI 前端没有变为“认证用户”的特殊语义。已核实前端会传值；没有做 Host 接受/拒绝、身份展示、回信寻址的真实发送测试，也没有找到文档化的原生用户来源接口。不能将人工取名的字符串标成已支持本人直发，不能把 UI 上写“用户”当作底层身份成立。[S5、D1、U]

**阻塞 U1：** 宿主需要提供或确认受支持的用户/插件发送身份及其回信邮箱语义，或经上游明确安排受控实验。U1 关闭前，规格应将用户直发列为受阻能力；发送控件应有明确的不可用原因，不能静默冒充 Agent 或退回 terminal 注入。[I]

### 6.2 目标地址与 reply 方向

终端成员用 runtime-issued `term_*`；原生 Chat 可用其 `orca_session_id:*` 地址。不能不分 kind 就把 session 地址通用为所有成员的发送目标；对 terminal session 应优先使用明确的终端 handle。本次未做这两种目标地址的真实发送验证。kind/地址应在发送前重新核对，关闭或变代次应让用户重新选择，不能回退到同名成员。[D5、T1、I、U]

`orchestration reply --id <messageId>` 同样走发件人解析。源码中的普通 reply 按原信方向向**原发件人**路由，并可标记原信 read；它不等于任意消息下的纯 UI 跟帖。没有核实真实用户身份可以 reply 所有 Agent 间历史消息；Run/Dispatch/远端还有额外路由与权限规则。产品必须先显示实际回复对象，U1 同样覆盖 reply。[S5、S7、U、I]

发送必须保持 orchestration 通道；不调用 `terminal send --enter`、Host `terminal.sendText` 或模拟键盘来推进消息。发送 RPC 回执与通知/读取状态分开记录；回执出现 `recipient_delivery_held` 表示宿主收下但暂缓唤醒，不能按发送失败自动再发一份。[D5、S7、I]

### 6.3 pointer_enter_pending 不是半截输入布尔值

S4 的持久化状态机如下；这些是实现细节，未逐阶段现场复现：

| 值/字段 | 安装源码语义 | 不能据此得出的结论 |
| --- | --- | --- |
| `pointer_enter_pending=0` | 没有当前 pointer claim，或通知流程已经结清/读取/释放 | 不能证明输入框为空，也不能证明消息已送达 |
| `=1` | `stageMailboxPointerEnter` 已登记唤醒目标 PTY 和 process incarnation | 不能证明已有文字写进终端 |
| `=2` | `markMailboxPointerWriteAttempted` 已标记通知文字写入尝试，后续等待 Enter 阶段 | 不能单凭它断言有用户半截输入 |
| `=3` | `markMailboxPointerEnterAttempted` 已标记 Enter 尝试 | 不代表 Agent 已处理正文 |
| `delivered_at` 非空 | 宿主持久化的投递标记；结清和部分读取路径会补值 | 不等于 Agent 完成任务，也不能推出具体暂缓原因 |
| `read=1` | 邮箱记录已被消费/确认；check 或 reply 等路径可更新 | 不等于人已目视阅读或工作已完成 |

`settleMailboxPointerEnter` 通常归零并清 pointer 元数据、补 `delivered_at`；读取也可能清阶段。runtime 在进入 pointer 流程前会先检查 `isAgentSettledForDelivery`，因此被挡住的消息也可能一直是 `read=0/delivered_at=null/pointer_enter_pending=0`。PTY 释放与重启等路径还会清理阶段，不能把字段变化视为只有一条单向状态链。[S4]

本人邮箱现场只见到稳定态：[T4]

```text
msg_000000000001：read=1；delivered_at=2026-12-11T20:18:21Z；
  pointer_enter_pending=0；pointer_pty_id=null；pointer_process_incarnation=null；
  sender_pane_key 有值；run_id=run_unbound。
msg_000000000002：read=1；delivered_at 非空；pointer_enter_pending=0；
  sender_pane_key=null。
```

第二条也说明 sender pane 并非必填。没有制造草稿、没有对照输入清空前后做真实投递；没有直接观察 1→2→3 的转换。**仅上述 inbox 字段不足以准确渲染“因为半截输入，等待终端空闲后自动投递”。**[T4、S4、U]

保守 UI 可显示“等待通知 / 通知投递中 / 已标记投递 / 已读取”；只有宿主回执给出明确 reason 时，才显示对应的暂缓原因。`recipient_delivery_held` 本身也需看具体说明，并非一律指用户输入。pointer 状态适用于 terminal 唤醒流程，不能套到所有 Chat、Run、只读历史或其他 delivery contract。[S4、S7、I]

**阻塞 U2：** 精确的 Deferred Delivery 文案需要可查询的宿主 hold reason 或受控实验加契约确认；否则正式规格应降为“宿主暂缓通知，原因未知”，并明确其不保证在特定时间自动恢复。[I、U]

## 后续验收与未决空白

| 编号 | 未决项 | 关闭条件 |
| --- | --- | --- |
| U1 | 用户本人 send/reply 的认证来源与回信地址 | 文档化接口或宿主确认；经上游安排后，以明确身份向受控 terminal/Chat 分别验证，确认 from/to、回信方向和换代行为 |
| U2 | 半截输入时的原因与恢复状态 | 受控终端输入实验，记录发送回执及 inbox 各阶段；确认不会强行提交草稿，并核实是否存在稳定的 hold reason 查询接口 |
| U3 | 真实插件 Worker fs/exec 与生命周期 | 在独立验证插件里读取允许路径、调用固定 CLI，验证 profile、cwd、环境、超时、空闲停止/恢复；本报告未加载此插件 |
| U4 | 跨工作区与左侧列表视觉聚焦 | 真实插件点击另一工作区 CLI 头像，检查主窗/pane；Chat 采用已声明降级，不能用私有 IPC 冒充公开支持 |
| U5 | 多平台/远端与历史完整性 | 各平台定位 CLI、远端 roster 可达性、超过窗口的消息对账，以及没有 lineage 的同仓聚合策略 |

U1、U2 直接影响决策地图中“本人直发”和“精确原生暂缓态”的承诺；不能在实施工单里把这两项记为已验证通过。其余读取、成员映射、CLI 聚焦和方案 A 可据现有证据设计，但仍需 U3/U4 的插件入口验收。[I]

## 复核方式与证据校验

先固定同一个 CLI；以下为已用过的查询入口，不包含发送实验。`<本人终端>` 必须是调用者自身邮箱；列表输出包含全局元数据时应只保留相关项目字段。

```text
<固定 CLI> --version
<固定 CLI> status --json
<固定 CLI> skills get orca-plugin-authoring
<固定 CLI> skills get orca-cli
<固定 CLI> skills get orchestration
<固定 CLI> worktree list --json
<固定 CLI> repo list --json
<固定 CLI> agent list --json
<固定 CLI> terminal list --json
<固定 CLI> orchestration inbox --help
<固定 CLI> orchestration inbox --terminal <本人终端> --limit 20 --full --json
<固定 CLI> orchestration send --help
<固定 CLI> orchestration reply --help
```

关键临时证据的 SHA-256（不把全局原始快照提交进仓库）：

| 文件 | SHA-256 |
| --- | --- |
| `plugin-host-api.md` | `9a517f79ea09ce1c9c26b7f56ce890f65f992aca6b9b3223247c560bc88d5e25` |
| `plugin-events.md` | `9071531e758d8c315e440ead32d6a84c4be0bc6770c20fac0a1326ce43346286` |
| `plugin-manifest.md` | `6d564cd5cb5528f1bd26724ff6a2c27a2457bf921c02bb423fdd01c1c9dbb2ef` |
| `plugin-recipes.md` | `01d249884a08cdaf4a9b31bdccedb50db5250c934bcd2225bd9aa68d37433717` |
| `source-main-lazy-plugins-CufCQ96_.js` | `46ea01d3b2b87cfc93e61d1caf7c41e207dd09d365528c51225810bcb34bdebf` |
| `source-node-cli-startup-Dwtuy4mv.js` | `8c510c9d2362f6d86f8ba2cc829fdd9075c6d328590f968c1951edb813e3a4fb` |
| `source-main-startup-Cwh-GDRu.js` | `2fb7a27e47b666674a6667e18db63c8c25447d5b909b88d3af881f285e3cbe5e` |
| `source-main-runtime.js` | `25985acddeb153ce1c3226eb994cf80733ad431329eae19472cd6abc857a1a65` |
| `focus-self.json` | `fbff2595b31dcf2e972adf5c4a62854c0b6c5c668e49b947d4836693adb82c6c` |
| `own-inbox.json` | `b031f6bf73a1ea694b50b4beb96b015a6decb8800c896a0786acbcd524f257ab` |
| `timings.json` | `01d8e9b8f27d6dd97d7a70030223079a4e57d876537e5abc10d5b4a8aae536a4` |
