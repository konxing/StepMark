# StepMark Phase 3 Codex 交接

日期 2026-12-02。初始工作树为干净的 `main...origin/main`，HEAD 为 `c983a923e248fb620240afc6ca62e05b4cec54c9`。本轮首次落盘文件为本交接。开发与验证在当前 Windows 工作树进行。应接续请求，收尾作本地 Git 提交。

| 阶段 | 原任务映射 | 状态 | 当前边界 |
|---|---|---|---|
| G0 | A0 | PASS | 基线、千问产物和证据身份已核对 |
| G1 | A1、A2 路径部分 | PASS | 生产 Worker、C17 runtime、Windows 路径和定向隔离库回归 |
| G2a | A5a 基础 | PASS | 公开契约、严格动作解析、能力目录及门禁已供真实助手使用 |
| G2b | A5a 实链 | PASS | 两领域真实 route、Worker/Rust、fenced DB、owner 读取与闭合反馈 |
| G3 | A5b B03 | PASS | 2026-12-03 接续，真实 Rust 锁定预测、独立标签评分、持久化与 owner 读取通过 |
| 后续 | A2–A4、A5b 其余模型、A6/A7 | NOT_STARTED | 留给 Kimi 完成剩余工程、应用接入和验收 |

## G0 基线

- 已完整读取 `StepMark_V3.6.1_Codex_First_Task.md` 与后续提供的 `StepMark_V3.6.1_Kimi_Continuation_Task.md`。接续书用于核对交接。指定原版 `StepMark_V3.6_Kimi_K3.1_Pro_Phase3_Task_A.md` 未在附件或搜索到的本地目录中出现，原书条款仍待核对。
- 核对 [千问交接与任务账本](../research/ai-native-v3/phase3/HANDOFF.md)、[模型契约](../research/ai-native-v3/phase3/MODEL_CONTRACTS.md)、[清单](../research/ai-native-v3/phase3/MODEL_MANIFEST.json)、[路径审计](../research/ai-native-v3/phase3/PATH_AUDIT.md)、[完成审计](../validation/ai-native-v3/phase3/COMPLETION_AUDIT.md)、[架构入口](../architecture/README.md)及其升级、原生、数据流章节、[既有应用集成报告](AI_NATIVE_INTEGRATION_REPORT.md)。
- 对四个 Rust 模型、后验来源门禁、Node/Python 路径 helper 和模型清单执行 SHA-256 核对，8 项匹配 [千问哈希清单](../research/ai-native-v3/phase3/checksums.sha256)。四种模式 `hierarchical`、`context`、`learning`、`intervention` 已有原生实现，产品注册及应用 handler 仍待接入。B06X/B10X 延期，B08X 只有合成后验来源契约。保留 B07 单用户少样本无法稳定识别五个参数的负结果。
- 历史 Rust 73/73、独立 Python 70/70、Core 264/264、CLI 16 项契约/63 次执行取自千问报告。G0 只读核对，命令 `git status --short --branch`、`git rev-parse HEAD` 和八项 `Get-FileHash -Algorithm SHA256` 均退出 0。本轮尚无构建或运行测试。
- G0 无接口、配置或迁移变化。G1 从 `PATH_AUDIT.md` 的 9–13 项和两个生产 runtime 入手。千问科研源码、夹具和历史报告保持只读。

## G1 Windows 运行时路径

