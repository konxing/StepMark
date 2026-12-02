# StepMark 助手认知与决策

## 入口与权限

`POST /api/v1/assistant` 通过 `assistant-provider.ts` 和 `ai-gateway.ts` 调用当前配置的 API LLM。助手继续支持现有证据记录、目标操作、习惯试算请求和文字建议。一次请求最多发出一次有界助手 API 调用，沿用原连接、超时、响应大小和出站策略。

客户端在原有 `consentToAI:true` 之外显式传入 `consentToResearch:true`，可授权本次发送研究摘要和排入相关研究任务。现有客户端缺少该字段时沿用原助手流程。若请求目标上下文，继续使用 `includeGoalContext` 与 `selectedGoalId`，并检查 owner 和目标状态。研究授权适用于这次请求，撤回通过现有 `PUT /api/v1/quant/model-ai-consent` 同时更新授权和待办取消标记。后续重新同意需要新的助手请求。

## 模块与公共契约

| 模块 | 入口及职责 |
|---|---|
| 结构化契约 | `assistant-decision.ts` 提供 `DecisionRequest`、`DecisionReceipt`、`parseProposedDecision`、`assessResearchActions`。`assistant-provider.ts` 的 `DecisionProposal` 保留已有字段，并解析可选 `actions` |
| 能力与身份 | `research-job-definitions.ts` 登记可用于助手的真实 Worker job，`research-capabilities.ts` 的 `assistantResearchCatalog` 与应用模型状态、可信 Rust describe 的版本、mode 和 stages 求交集 |
| 原生快照 | `native/research-runtime.ts` 复用固定 pin 与 Rust adapter。只缓存经验证的运行时描述，身份包括路径、pin、引擎版本及文件元数据，期限 60 秒。授权和数据按请求读取 |
| 用例 | `assistant-decision-application.ts` 的 `prepareAssistantDecision`、`executeAssistantDecision`、`readAssistantDecisionReceipt` 负责最小上下文、动作复核、入队和 owner 回执 |
| 执行 | `assistant-execute.ts` 在现有事务合并 evidence、goal、新决策回执和已有队列操作。外部 API 调用和能力快照刷新先于事务 |
| Worker | `model-fit-queue.ts`、`research-runner.ts` 和现有研究服务复核授权、目标/证据修订、租约与原生身份，提交既有结果格式。已由助手确定的能力测量走确定性原生分派 |

启用项为双维习惯 `habit-dual-v1/dual` 和能力测量 `ability-irt-research-v1/measurement`。能力目录照实表示缺引擎能力和证据不足。前者要求至少一个维度有 16 个有效自评日，后者要求一个能力量规分组内至少 3 个可比独立任务。证据只读同一 owner。研究输出固定 `adoptionAllowed:false`。

`DecisionRequest` 的 owner、生成时间、证据修订和新决策 ID 留在服务器。API 可见字段为已授权目标修订、相关的能力和目标引用、计数、动作预算和闭合反馈摘要。模型只能提议 `request_research`、`ask_clarification` 或 `no_action`，研究动作只能引用当前候选和它的修订。记录与目标动作继续走已有 grounding，试算使用原有 `requestRefit`，建议使用已有文字回复。未知动作与字段、安全边界或版本不符的提案在服务端拒绝。

## 调度、回执与反馈

- 每轮最多 3 个不同研究候选和 1 个可选追问。服务端按 UTC 日限制每 owner 3 个、全局 60 个研究入队尝试，并读取现有 `MAX_QUEUE_DEPTH`。追问沿用原有频率、拒绝、敏感内容与耐久回执门禁。
- 授权、目标与证据修订在入队前复核。研究提案有效期 60 秒。目标版本、证据内容或闭合反馈变化才形成新的触发修订。运行中、同一触发修订与同一请求均复用既有 dedupe 状态。Worker 再检查本次授权、最新可见证据与租约，并通过已有 fencing 条件写入。
- 首次响应的 `decision` 带服务端生成的 ID、API LLM 或确定性来源、模型、schema/prompt 版本和动作结果。只为实际进入队列的动作返回 `jobId` 与 `jobRevision`。`GET /api/v1/assistant?requestId=...` 查询同 owner 回执和对应修订的实际队列状态。纯对话重放使用脱敏回执，保留同一个决策与任务身份。
- 反馈复用 habit prediction diagnostics。只纳入同 owner、在目标窗前实际签发、已经以独立自评结算、目标窗已关闭的记录。模型可见的是计分天数、平均 log loss 与最近已结算窗口，证据层不消费模型预测或解释。能力测量使用同一量规下既有验证的独立任务。
- 无可信引擎、证据不足、无相关任务或 Provider 失败时可产生安全的无动作回执。旧 Provider 响应缺 `actions` 时仍可执行原有合法命令。B08X 的生产后验尚不可用，既有 B08 路径继续用 `posteriorSupported:false`。本次研究授权下的普通追问沿用规则门禁。

G2 已用受控 Provider 和真实临时 PostgreSQL 直接调用生产 route handler，随后通过生产 Worker 和受信 Rust 验证两条领域链。联网 Provider、浏览器、安装包及全量验收交由 Kimi。路径与证据见 [运行时路径](RUNTIME_PATHS.md)和 [Codex 交接](../engineering/PHASE3_CODEX_HANDOFF.md)。
