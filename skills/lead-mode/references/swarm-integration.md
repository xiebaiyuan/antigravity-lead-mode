# `/swarm` 兼容协同指南

**首要铁律**：仅当用户显式调用 `/swarm`，或当前会话已存在活跃 swarm 时，才读取并使用本文件。未显式开启 `/swarm` 时，**严禁调用 `swarm` 工具的任何动作**（包括 `status`、`models`、`add`、`title`），常规带队一律走 `invoke_subagent`。

在 `/swarm` 会话中，Lead 工作法的核心纪律不变（角色边界、开工判级、四态收尾契约、三级分级验收、防回退锁、团队汇总），仅把成员管理原语从 `invoke_subagent` 切换为 `swarm` 工具。

## 1 工具映射对照

| 动作 | 常规 Lead 模式（默认） | `/swarm` 协同模式 |
|---|---|---|
| 派成员 | `invoke_subagent({ TypeName, Role, Prompt, Model, Workspace })` | `swarm({ action: "add", name, brief, model?, workspace?, fork?, n?, tasks? })` |
| 物理写隔离 | `Workspace: "inherit" / "share" / "branch"` | `workspace: "inherit" / "share" / "branch"` |
| 查看成员状态 | `manage_subagents({ Action: "list" })` | `swarm({ action: "status" })` |
| 查看可选模型 | 按四档枚举（见 `references/member-models.md`） | `swarm({ action: "models", all? })` |
| 中途切换模型 | 不支持（走交接文档 + 新建成员） | **`swarm({ action: "model", name, model })`**（保留历史，仅对 `waiting` 成员生效） |
| 回收成员 | `manage_subagents({ Action: "kill", ConversationIds })` | `swarm({ action: "kill", name })`（永久销毁，先合入改动再杀） |
| 命名协同板 | — | `swarm({ action: "title", title })`（仅协调者可调） |

## 2 `/swarm` 独有能力与用法

### 2.1 `fork` 继承历史

调用 `swarm({ action: "add", name, fork: "coordinator", brief, ... })` 可让新成员从协调者（或指定已有成员）的对话历史分叉启动：

- **何时用 `fork`**：成员强依赖刚讨论完、尚未落盘的复杂决策细节时才用；常规任务默认不 `fork`，写自包含 `brief` 更省上下文。
- **强制身份切换声明**：只要从 `"coordinator"` 分叉，`brief` 第一行**必须**写明：
  「你不是 Lead，你是被派出的执行成员，直接动手完成任务即可，不要再把活派给其他人。」

### 2.2 分片并行派发（`tasks` / `n`）

处理批量同构子任务时，可用 `tasks: ["模块A", "模块B", ...]` 一次生成 `<name>-1` 至 `<name>-k` 分片成员，配合共享 `brief` 与 `workspace: "share"` 并行执行，减少重复写单。

### 2.3 中途保留历史切换模型（`action: "model"`）

这是 `/swarm` 相比常规 `invoke_subagent` 的核心差异能力：

- 当某位成员处于 `waiting` 状态，且遇到配额不足、模型能力吃紧（如连续无增长需升档破局）或用户要求换模型时，调用 `swarm({ action: "model", name: "<成员名>", model: "<目标模型>" })`，在保留其完整对话历史的前提下切换模型并续跑。
- 写清切换原因；**禁止用 `kill` 再 `add` 代替换模型**（除非该成员上下文已严重降级需要 `fresh` 交接）。
- 可选模型名称先以 `swarm({ action: "models" })` 核对，不编造模型名。

## 3 状态含义与收尾规则

`swarm({ action: "status" })` 返回的四类状态：

- `waiting`：在协同板休眠，零开销，等待新消息提及唤醒。
- `working`：正在执行本轮工作。
- `stopped`：未加载（如重启后），在协同板 `@<name>` 提及即可唤醒。
- `killed`：已永久销毁，不可复活。

**合入优先与不可逆清理**：`swarm({ action: "kill", name })` 会永久删除该成员及其 `share`/`branch` 工作区。务必在所有改动已合入主工作区并验收通过后再执行 `kill`，不要拿 `kill` 当暂停用。

## 4 与本插件 MCP 控制面的协同

即使在 `/swarm` 模式下，本插件控制面仍全程生效并保持一致口径：

- 共享任务板仍用 `lead_task_create` / `lead_task_update` / `lead_task_list` 做 `write_scope` 冲突检测与判据追踪。
- 非阻塞局部取舍仍用 `lead_decision_post` / `lead_decision_list` 投递「Lead 决策箱」异步批复。
- 仍严禁轮询 `swarm({ action: "status" })` 或 `lead_activity`；发出 `brief` 后立刻结束回合等协同板通知唤醒。
- 仍执行 `.scratch/<effort>/anchor.md`、`worklog-<mate>.md`、`leftovers.md` 与收尾 `team-digest` 落盘。

完成标准：仅在显式 `/swarm` 会话中使用 `swarm` 工具；`fork` 自协调者时首行已写身份切换声明；保留历史换模型优先用 `action="model"`；销毁隔离工作区成员前已合入改动。
