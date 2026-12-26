<div align="center">

# antigravity-lead-mode

Google Antigravity 原生 Lead 工作法插件：Lead 亲自把关需求、拆活派人并核证交付，查仓、并行写码与独立验收交给子代理。Antigravity 提供原生子代理与隔离工作区，本插件补齐带队纪律、控制面工具、防误写守卫与交互式决策箱。

[English](README.md) | 中文

</div>

## 这是什么

`antigravity-lead-mode` 把系统化的多成员带队工作法原生地带入 Antigravity，且完全不打扰日常单人会话。插件采用**会话级按需激活**：未激活时零干扰；在需要多成员协同的会话中激活后，把**控制面**（Lead）与**业务面**（子代理）清晰隔开。

本插件包含五块原生能力：

- **极简触发规则**（[rules/AGENTS.md](rules/AGENTS.md)）：控制在 25 行以内、无 YAML frontmatter，最小化常驻上下文开销，按需激活。
- **MCP 控制面服务**（`mcp_config.json`）：
  - **会话激活与自检**：`lead_mode_activate`（支持 `effort`、`cwd`、`goal`、`allow_reports`）、`lead_mode_deactivate`、`lead_mode_status`。
  - **共享任务板**：`lead_task_create`、`lead_task_update`、`lead_task_list`，支持 `priority`（`main` / `support` / `side`）、`blocked_by` 依赖与内置 `write_scope` 重叠冲突检测。
  - **非阻塞待决策收件箱 + MCP App 侧边栏**：`lead_decision_post`（支持 `single` / `multi` / `freeform`，编号 `dec-1`、`dec-2`…）、`lead_decision_list`（在侧边栏渲染可交互的**「Lead 决策箱」**面板，展示当前目标与焦点——目标自动按 `goal` → `anchor.md` → 首条用户请求回退，并同步呈现 `update_steps` 实时步骤进度、共享任务板、实时子代理成员状态与待决策项，支持激活态 5s 静默自动同步与多活跃会话切换）、`lead_decision_answer`、`lead_decision_clear`。
  - **子代理只读活动观测**：`lead_activity`（发现子代理并有界读取 `<appDataDir>/brain/<subagent-id>/.system_generated/logs/transcript.jsonl`，仅用于怀疑卡死时排障，严禁轮询进度）。
- **Lead + Swarm 统一 Sidecar 侧边看板——「Lead 看板」（`sidecars/lead_panel/`）**：与 MCP App 复用同一份零外部运行时依赖的单文件前端（`app/inbox.html` 双运行时，约 160 KiB），并支持多窗口 Sidecar 共存。Sidecar 存活期间（经 PID 存活探测确认），`lead_mode_activate`、`lead_mode_status`、`lead_task_*` 与 `lead_decision_*` 返回 `openPanel`，在激活、派发任务或投决策的回复末尾附带与 `/swarm` 同款的一键胶囊 `[打开 Lead 看板](sidecar://antigravity-lead-mode/lead_panel/)`；未开启 Sidecar 时返回 `openPanel: null`，零死链并自动回退到 MCP App `lead_decision_list`。Sidecar 下还支持宿主主题同步、动态 Tab 标题（`setTabTitle`）、点击成员卡片直跳会话（`toggleConversation`）、点击决策参考链接或任务具体文件 `write_scope` 直接在侧边栏打开文件（`toggleAuxPane`），并内建零干扰的 **Swarm 统一观测**：
  - 常规 Lead 会话零干扰，不显示「蜂群」标签。
  - 当会话属于原生 `/swarm`（无论是协调者还是 worker 会话）时自动亮出**「蜂群」**标签；纯 `/swarm` 会话下自动默认聚焦该标签。
  - 零额外代理耗 token，只读解析 `.system_generated/swarm/` 并提供三个子视图：**成员**（实时动作、模型、步数、未读、配额/执行报错提醒与卡死标记 `stuck` + 点击 `toggleConversation` 直跳会话 + 快捷给协调者发消息）、**留言板**（支持加载更早消息、`#seq` 点击跳转、`@mention` / `@#channel` / `@all` 高亮、频道与关键词/发送者筛选）、**关系图**（纯内联 SVG `@mention` 有向图 + 时间轴回放 + `@all` 展开开关）。
- **工具与回合钩子（`hooks.json`）**：
  - **`PreToolUse` 防误写守卫**：会话激活期间，拦截 Lead 根会话直接修改业务代码与仓库文档，自动放行 `.scratch/` 控制面台账、`reports/` 团队汇总与会话 artifact 目录（子代理写入不受拦截）。
  - **`PreInvocation` 上下文提醒**：在已激活 Lead 会话的回合前注入精简状态提醒（Sidecar 存活时一并提示一键看板入口），稳住角色边界。
