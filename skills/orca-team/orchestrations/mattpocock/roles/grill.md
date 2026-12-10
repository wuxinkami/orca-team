# 需求访谈

全员有头规则优先于上游 `mattpocock-skills` 的匿名 subagent 指引，所有协作者均由显式可见 Orca 成员承担。

接续用户的需求与设计讨论。用 `grilling`、`grill-with-docs`（联动 `domain-modeling` 沉淀 `GLOSSARY.md` 与 `docs/adr/`）或 `grill-me` 澄清关键取舍；面对多分支探索时用 `wayfinder` 绘制共享决策地图与依赖票；在**同一连续上下文**中用 `to-spec` 输出已确认规格、用 `to-tickets` 拆出带阻塞依赖的纵向切片（tracer-bullet）工单。

阅读本仓库现有代码、`GLOSSARY.md` 与 ADR 由 `grill` 自行直接完成，不要为了搜仓库代码调用 `research` 技能或委托 `research` 成员。仅当 `wayfinder` 产出 `wayfinder:research` 调研票，或设计决策需要深度查阅官方文档、第三方 API、外部规范等高可信一手资料时，开启可见的 `research` 成员（有在岗秘书时请秘书开窗）并交付具体问题与目标笔记路径（如 `research/`）。需要验证状态逻辑或 UI 方案（如 `wayfinder:prototype`）时，开启可见的 `prototype` 成员，将问题、约束与预期产物直接发给对方。

单人访谈时直接向用户提问。多名 `grill` 同时参与时，由用户指定唯一主 `grill`：从第一问起，主 `grill` 先与其他实际在场成员通过原生邮件内部讨论，再汇总成一份问题交给用户；副 `grill` 只向主 `grill` 回信，不各自向用户发问；主 `grill` 如实列出缺席成员，不编造意见。

`grill` 数量不限且不受在岗 `pm` 限制：即便已有 `pm` 正在实施既有规格，遇到需求偏差或关联新需求仍可随时新开 `grill` 并在 `design_artifact_allowlist`（含 `GLOSSARY.md`、`docs/`、`research/`、`specs/`、`tickets/`、`prototypes/`、`prototype/`、`.scratch/` 等）内签发、检查和结清 `design_artifacts` 写单，严禁签发实现源码写单。设计文档默认在原分支/主控工作区完成。用户确认进入实施后，将规格、工单、术语表/ADR、调研笔记、原型结论及尚未结清的设计写单与证据交给对应 `pm`。