- 新增 `packages/core/node/runtime-paths.mjs` 及 Node-only 包导出。公共入口为 `resolveRuntimePaths`、`resolveHabitFitManifest`、`resolveResearchEngine` 和 `resolveManifestSibling`。生产 Worker 从模块锚点加载配置、注入 Rust runner，C17 runtime 与 CLI 共用路径入口。安装清单字段、优先级和显式 TS 回滚见 [运行时契约](../architecture/RUNTIME_PATHS.md)。
- 修改 `packages/core/scripts/build-habit-fit-c.mjs`，使用源码根相对参数和同目录二进制文件名，支持历史绝对文件名清单继续使用。源部署配置 `RESEARCH_NATIVE_SHA256`，安装配置可从批准的清单读取 pin；生产运行拒绝无 pin、错误哈希及协议/版本不匹配。既有应用数据、模型数学、协议 1/schema 2 和数据库 schema 无变化。
- 修改 `apps/web/scripts/with-isolated-postgres.mjs`，先连接两条 URL 验证实际回环地址、动态端口、数据库和临时集群数据目录，然后才迁移与播种。PostgreSQL 17.11 已执行 G1 CLI 4/4。新增 `apps/web/test/runtime-paths.test.ts` 3/3，包含带空格、中文、非根 cwd 的单一安装布局内真实 C17/Rust `describe`、错误 hash、非法/缺失路径。Web typecheck 退出 0。C17/Rust 独立构建均退出 0；未复跑科研、基准或全套测试。
- HEAD 同 G0。工作树新增上述路径模块、测试、运行时文档及 [唯一测试账本](../validation/phase3-codex/ledger.json) 和日志；修改 `packages/core/package.json`、C17 构建脚本、`habit-fit-runtime.ts`、Worker、隔离测试工具与 Windows 说明。正式 Windows 安装打包及旧研究适配器测试中“引擎仅五模型”的历史假设留待 Kimi 在最终集成时按千问契约处理。
- G2a 从现有助手 Provider 单次调用、`research-job-definitions.ts`、既有授权、双维习惯与能力测量入口继续。此刻助手功能与现有配置行为仍可用。

## G2a 认知编排基础

- 新增 `apps/web/src/server/assistant-decision.ts` 的 `DecisionRequest`、`DecisionReceipt`、`parseProposedDecision` 与 `assessResearchActions`。原 `assistant-provider.ts` 发布兼容的 `DecisionProposal`，可在原有一次 API 调用中附带严格解析的研究、追问和不行动提案，保留原有记录、目标、试算和建议字段。
- 扩展 `research-job-definitions.ts`、`research-capabilities.ts`、`research-runner.ts` 和 `native-research-outcome.ts`。能力目录从已注册 Worker job、执行状态及可信 describe 的精确模型/mode/stages/version 交集生成。新 Rust 研究模型仍未暴露。新增 `native/research-runtime.ts` 供 Worker 和助手共享可信 Rust 配置，能力快照仅含引擎信息，按文件身份与 pin 缓存至多一分钟。
- 新增 `assistant-decision.test.ts`，扩展既有模块边界检查。G2a 定向契约与边界 14/14，Web typecheck 退出 0，见 [唯一测试账本](../validation/phase3-codex/ledger.json)。两次 Provider 请求均使用受控 fetch 替身。源码和锁文件无数据库迁移或依赖更新。
- G2a 初次交付时为可独立验证的公开接口。G2b 随后将其接入正常 `/api/v1/assistant`；未获得本次研究授权的客户端继续使用原流程。

## G2b 实链接线与修正记录

- `/api/v1/assistant` 已接入本次 `consentToResearch:true` 授权、真实队列与 owner 回执。已将运行时能力检查、证据摘要、确定性执行与旧命令事务衔接。
- 初次隔离库 43/45。双领域夹具的二阶段能力记录缺结果引句，触发原数据库约束。另一项既有测试发现持久授权重新同意的时间戳语义变化。保留原测试和约束，调整夹具以及本次研究撤权判定。初次 typecheck 的 JSON receipt 类型问题已修复，详细日志见账本。
- 最终隔离库 3/3，定向旧兼容与严格动作 2/2，最终 Web typecheck 退出 0。两领域由受控 Provider 选择。真实生产 Worker 执行 Rust，队列表记录精确 request/response hash、协议 1/schema 2 和匹配的租约修订。合成历史预测由真实结算服务关闭，随后相同证据上下文获得新反馈摘要并改变提案。取消、去重、重放、跨 owner 读取拒绝、错误 pin 和待重试状态已实测。
- 新增 `assistant-decision-application.ts`、`research/assistant-research-authorization.ts`、`assistant-decision-postgres.test.ts`、[认知与决策契约](../architecture/AI_CORE.md)。修改助手 POST/GET、`assistant-execute.ts`、授权 PUT、`security.ts`、`model-fit-queue.ts`、`research-job-input.ts`、`research-runner.ts`、Rust adapter、现有预测诊断与双领域 repository/service。复用 G2a 的 Provider、能力与 policy 模块。
- 公开接入点包括原助手 POST 可选布尔 `consentToResearch`、响应 `decision`、同一 GET 可选 `requestId` 回执和 `enqueueAbilityResearchJob` 的真实入队结果。沿用已有 `AssistantAction.result` 与 `ModelFitJob.inputPayload`，无数据库迁移。该功能由请求显式启用，旧客户端即刻可继续使用。
- HEAD 仍为 `c983a923e248fb620240afc6ca62e05b4cec54c9`。代码和新增文档、日志留在本地。全量生产构建、真实网络 Provider smoke、浏览器、安装包和科学效度仍待 Kimi。隔离库仅用于合成工程验证，运行结束后停止并清理。