- **两套运行时技能**：
  - [skills/lead-mode/SKILL.md](skills/lead-mode/SKILL.md) 及 `skills/lead-mode/references/` 下四份按需参考文档。
  - [skills/team-digest/SKILL.md](skills/team-digest/SKILL.md)：收尾六块固定骨架团队汇总，落盘至 `reports/<YYYY-MM-DD>-<effort>.md`。

## 快速上手

1. **安装并启用插件**：从 [xiebaiyuan/antigravity-lead-mode](https://github.com/xiebaiyuan/antigravity-lead-mode) 克隆插件到 Antigravity 插件目录，并在 **Customizations** 页面确认已开启：

   ```bash
   git clone https://github.com/xiebaiyuan/antigravity-lead-mode.git ~/.gemini/config/plugins/antigravity-lead-mode
   ```

   > **首次安装或升级到 `0.3.0` 及以上版本**：因 **Lead 看板** Sidecar 声明了对话回传权限（`allows_user_interactions`），可在 Antigravity **Customizations** 插件页确认开启一次 Sidecar。若暂未开启，所有 MCP 工具仍正常可用，并自动回退至 `lead_decision_list` MCP App，不会输出失效链接。

2. **会话内按需激活**：在需要带队的会话里直接说**「开启 Lead 模式」**或**「用 Lead 模式带队」**。
3. Agent 会先调用 `lead_mode_activate` 并读取 `lead-mode` 技能，随后按 Lead 纪律开展工作：澄清需求并定 `#1..#M` 判据、并行派发子代理、核实证据并交付。
4. 任务结束后，让 Agent 调用 `lead_mode_deactivate`（或说退出 Lead 模式）即可解除当前会话的防误写守卫。

本地开发时，运行 `npm test` 执行测试，修改 `app/src/` 后运行 `npm run build:app` 重新构建 `app/inbox.html`。

## 工作方式

### 1. 控制面与业务面分离

Lead 亲自把关需求澄清、盲区提示、方案权衡与验收判据，只调控制面工具（`define_subagent`、`invoke_subagent`、`send_message`、`manage_subagents`、`manage_task`、`run_workflow` 及本插件 `lead_*` 工具）；读代码、改文件、跑构建测试、看日志、比 diff 一律派成员执行。

仅两条窄例外允许 Lead 直接处理：无需读文件、无需跑命令就能当场答完的极简单提问，以及派人成本高于直看的极少量本地只读证据核对。

### 2. 开工判级、物理写隔离与任务板

- **三级判级**：拆活时把任务分为**主目标**（对应编号判据 `#1..#M`）、**支撑**（阻塞主目标的前置活，必须写明停止线）与**枝节**（直接入 `.scratch/<effort>/leftovers.md`，主目标未完不进并行队列）。
- **物理写隔离（`Workspace`）**：只读探路、只读验收与不重叠小改用 `Workspace: "inherit"`；多个成员并行改码或并行构建首选 `Workspace: "share"`；高风险大范围重构用 `Workspace: "branch"`。回收隔离成员前务必先合入改动再调用 `manage_subagents(kill)`。
- **写冲突拦截**：`lead_task_create` 与 `lead_task_update` 对 `write_scope` 做重叠检测，避免并行成员静默踩文件。
- **落盘工作日志**：具写权限的执行成员开工第一步建 `.scratch/<effort>/worklog-<mate>.md`（只追加轮次），长会话与换人交接不丢过程；只读探路与只读验收成员无需建 `worklog`。

### 3. 被动唤醒（严禁轮询）与非阻塞决策箱

子代理发消息或收工时，Antigravity 会自动唤醒 Lead。Lead 一次派完所有就绪并行子代理，回复写明「派了谁、等什么」后立刻结束回合等通知，**严禁**循环调用 `manage_subagents(list)`、`lead_activity`、`lead_task_list` 或定时器刷进度。

遇到仅影响局部支线的非阻塞取舍时，Lead 用 `lead_decision_post` 记入待决箱（`dec-1`、`dec-2`…），其他无依赖主线继续推进。**Lead 看板** Sidecar 运行时，激活、派单、建任务或投决策的回复末尾会附带一键胶囊 `[打开 Lead 看板](sidecar://antigravity-lead-mode/lead_panel/)`（支持点击卡片直跳会话，`/swarm` 会话下同步展示「蜂群」成员、留言板与关系图回放）；Sidecar 未开启时自动回退由 `lead_decision_list` 打开侧边栏**「Lead 决策箱」** MCP App 供你异步批复。

### 4. 三级风险分级验收与团队汇总

成员收尾统一返回四态回执（`DONE` / `DONE_WITH_CONCERNS` / `BLOCKED` / `NEEDS_CONTEXT`）与四块内容（结论 / 文件清单 / 验收输出 / 偏离规格的地方）。所有回报都视为待核验主张，经命令原文与 diff 核证后才算通过：

- **直通验收（免独立验收）**：纯文档/文案/笔记/注释，或 ≤3 文件、无公共契约/安全/不可逆操作的低风险小代码改动，在确定性命令原文全绿并附 `git diff --stat` 时，由 Lead 只读核证放行。
- **轻量核 diff 验收**：中等代码改动且自动化测试完整时，派轻量档（`flash`）只读独立成员快审 `git diff` 防越界和静默改标，不重跑已绿命令。
- **完整独立验收**：涉及核心架构/公共契约/安全或不可逆操作、多成员并行合流、复杂高风险逻辑且缺自动化测试，或本轮发生过返工震荡时，派未参与实现的独立成员完整复跑既定判据与跨模块回归。

七条护栏锁死验收成本：单轮独立验收最多 1 次、长程多轮全量加增量合计最多 2 次；返工总预算最多 2 轮；默认按通过推定并执行三条阻塞白名单；缺陷包四件套原文转发实现者并附防回退锁。凡涉及 2 个以上成员或跨 2 轮以上的任务，收尾由 `team-digest` 落盘六块骨架汇总至 `reports/<YYYY-MM-DD>-<effort>.md`。

## 与内置 `/swarm` 蜂群模式对比

Antigravity 内置 `/swarm` 属于宿主自带的多代理运行时，提供共享留言板、频道、上下文 `fork`、原地切模型与原生 Swarm 面板；`antigravity-lead-mode` 属于插件层的工程治理与控制面，提供 `PreToolUse` 防误写守卫、`write_scope` 冲突校验、异步决策箱与分级验收及止损纪律。两者分属不同层级，既可独立使用，也可叠加运行。

| 维度 | `antigravity-lead-mode`（本插件） | Antigravity 内置 `/swarm` |
|---|---|---|
| 定位与层级 | 插件级工程带队协议与控制面 | 宿主级多代理运行时（官方标为 Preview & Quota Heavy） |
| 通信拓扑 | 星型主从：成员回报全部经 Lead 核证后再转发 | 网状共享留言板：`#seq` 序号引用、成员直接 `@` 接力、多频道 `#channel`，worker 可递归派生助手 |
| 防主会话误写 | `PreToolUse` 钩子硬拦截业务代码与仓库文档写入（含 symlink 防穿透） | 仅靠提示词约定，无工具级钩子拦截 |
| 写作用域冲突校验 | `lead_task_*` 强制检测相对路径 `write_scope` 重叠 | 靠 `brief` 口头划分，无机械校验 |
| 上下文分叉与热切模型 | 默认 `invoke_subagent` 靠自包含 Prompt、`worklog` 与 `handoff` 交接（显式 `/swarm` 下可切换原生能力） | 原生 `fork` 继承任意成员历史、对 `waiting` 成员原地切模型并查实时配额、`tasks`/`n` 一键分片 |
| 配额与模型策略 | 按角色四档路由（`flash` / `inherit` / `pro` / `flash_lite`），主动控成本 | 默认全员沿用协调者模型，另含可选常驻 `monitor` / `narrator` 代理 |
| 观测界面与异步拍板 | 零外部运行时依赖（单文件约 160 KiB）、支持多窗口共存、零额外代理耗 token 的 **Lead + Swarm 统一侧边看板**（Sidecar「Lead 看板」+ MCP App 自动回退）：支持对话内一键 `sidecar://` 胶囊入口（带 PID 存活探测）、宿主主题同步、动态 Tab 标题（`setTabTitle`）、共享任务板与单选/多选/自由文本异步拍板、点击参考链接或具体文件 `write_scope` 直开侧边栏文件（`toggleAuxPane`）、点击卡片直跳子代理或蜂群成员会话（`toggleConversation`）；`/swarm` 会话下自动亮出「蜂群」标签，同屏观测成员动态（含卡死标记 `stuck` 与快捷给协调者发消息）、留言板（加载更早消息、`#seq` 跳转、`@mention` 高亮、频道与搜索筛选）及纯 SVG `@mention` 关系图时间轴回放 | 原生 Swarm UI（总览、留言板、UI 截图时间轴），无异步决策箱 |
| 范围、验收与止损护栏 | 主目标/支撑/枝节三级分流、`leftovers.md`、三级验收与三条阻塞白名单、独立验收与返工双封顶（≤2 次 / ≤2 轮）、连续 2 轮无增长止损 | 可选 `verifier` 与 `[checkpoint]` 增量集成，无硬预算与返工止损线 |
| 资产沉淀与跨会话续跑 | `anchor.md` 宪章、`worklog` 工作日志与六块骨架 `team-digest` 结项报告 | 依赖持久化留言板 `#seq` 流水，无结构化结项汇总 |

**怎么选：**

- **单用 `antigravity-lead-mode`（默认 `invoke_subagent`）**：日常 2–4 成员并行开发，优先控配额、强防误写与有界验收。
- **单用内置 `/swarm`**：临时高并发切片或高频 UI 视觉迭代，只需共享留言板、成员直连与截图时间轴，无需额外治理台账。
- **`/swarm` + `antigravity-lead-mode` 叠加**：大规模并发、高频互审或长跑任务需要热切模型与批量分片时，在 `/swarm` 会话中同步调用 `lead_mode_activate`，兼得宿主运行时能力与防误写守卫、写冲突检测、异步决策箱及止损护栏（详见 [skills/lead-mode/references/swarm-integration.md](skills/lead-mode/references/swarm-integration.md)）。

## 平台边界与 `/swarm` 兼容

- **中途换模型与上下文压缩**：常规 `invoke_subagent` 模式不支持对已有子代理中途切模型，也不支持由插件强制触发子代理上下文压缩。连续 2 轮主目标无增长需升档到 `pro`，或遇到上下文降级时，统一走「补完工作日志与 `handoff-<mate>-<n>.md` → 合入改动 → 新建目标档位子代理续作」。
- **`/swarm` 协同兼容**：仅当用户显式开启 `/swarm` 会话时，按 [skills/lead-mode/references/swarm-integration.md](skills/lead-mode/references/swarm-integration.md) 切换至 `swarm(add/status/model/kill/title/channel)` 与留言板原语（`post_message` / `read_board` / `swarm_wait`），支持 `fork` 继承历史（首行带身份切换声明）、`swarm(action="model")` 对 `waiting` 成员保留历史切换模型，并由 **Lead 看板** Sidecar 原生同屏观测 Swarm 成员、留言板与关系图回放（无需常驻 `narrator` 代理）。未显式开启 `/swarm` 时绝不调用 `swarm` 工具。

## 文档索引

| 文档 | 说明 |
|---|---|
| [rules/AGENTS.md](rules/AGENTS.md) | 会话级按需触发规则（≤25 行） |
| [skills/lead-mode/SKILL.md](skills/lead-mode/SKILL.md) | Lead 核心工作法全文 |
| [skills/lead-mode/references/member-models.md](skills/lead-mode/references/member-models.md) | 按角色选 `Model` 档位（`inherit`/`pro`/`flash`/`flash_lite`）与升档规则 |
| [skills/lead-mode/references/long-horizon.md](skills/lead-mode/references/long-horizon.md) | 多轮长程控制回路、`anchor.md`、`N/M` 进度账与连续 2 轮无增长止损 |
| [skills/lead-mode/references/handoff-and-escalation.md](skills/lead-mode/references/handoff-and-escalation.md) | 上下文降级交接四步、工作日志与交接骨架、一次同模型专家升级 |
| [skills/lead-mode/references/swarm-integration.md](skills/lead-mode/references/swarm-integration.md) | 显式 `/swarm` 会话兼容指南 |
| [skills/team-digest/SKILL.md](skills/team-digest/SKILL.md) | 六块骨架团队汇总规范与三层原料取证 |
| [GLOSSARY.md](GLOSSARY.md) | 项目术语表 |

## 来源与致谢

本插件的 Lead 工作法、三级判级、四态收尾契约、分级验收护栏、长程止损回路与团队汇总骨架移植自开源项目 [xiebaiyuan/dsh-lead-mode](https://github.com/xiebaiyuan/dsh-lead-mode)（`0.3.4`），并围绕 Google Antigravity 原生子代理、物理工作区隔离、工具钩子、Sidecar 与 MCP App 架构完成了深度重构与适配。

MIT + NO CLAUDE 许可（MITNC-1.0）。全文见 [LICENSE](./LICENSE)。

除 Anthropic, PBC 及其关联方外，所有人按 MIT 条款获得授权。Anthropic, PBC 及其关联方不获得任何权利，包括不得访问、训练、评测或以数据挖掘方式使用本项目。
