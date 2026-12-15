# 按角色选成员模型

按活挑模型时读；默认全员继承父模型时跳过。

## 1 Antigravity 原生四档模型

调用 `invoke_subagent` 时通过 `Model` 选档（省略默认 `inherit`）：

| `Model` 取值 | 定位 | 典型场景 |
|---|---|---|
| `inherit` | 跟随父会话模型（默认） | 主体代码实现、独立验收、与父会话同推理深度的常规任务 |
| `pro` | 强推理高档模型 | 架构定盘、复杂根因诊断、跨模块疑难修复、审美评审、停滞破局 |
| `flash` | 轻量快速档 | 只读探路、轻量核 diff 验收、查日志、简单明确改动、写 `team-digest`、`browser` |
| `flash_lite` | 极轻量极速档 | 零判断力的批量机械杂活（文本提取、格式扫描） |

**用户规则优先**：若全局或项目规则要求子代理保持高档推理（或禁止低档），默认用 `inherit` 或 `pro`，不擅自降档。

## 2 五类角色推荐选档

按「两头重、中间快」原则分配推理资源：

| 成员角色 | 推荐 `Model` | 推荐 `TypeName` / 写权限 | 缺省回退 |
|---|---|---|---|
| 规划 / 架构 / 根因诊断 | `pro` | `research` 或只读自定义类型（只出方案不写码） | `inherit` |
| 审美 / 交互走查 | `pro` | 只读或 `browser`（网页操作遵循 `browser` 默认 `flash`，换档先问用户） | `inherit` |
| 主体实现者 | `inherit`（高复杂度选 `pro`） | `define_subagent` 写成员或 `self`（首行写身份切换声明） | `inherit` |
| 独立验收者 | 完整验收 `inherit`/`pro`；轻量核 diff `flash` | 只读自定义类型或 `research` | `inherit`（须独立新成员） |
| 只读探路 / 查日志 / 写汇总 | `flash` | `research` 或限写 `reports/` 的汇总成员 | `inherit` |

`browser` 子代理默认 `Model: "flash"`；遇配额或不可用报错先告知并询问用户，不私自换档。

## 3 换档与停滞升级指针

- **常规 `invoke_subagent` 不能中途换模型**：需升档或降档时走「落盘交接 + 新建目标档位成员」，详见 `references/handoff-and-escalation.md` §1。
- **显式 `/swarm` 会话**：可用 `swarm(action="models")` 与 `swarm(action="model")` 对 `waiting` 成员保留历史切模型，详见 `references/swarm-integration.md` §2.3。
- **长程连续 2 轮无增长升档与破局回落**：详见 `references/long-horizon.md` §4。
