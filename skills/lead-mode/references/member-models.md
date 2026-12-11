# 按角色选成员模型

按活挑模型时读；默认全员继承父模型时跳过。

## 1 Antigravity 原生四档模型

调用 `invoke_subagent` 时通过 `Model` 参数为子代理选档（省略时默认 `inherit`）：

| `Model` 取值 | 定位 | 典型场景 |
|---|---|---|
| `inherit` | 跟随父会话模型（默认） | 主体代码实现、独立验收、与父会话同等推理深度的常规任务 |
| `pro` | 强推理高档模型 | 架构定盘、复杂根因诊断、跨模块疑难修复、审美与设计评审、停滞破局 |
| `flash` | 轻量快速档 | 只读探路、轻量核 diff 验收、查日志、简单明确改动、写 `team-digest`、`browser` 网页操作 |
| `flash_lite` | 极轻量极速档 | 零判断力的批量机械杂活（大面积文本提取、机械格式扫描） |

**用户规则优先**：若用户的全局规则或项目规则要求子代理必须保持高档推理（或禁止低档模型），默认使用 `inherit` 或 `pro`，不擅自降到 `flash_lite` 或违反用户约束的档位。

## 2 五类角色推荐选档

按「两头重、中间快」原则分配资源，把强推理花在规划、疑难排障与终审上：

| 成员角色 | 推荐 `Model` | 推荐 `TypeName` / 写权限 | 缺省回退 |
|---|---|---|---|
| 规划者 / 架构师 / 根因诊断 | `pro` | `research` 或只读自定义类型（只出方案不写码） | `inherit` |
| 审美 / 交互走查者 | `pro` | 只读或 `browser`（网页操作遵循 `browser` 默认 `flash`，必要时先问用户） | `inherit` |
| 主体实现者 | `inherit`（核心高复杂度模块选 `pro`） | `define_subagent` 写成员或 `self`（首行写身份切换声明） | `inherit` |
| 独立验收者 | 完整独立验收选 `inherit` 或 `pro`；轻量核 diff 验收选 `flash` | 只读自定义类型或 `research` | `inherit`（须为独立新成员） |
| 只读探路 / 查日志 / 写团队汇总 | `flash` | `research`（探路）或限写 `reports/` 的汇总成员 | `inherit` |

浏览器子代理（`TypeName: "browser"`）默认使用 `Model: "flash"`；若发生配额或模型不可用报错，先告知用户并询问后再决定是否换档，不私自切换。

## 3 平台边界与换档做法

- **常规 `invoke_subagent` 不支持中途换模型**：子代理的模型在创建时固定，无法对运行中或闲置子代理直接改模型。需要升档或降档时，必须让原成员补完工作日志/交接文档，再用 `invoke_subagent` 新建目标 `Model` 档位的续作成员接手（见 `references/handoff-and-escalation.md`）。
- **`/swarm` 模式的例外**：仅当用户显式开启 `/swarm` 会话时，可通过 `swarm(action="models")` 查看可选模型，并用 `swarm(action="model", name="...", model="...")` 对 `waiting` 状态的成员保留历史直接换模型（见 `references/swarm-integration.md`）。

## 4 停滞升级与破局回落

长程任务连续 2 轮主目标判据 `N` 无增长时（见 `references/long-horizon.md` §4）：

1. 若当前执行成员未在最高档（例如此前用 `flash` 或普通 `inherit`），落盘交接文档与死路列表后，新建 `Model: "pro"` 的 `fresh` 成员接手卡点跑 1 轮。
2. 一旦卡点打通（`N` 增长），后续常规实现回落到主力执行档（`inherit` 或 `flash`），避免全程高成本空耗。
3. 若已是最高档，或切到 `pro` 跑 1 轮后仍无增长，立即停派并携四项汇报请示用户。

完成标准：选档遵守用户规则约束；常规模式换档已走落盘交接 + 新建成员；停滞升档破局后已回落主力档。