## Kimi 接手入口

- 先核对本地 diff 与未跟踪文件。证据及重跑边界见 [测试账本](../validation/phase3-codex/ledger.json)。G2b 已验收真实 route handler 与本机 Worker，可从该接线做后续完整 HTTP/浏览器流程。
- 如需复验，使用受信源码离线构建的 Rust 产物并配置 `RESEARCH_NATIVE_BINARY`、`RESEARCH_NATIVE_SHA256`，按账本使用 `with-isolated-postgres.mjs` 运行受影响的文件。真实 API smoke 可沿用正常助手入口与上述一次性研究授权。
- 同一 Windows 用户可以复用系统临时目录下的 `stepmark-phase3-codex-mx6901pd`。Rust 为该目录的 `cargo/release/stepmark-research-engine.exe`，C17 二进制和清单在该目录根。收尾时已再次确认两二进制哈希与 G1 账本一致。复制到其他机器或身份变化时，重新确认实际受信构建。
- B05/B07/B09 从已有千问契约、应用注册表、repository、runner 和 owner projection 开始继续。历史独立科研结果和 B07 识别性负结果可直接引用。B08X 后验和真实答案似然仍缺，B06X/B10X 继续按原门槛延期。

## G3 接续进度

- 2026-12-03 按用户“继续”接入 B03。HEAD 与 G2b 一致，接续前 48 个工作树条目与清单匹配。确认上轮受信 Rust 二进制仍为账本所记 SHA-256，复用该产物。
- 已实现 `POST /api/v1/quant/habits/[id]/fit/hierarchical` 的 forecast/score，现有 fit GET 的 owner 投影、同一队列分派与封存、已审批校准与显式相邻转移、自评窗关闭后的独立标签读取。Web typecheck 初次通过，隔离库实测仍待完成。
- 注册、适配器和依赖边界 14/14。初次隔离运行的合成夹具引用了错误变量名，3 项均在准备数据时失败。已保留原始日志和源码、夹具身份，修正夹具后定向复验。
- 修正后 G3 隔离库 3/3。实际生产 Worker CLI、真实 Rust select/predict 和 fenced DB 已验证。score 阶段通过同一 Worker 实现与原生适配器消费真实封存分布，用隔离夹具时钟推进证明标签只在未来窗口关闭后可用。另验证了缺校准、跨 owner、重复主题、转移修订、低样本、负迁移和事后标签更正。原生 trace、锁及引擎身份错误的定向检查 1/1，最终 Web typecheck 退出 0。
- 新增 B03 的 application/input/repository/service/result 模块和专用 POST，原 fit GET 增加 owner 研究投影。更新共享队列、注册、runner、B02 证据读取的可选时间窗与原生锁传输。沿用 `ModelFitJob.inputPayload/result`、`ModelVersion.config` 与习惯的已审核构念关联，无 schema 或迁移变化。实际源文件与公共接口见 [数据流](../architecture/DATA_FLOW.md)和下方工作树清单。
- B03 仍需显式授权与审批数据。生产有效校准、获批主题标注和真实科学效度尚未提供。B03 专用接口不消费 LLM 推测的转移或标签。真实网络 Provider、完整生产构建及多端验收仍是后续范围。更改研究引擎时，校验新的二进制并重新签发新研究预测，历史预测绑定原引擎身份。

- 共享队列、原生 adapter 与 owner 读取变更后，受影响的 G2b 两领域流程回归 1/1。产物身份、命令、退出码与初次失败见账本。

## 收尾文件清单

