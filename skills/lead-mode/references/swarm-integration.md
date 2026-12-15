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

## 2 `/swarm` 独有能力

### 2.1 `fork` 继承历史

`swarm({ action: "add", name, fork: "coordinator", brief, ... })` 从协调者或指定成员分叉启动：仅在强依赖刚讨论完、尚未落盘的复杂上下文时使用；常规任务直接写自包含 `brief`。从 `"coordinator"` 分叉时，`brief` 第一行**必写**：

「你不是 Lead，你是被派出的执行成员，直接动手完成任务即可，不要再把活派给其他人。」

### 2.2 分片并行（`tasks` / `n`）

处理批量同构子任务时，传 `tasks: ["模块A", "模块B", ...]` 一次派生 `<name>-1..k`，配合共享 `brief` 与 `workspace: "share"` 并行执行。

### 2.3 中途保留历史切模型（`action: "model"`）

- 成员处于 `waiting` 状态且遇配额不足、能力吃紧（如连续无增长升档）或用户要求换档时，先用 `swarm({ action: "models" })` 核对模型名，再调 `swarm({ action: "model", name, model })` 保留历史切模型并写明原因。
- **禁止用 `kill` + `add` 代替换模型**（除非上下文严重降级须按 `references/handoff-and-escalation.md` §1 做 `fresh` 交接）。

## 3 状态含义与控制面协同

`swarm({ action: "status" })` 四类状态：`waiting`（休眠零开销，提及即唤醒）、`working`（执行中）、`stopped`（未加载，协同板 `@<name>` 唤醒）、`killed`（永久销毁，不可复活）。回收隔离工作区成员严格遵守主文件 §6.2 合入优先铁律。

本插件控制面全程照常生效：

- 共享任务板（`lead_task_*`）与非阻塞决策箱（`lead_decision_*`）照常用于 `write_scope` 冲突检测与异步批复。
- 严禁轮询 `swarm({ action: "status" })` 或 `lead_activity`；发出 `brief` 后立刻结束回合等待通知唤醒。
- `.scratch/<effort>/anchor.md`、`worklog-<mate>.md`（只读成员免建）、`leftovers.md` 与收尾 `team-digest` 规则不变。
