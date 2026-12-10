# 需求访谈与分阶段实施

全员有头规则优先于上游 `mattpocock-skills` 的匿名 subagent 指引与单 Agent 实施假设。包括一手调研（`research`）、原型验证（`prototype`）、前后端开发（`frontend` / `backend`）与双轴审查（`reviewer`）在内，所有协作者都使用可见的 Orca 会话。

## 角色入场与开窗协作

- 出厂模板默认不激活任何岗位（`default_active_roles: []`），也不预绑业务技能；各角色技能由用户配置或派单时指定，并由 `orca-team.mjs` 自动注入邮件头。
- 本策略支持**可选秘书、无秘书冷启动与手开面板加入角色**：暂不绑定秘书（`secretary_status: "unbound"`）时，可直接开启主/副 `grill` 等所需席位；用户已手动打开的面板也可经 `member join --role <岗位>`（如 `grill`、`pm`、`backend` 等）直接加入团队并获得完整写单核权（无需放弃已有上下文重开窗口，退出时用 `member leave` 保留原窗口）；后续随时可补绑秘书（自动保留已有席位与本轮会话分工表）。
- 一旦工作区存在在岗秘书（`secretary_status: "active"`），所有开窗、关窗与换代默认转交秘书按本轮会话分工表办理并原样转发任务。秘书只读 `orca-team` 与 `orca-team-setup`，不读任何业务源码或业务技能。
- 岗位别名兼容：`research` 兼容旧别名 `searcher`；`merger` 兼容别名 `merge`。

## 阶段一：需求访谈与设计（`grill` 主导）

需要澄清需求、探索决策空间或产出规格与工单时开启 `grill`（已有可直接实施的规格与工单时，也可跳过本阶段直接开启 `pm`）。

- **需求澄清与成文（`grill`）**：使用 `grilling`、`grill-with-docs`（联动 `domain-modeling` 沉淀 `GLOSSARY.md` 与 `docs/adr/`）、`grill-me`（轻量无文档快问）与 `wayfinder`（拆解共享决策地图与依赖票）梳理取舍；在**同一连续上下文**内用 `to-spec` 生成已确认规格、用 `to-tickets` 拆出带阻塞依赖的纵向切片（tracer-bullet）工单。
- **一手资料调研（`research`）**：当 `wayfinder` 产出 `wayfinder:research` 调研票，或 `grill-with-docs` / `grilling` 需要深度核查官方文档、第三方 API、外部规范与一手资料时，开启可见的 `research` 成员运行 `research` 技能，并将带引用出处的结论沉淀为 Markdown 笔记（如 `research/`）。
  - **严格区分于日常搜代码**：阅读本仓库源码、`GLOSSARY.md`、ADR 与已有文档属于每个角色（`grill`、`pm`、`frontend`、`backend`、`reviewer`）自身的常规工作；**不要为了搜索本地代码库去调用 `research` 技能或委托 `research` 成员**。
- **原型验证（`prototype`）**：当 `wayfinder` 产出 `wayfinder:prototype` 票或某项交互/状态/UI 取舍需要实跑验证时，开启可见的 `prototype` 成员用 `prototype` 技能制作可丢弃原型（逻辑单页或 UI 多方案切换），回传入口、验证步骤与结论。
- **多人访谈与设计写单**：多名 `grill` 同场时，从第一问起先通过原生邮件内部讨论，只由主 `grill` 汇总提问并如实列出缺席者。`grill` 数量不限且**不受在岗 PM 封锁**——即便实施阶段已有 PM 正在运行，发现需求偏差或新增关联需求时仍可随时开启新的 `grill`；各 `grill` 组的主 `grill`（单人访谈时为该成员）可在[清单](manifest.json)的 `design_artifact_allowlist` 内（含 `GLOSSARY.md`、`docs/`、`research/`、`specs/`、`tickets/`、`prototypes/`、`prototype/`、`.scratch/` 等）签发与释放 `design_artifacts` 设计写单，严禁用设计写单修改实施源码。

## 阶段二：实施、审查与交付（开发 `pm` 主导）