`M` 为原有文件修改，`?` 为提交前的新增文件。提交前隔离 PostgreSQL 进程余量为 0。

```text
M apps/web/scripts/run-model-fit-jobs.ts
M apps/web/scripts/with-isolated-postgres.mjs
M apps/web/src/app/api/v1/assistant/route.ts
M apps/web/src/app/api/v1/quant/habits/[id]/fit/route.ts
M apps/web/src/app/api/v1/quant/model-ai-consent/route.ts
M apps/web/src/server/ability-research-service.ts
M apps/web/src/server/assistant-execute.ts
M apps/web/src/server/assistant-provider.ts
M apps/web/src/server/habit-prediction-diagnostics.ts
M apps/web/src/server/model-engines.ts
M apps/web/src/server/model-fit-queue.ts
M apps/web/src/server/native/habit-fit-runtime.ts
M apps/web/src/server/native/rust-research-adapter.ts
M apps/web/src/server/research/ability-research-repository.ts
M apps/web/src/server/research/dual-habit-research-repository.ts
M apps/web/src/server/research/dual-habit-research-service.ts
M apps/web/src/server/research/native-research-outcome.ts
M apps/web/src/server/research/research-capabilities.ts
M apps/web/src/server/research/research-job-definitions.ts
M apps/web/src/server/research/research-job-input.ts
M apps/web/src/server/research/research-runner.ts
M apps/web/src/server/security.ts
M apps/web/test/model-engines.test.ts
M apps/web/test/module-boundaries.test.mjs
M apps/web/test/rust-research-adapter.test.ts
M deploy/windows/README.md
M docs/architecture/DATA_FLOW.md
M docs/architecture/MODEL_UPGRADE.md
M docs/architecture/NATIVE_COMPUTE.md
M docs/architecture/README.md
M packages/core/package.json
M packages/core/scripts/build-habit-fit-c.mjs
? apps/web/src/app/api/v1/quant/habits/[id]/fit/hierarchical/route.ts
? apps/web/src/server/assistant-decision-application.ts
? apps/web/src/server/assistant-decision.ts
? apps/web/src/server/native/exact-research-lock.ts
? apps/web/src/server/native/research-runtime.ts
? apps/web/src/server/research/assistant-research-authorization.ts
? apps/web/src/server/research/hierarchical-habit-application.ts
? apps/web/src/server/research/hierarchical-habit-input.ts
? apps/web/src/server/research/hierarchical-habit-repository.ts
? apps/web/src/server/research/hierarchical-habit-result.ts
? apps/web/src/server/research/hierarchical-habit-service.ts
? apps/web/test/assistant-decision-postgres.test.ts
? apps/web/test/assistant-decision.test.ts
? apps/web/test/hierarchical-habit-postgres.test.ts
? apps/web/test/runtime-paths.test.ts
? docs/architecture/AI_CORE.md
? docs/architecture/RUNTIME_PATHS.md
? docs/engineering/PHASE3_CODEX_HANDOFF.md
? docs/validation/phase3-codex/G1-c17-build.log
? docs/validation/phase3-codex/G1-runtime-paths.log
? docs/validation/phase3-codex/G1-rust-build.log
? docs/validation/phase3-codex/G1-worker-cli.log
? docs/validation/phase3-codex/G2a-contracts.log
? docs/validation/phase3-codex/G2a-types.log
? docs/validation/phase3-codex/G2b-isolated-initial.log
? docs/validation/phase3-codex/G2b-isolated.log
? docs/validation/phase3-codex/G2b-targeted-regressions.log
? docs/validation/phase3-codex/G2b-types-initial.log
? docs/validation/phase3-codex/G2b-types.log
? docs/validation/phase3-codex/G3-exact-lock-rejection.log
? docs/validation/phase3-codex/G3-isolated-initial.log
? docs/validation/phase3-codex/G3-isolated.log
? docs/validation/phase3-codex/G3-registry-boundaries.log
? docs/validation/phase3-codex/G3-shared-path-regression.log
? docs/validation/phase3-codex/G3-types-initial.log
? docs/validation/phase3-codex/G3-types.log
? docs/validation/phase3-codex/ledger.json
? packages/core/node/runtime-paths.mjs
```
