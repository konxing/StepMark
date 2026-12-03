# StepMark 助手认知与决策

## 入口与权限

`POST /api/v1/assistant` 通过 `assistant-provider.ts` 和 `ai-gateway.ts` 调用当前配置的 API LLM。助手继续支持现有证据记录、目标操作、习惯试算请求和文字建议。每次授权请求最多调用一次 Provider。客户端断开、超时、超大响应或解码失败时释放读取器和请求控制资源。回执仅记录 Provider 类型、模型、用时、调用次数和可用的 token 计数。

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

B02、B03、B05、B06、B07 以 `select` 启动。B09 的 `intervention-rule-v1/intervention` 以 `decide` 启动，产出研究建议或 `no_action`。能力目录反映引擎可用性和证据缺口，各领域 handler 负责校准、练习剂量、独立测试、目标关联和控制证据门槛。例如 B09 在注册表声明 `decide`，由 `intervention-rule-assistant.ts` 准备和复核候选、入队与投影，由 Worker 运行原生模型。证据只读同一 owner，研究输出固定 `adoptionAllowed:false`。

`DecisionRequest` 的 owner、生成时间、证据修订和新决策 ID 留在服务器。API 可见字段为已授权目标修订、相关的能力和目标引用、计数、动作预算和闭合反馈摘要。模型只能提议 `request_research`、`ask_clarification` 或 `no_action`，研究动作只能引用当前候选和它的修订。记录与目标动作继续走已有 grounding，试算使用原有 `requestRefit`，建议使用已有文字回复。未知动作与字段、安全边界或版本不符的提案在服务端拒绝。

## 调度、回执与反馈

- 每轮最多 3 个不同研究候选和 1 个可选追问。服务端按 UTC 日限制每 owner 3 个、全局 60 个研究入队尝试。助手、显式研究和自动证据任务共用 `MAX_QUEUE_DEPTH`，事务级 PostgreSQL advisory lock 覆盖容量计数和入队。达到水位后显式请求返回容量拒绝，自动证据写入和现有活动任务的合并仍可完成。因容量跳过的任务记录 `SKIPPED` 和 `MODEL_FIT_QUEUE_FULL`。
- 追问沿用原有频率、拒绝、敏感内容与耐久回执门禁。旧助手流程只有在可提供追问且可保存回执时才安排 B08 研究，闭环没有可信后验时沿用既有安全降级。
- 授权、目标与证据修订在入队前复核。研究提案有效期 60 秒。目标版本、证据内容或闭合反馈变化才形成新的触发修订。运行中、同一触发修订与同一请求均复用既有 dedupe 状态。Worker 再检查本次授权、最新可见证据与租约，并通过已有 fencing 条件写入。
- 研究请求在 Provider 调用前，用现有 PostgreSQL 限流表原子保留 owner 和 requestId 的唯一尝试，过期由既有清理脚本处理。并发重放复用已完成的脱敏回执，或返回本次已尝试状态。外部等待期间没有打开数据库事务。
- 首次响应的 `decision` 包含服务端决策 ID、来源、模型、schema/prompt 版本和动作结果。已入队的动作带 `jobId` 与 `jobRevision`。客户端使用 POST 的 `requestId` 查询同 owner 的 GET 回执，再核对响应中的决策 ID。Web 同一浏览器标签页保留近期请求编号，撤权停止轮询并清除编号。
- 反馈只纳入同 owner、在目标窗前实际签发、目标窗已关闭且有独立结果的记录。B03/B05/B07 分别使用独立自评或独立二元测试，闭合评分可影响下一轮 AI 候选反馈；证据层不消费模型预测或解释。B09 使用独立 `decision` 与 `outcomeScore`（反馈数、拒绝、平均进展和负担），不把进展或负担伪装成 log-loss。撤权后旧结果只显示 `UNAVAILABLE`，不继续返回建议或评分，历史 trace 仍保留在服务端。
- 无可信引擎、证据不足、无相关任务或 Provider 失败时可产生安全的无动作回执。旧 Provider 响应缺 `actions` 时仍可执行原有合法命令。B08X 的生产后验尚不可用，既有 B08 路径继续用 `posteriorSupported:false`。本次研究授权下的普通追问沿用规则门禁。

G2 已用受控 Provider 和真实临时 PostgreSQL 验证早期两条领域链；本轮补全六类 typed handler，并通过真实 Windows launcher 的 HTTP→Worker→Rust 链验证 B09、反馈、撤权和重启。受控 Provider 只替代测试所拥有子进程的固定 OpenAI 请求，不构成真实外部 Provider 或模型效度验收。路径与证据见 [运行时路径](RUNTIME_PATHS.md)、[Codex 交接](../engineering/PHASE3_CODEX_HANDOFF.md)和 [Kimi 交付报告](../engineering/AI_NATIVE_PHASE3_KIMI_REPORT.md)。