- **PM 主副组、多任务并行与阶段确认**：进入实施阶段须经用户确认（`requires_phase_confirmation: true`）。同一任务内的 `pm(主) + pm(副)` 属于 1 个 PM 组（主 PM 持写权，副 PM 默认只读协作）；出厂默认单任务 PM 组（`allow_multi_pm: false`），如需在 1 位秘书下并行开启多个不同任务的独立 PM（如批量修多模块问题），可在项目级策略开启 `allow_multi_pm: true`。PM 对职责线负责而非绑死单份 spec/ticket，可持续承接与派发多个规格与工单。
- **动态临时 Orca Worktree（默认 `ask` 必问）**：开工确认表默认带出 Worktree 选择（`local` 当前工作区 / `new` 从指定基线分支懒创建临时 Orca Worktree / `per_task` 逐任务询问）。选 `new` 时，秘书、PM 与设计席位留在主控工作区，PM 首次为任务开启代码实施/测试/审查成员时由底座自动懒创建该任务专属临时 Orca Worktree 并按工作树隔离写单；任务代码由 Git 直接合入目标基线分支后，经三重门禁调用 `worktree close` 关闭临时工作区并清理 Git wt。
- **由 PM 按 `implement` / `implement-spec` 驱动工单并拆派前后端**：
  - 覆盖上游 `mattpocock-skills` 中“单 Agent 自写或匿名 subagent 实现”的做法：`pm` 承接 `grill` 移交的规格、工单、术语表、ADR、调研笔记、原型结论与未结设计写单，按 `implement-spec` / `implement` 推进工单依赖前沿（frontier-first），**把具体开发任务拆派给可见的 `frontend` 与 `backend` 成员**。
  - 派工邮件以稀疏指针传递上下文（规格路径、工单号、`GLOSSARY.md`、ADR、调研笔记路径、相关提交），不粘贴冗长全文。
  - 实施写单由 `pm` 按无重叠路径签发和释放；移交来的设计写单，PM 可凭已核验的原生完工回执结清。秘书不签发业务写单；异常兜底释放须有停写证据。
  - 遇到顽固缺陷或性能回退时，由 `pm` 统筹并要求相关开发成员按 `diagnosing-bugs` 先定位根因再修复；确需重开设计取舍时交回主 `grill`。
- **前后端实施（`frontend` / `backend`）**：直接读仓库源码、术语表与 ADR，不用 `research` 技能代搜代码；先用 `claim check` 核权，再在授权路径内按 `tdd`（先对齐接口 seam，再纵向红→绿→重构）与 `codebase-design` 实现并做真实入口验证，不操作共享暂存区。
- **独立双轴审查（`reviewer`）**：验收与合入前由 `pm` 发起可见的 `reviewer` 按 `code-review` 双轴框架独立核查——**Standards（仓库编码规范）** 与 **Spec（规格/工单验收）**。不拉匿名后台审查 subagent；单审时本人并列覆盖双轴，主/副多审时各自独立提交发现再由主审统一汇总。
- **串行合入与 PR（`merger`）**：获用户明确 Git 写操作授权后，仅由指定 `merger` 核对暂存区、最终差异与测试证据后串行执行合并或提交，按需用 `pr` 技能撰写 PR 说明（可视化概览、前后证据、单向/双向门风险评估）。其他成员不动共享暂存区。
- **可选扩展席位（`designer` / `translator`）**：不属于 Matt 核心链路，仅按需开启。需要独立视觉/交互设计方案时开 `designer`；用户点名要求逐字转译指定席位沟通时开 `translator`。业务负责人默认在自己的面板直接与用户对话。

## 阶段与 Matt 技能对应参考

> 下表为各岗位在 Matt 工作流中的技能归属参考；出厂模板默认不预绑任何技能，用户可按本机已安装技能在配置台自选或派单时按需指定。

| 阶段 | 岗位 | 对应 Matt 技能 / 用法 | 边界说明 |
| --- | --- | --- | --- |
| 需求与设计 | `grill`（主/副） | `grilling`、`grill-with-docs`（含 `domain-modeling`）、`grill-me`、`wayfinder`、`to-spec`、`to-tickets` | 负责澄清、术语/ADR、决策地图、规格与工单；直读本仓代码，外部一手深度调研派给 `research`，验证派给 `prototype` |
| 需求与设计 | `research`（别名 `searcher`） | `research` | 专查官方文档、第三方 API 与外部一手资料并落盘带出处笔记；**不代其他角色搜本仓库代码** |
| 需求与设计 | `prototype` | `prototype` | 针对未决问题做可丢弃原型（逻辑单页或 UI 多变体）；非生产代码 |
| 实施与验收 | `pm`（主） | `implement-spec`、`implement`、`diagnosing-bugs`（疑难统筹）、`retro`（可选复盘） | 驱动工单依赖前沿并**拆派给 `frontend` / `backend`**；管实施写单、联调、审查与验收 |
| 实施与验收 | `frontend` / `backend` | `tdd`、`codebase-design`、`diagnosing-bugs`（疑难排障） | 承接 PM 派单与写单；直读代码/术语/ADR，不用 `research` 技能代搜代码 |
| 实施与验收 | `reviewer`（主/副） | `code-review`（Standards + Spec 双轴） | 独立核对规范与规格；全员有头，不启匿名 subagent |
| 合入交付 | `merger`（别名 `merge`） | `pr` | 仅在用户授权后串行合并/提交，按需用 `pr` 技能写 PR 说明 |
| 可选扩展 | `designer` / `translator` | 按需配合视觉设计或逐字转译 | 非 Matt 核心步骤，按需开启 |
