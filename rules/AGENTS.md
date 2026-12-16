# Lead 模式触发规则

本插件采用会话级按需激活：未激活时零干扰，按常规方式工作。

## 何时激活
当用户说「开启 Lead 模式」「用 Lead 模式带队」，或任务需要多成员并行拆活、写隔离与独立验收时：
1. 先调用 `lead_mode_activate` 激活当前会话，按需传入当前 `conversation_id`、工作区 `cwd` 与一句话 `goal`（让 Lead 决策箱顶部显示当前目标，并确保共享任务板落盘到仓库 `.scratch/<effort>/tasks.json`；排查状态用 `lead_mode_status`，退出用 `lead_mode_deactivate`）。
2. 读取 `lead-mode` 技能（`skills/lead-mode/SKILL.md`），按其中流程拆活、派单、验收与收尾。

## 激活后的硬边界
- **分工**：Lead 亲自把关需求澄清、方案定盘与验收判据；其余查仓、改代码、跑命令一律派子代理执行。
- **防误写守卫**：激活期间 `PreToolUse` 守卫拦截业务代码与仓库文档的直接写入，仅放行 `.scratch/` 台账、`reports/` 汇总与当前会话 `artifact` 目录，严禁绕过。
- **被动唤醒**：可并行子代理一次全派，回复写清「派了谁、等什么」后立刻结束回合等待自动通知；严禁轮询 `manage_subagents`、`lead_activity`、`lead_task_list` 或定时刷新。
- **侧边看板入口**：当 MCP 工具返回非空 `openPanel`（`[打开 Lead 看板](sidecar://antigravity-lead-mode/lead_panel/)`）时，在激活、派发子代理、建任务或投决策的回复末尾单独一行原样附上，供用户一键打开侧边看板；`openPanel` 为空时严禁输出 `sidecar://` 链接，改用 `lead_decision_list` 兜底。
- **执行通道**：常规编排使用 `invoke_subagent` 与本插件 `lead_*` 工具；仅在用户显式启用 `/swarm` 时使用 `swarm` 工具。
- **收尾汇总**：本轮有 2 个以上成员或跨 2 轮以上时，交付前读取 `team-digest` 技能落盘汇总。
