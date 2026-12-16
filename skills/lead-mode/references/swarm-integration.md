# `/swarm` 兼容协同指南

**首要铁律**：仅当用户显式调用 `/swarm` 或本会话已有活跃 swarm 时才读并用本文件；未显式开启时，**严禁调用 `swarm` 工具的任何动作**（含 `status`、`models`、`add`、`title`），常规带队一律用 `invoke_subagent`。

`/swarm` 下 Lead 工作法核心纪律不变，仅将成员管理原语从 `invoke_subagent` 切换为 `swarm` 工具。

## 1 能力差异与工具映射

| 动作 | 常规 `invoke_subagent`（默认） | `/swarm` 协同模式 |
|---|---|---|
| 派成员 | `invoke_subagent({ TypeName, Role, Prompt, Model, Workspace })` | `swarm({ action: "add", name, brief, model?, workspace?, fork?, n?, tasks? })` |
| 物理写隔离 | `Workspace: "inherit" / "share" / "branch"` | `workspace: "inherit" / "share" / "branch"` |
| 查状态 | `manage_subagents({ Action: "list" })` | `swarm({ action: "status" })` |
| 查模型 | 四档枚举（`references/member-models.md`） | `swarm({ action: "models", all? })` |
| 中途切模型 | 不支持（落盘交接 + 新建成员） | **`swarm({ action: "model", name, model })`**（保留历史，仅对 `waiting` 生效） |
| 回收成员 | `manage_subagents({ Action: "kill", ConversationIds })` | `swarm({ action: "kill", name })`（先合入再杀，见主文件 §6.2） |
| 命名协同板 | — | `swarm({ action: "title", title })`（仅协调者可调） |
| 留言与等待 | `send_message({ Recipient, Message })` | `post_message` / `read_board` / `swarm_wait`（引用 `#seq` 避免复述原文，不轮询） |
| 多频道分流 | — | `swarm({ action: "channel", op: "create" / "subscribe" / "unsubscribe" / "list" / "archive", ... })` + `@#channel` 精准唤醒 |

## 2 `/swarm` 独有能力

### 2.1 `fork` 继承历史

`swarm({ action: "add", name, fork: "coordinator", brief, ... })` 从协调者或指定成员分叉启动：仅在强依赖刚讨论完、尚未落盘的复杂上下文时使用；常规任务直接写自包含 `brief`。从 `"coordinator"` 分叉时，`brief` 第一行**必写**：

「你不是 Lead，你是被派出的执行成员，直接动手完成任务即可，不要再把活派给其他人。」

### 2.2 分片并行（`tasks` / `n`）

处理批量同构子任务时，传 `tasks: ["模块A", "模块B", ...]` 一次派生 `<name>-1..k`，配合共享 `brief` 与 `workspace: "share"` 并行执行。

### 2.3 中途保留历史切模型（`action: "model"`）

- 成员处于 `waiting` 状态且遇配额不足、能力吃紧（如连续无增长升档）或用户要求换档时，先用 `swarm({ action: "models" })` 核对模型名，再调 `swarm({ action: "model", name, model })` 保留历史切模型并写明原因。
- **禁止用 `kill` + `add` 代替换模型**（除非上下文严重降级须按 `references/handoff-and-escalation.md` §1 做 `fresh` 交接）。

### 2.4 留言板与多频道协作

- **留言板原语**：用 `post_message` 发帖、`read_board` 读增量帖、`swarm_wait` 等新消息唤醒。跨帖引用直接写 `#seq` 序号，不整段复述前文，也不循环轮询 `read_board` 或 `swarm({ action: "status" })`。
- **大规模并发分流**：成员或子课题增多时，用 `swarm({ action: "channel" })` 的 `create`、`subscribe`、`unsubscribe`、`list`、`archive` 拆分主题频道，发帖时以 `@#channel` 精准唤醒订阅成员，避免全员广播造成无关成员上下文膨胀。

## 3 状态含义、统一看板与控制面边界

`swarm({ action: "status" })` 四类状态：`waiting`（休眠零开销，提及即唤醒）、`working`（执行中）、`stopped`（未加载，协同板 `@<name>` 唤醒）、`killed`（永久销毁，不可复活）。回收隔离工作区成员严格遵守主文件 §6.2 合入优先铁律。

### 3.1 双 UI 省费与统一看板协同

- 已启用 **Lead 看板** Sidecar 时，侧边看板会自动只读读取 `.system_generated/swarm/`，在「蜂群」标签同屏展示成员实时动态、留言板流与 `@mention` 关系图回放，**零额外代理耗 token**。
- 无需再常驻消耗配额的 `narrator` 代理；如需在看板顶部展示蜂群目标或成员分工提示，按需维护轻量的 `plan.json` 即可（`PreToolUse` 守卫已放行当前会话 `artifact` 目录）。

### 3.2 工具权限边界与控制面纪律

- **工具权限边界**：`/swarm` worker 无法调用 MCP 工具，成员间协作与回报统一通过留言板完成；`lead_task_*`（共享任务板与 `write_scope` 冲突检测）与 `lead_decision_*`（非阻塞决策箱）仅由 Lead 根会话维护。
- **严禁轮询**：严禁循环调用 `swarm({ action: "status" })`、`read_board` 或 `lead_activity`；发出 `brief` 后立刻结束回合等待通知唤醒。
- **台账与结项不变**：`.scratch/<effort>/anchor.md`、`worklog-<mate>.md`（只读成员免建）、`leftovers.md` 与收尾 `team-digest` 规则不变。
