# AI 原生 V2 执行进度

基线：`main` @ `7745c66`（2026-11-29）。本轮不连接数据库、不执行迁移/seed/集成测试。
所有结果均为本机离线实测；未标记已验收的项不得视为生产就绪。

## Task T00 重基线

- 状态：TESTED_OFFLINE
- 变更：无代码；读取设计书 V2.0 与第 1.1 节，核对工作区干净、HEAD 与设计书基线一致。
- 实际运行：
  - `npm test`（core）→ 212 pass / 0 fail（改动前基线 208 pass）
  - `npx tsx --tsconfig tsconfig.json --test test/{model-fit-queue,habit-model-fit,habit-model-fit-ai,habit-model-fit-persistence,quant-habit-observation-source,quant-habit-observation-loader}.test.ts` → 36 pass / 0 fail（改动前）
  - `npx tsc -p apps/web/tsconfig.json --noEmit` → 通过
- 未验证：真实数据库、真实用户数据、真实 AI 调用。
- 回滚：无变更。
- 下一任务：T01。

## Task T01 能力研究留出泄漏与校准门禁

- 状态：TESTED_OFFLINE
- 变更：
  - `packages/core/src/research-ability-parameters.ts`：q 只在训练期内用 expanding prequential 内验证选择并锁定；外部未来窗口（≥8 日）只评分一次；结果新增 `selectedQ`、`selectionMethod`、`innerValidationDays`；总日数不足 16 天或无独立未来窗口返回 INCONCLUSIVE。
  - `apps/web/src/server/ability-research-service.ts`：新增 `parseTaskCalibration`（校准版本 + 与 `Task.rubricVersion` 一致 + 生效日期）；仅采用最大单一校准组，`calibrated` 只在单一已验证组时为 true；缺失校准/生效前/异尺度行排除并计数；输出不含 theta。
- 实际运行：
  - `npx tsx --tsconfig packages/core/tsconfig.json --test packages/core/test/research-ability-parameters.test.ts packages/core/test/personal-parameters.test.ts` → 14 pass / 0 fail
  - `npx tsx --tsconfig tsconfig.json --test test/ability-research-service.test.ts`（web）→ 5 pass / 0 fail
- 数学与真实性：选择集与评分集分离；A13“改变外部未来标签不改变锁定候选”由测试覆盖。2026-11-29 旧 q 研究结果不得再宣称独立验证。
- 未验证：真实任务校准元数据不存在于当前数据，实际运行只会得到 `uncalibrated`；无真实效标。
- 回滚：还原两个文件即可；研究输出仅存于 job result。

## Task T02/T03 队列 fencing、合并、退避、配额与取消

- 状态：TESTED_OFFLINE
- 变更：
  - `prisma/schema.prisma` + 迁移 `20261129203000_model_fit_lease_fencing`：`ModelFitJobStatus.CANCELLED`、`leaseToken`、`notBefore`、`cancelRequestedAt`、`jobType`、`requestedRevision`、`consentScope`；索引 `(status,notBefore,priority,createdAt)`、`claimExpiresAt`。
  - `model-fit-queue.ts`：领取生成不可复用 `leaseToken`；按 `notBefore` 延迟；同习惯同日跨来源去重；每日配额改为延至次日 UTC；失败按 30s×2^n（上限 10min）退避，3 次后 FAILED；取消任务标记 CANCELLED；过期租约回收清空 token。
  - `habit-model-fit-service.ts` + `habit-model-fit-persistence.ts`：`runHabitModelFit` 接收 `FitJobFence`；参数写入事务内校验 jobId/leaseToken/attempt/到期/取消，参数、验证、审计与 job DONE 原子提交；旧租约抛 `JOB_LEASE_LOST`。
- 实际运行：
  - `test/model-fit-queue.test.ts` → 13 pass
  - `test/habit-model-fit.test.ts` → 22 pass（含 5 项租约/取消测试）
  - `test/habit-model-fit-persistence.test.ts` → 4 pass
- 数学与真实性：测试为内存 Mock，不代表 PostgreSQL 行锁/并发语义；`SELECT ... FOR UPDATE SKIP LOCKED` 与并发原子性仍待 T16 授权验收。
- 未验证：真实 DB 迁移与锁语义；多进程竞争；心跳续租（当前仅 10 分钟固定租约）。
- 回滚：不应用迁移；代码回滚两服务与队列文件。

## Task T04 fit 入口异步化与持续 AI 授权

- 状态：TESTED_OFFLINE
- 变更：
  - `api/v1/quant/habits/[id]/fit/route.ts`：POST 只校验、鉴权、限流并入队，返回 `202 {accepted,queued,jobId,status,consentScope}`；新增 GET 仅读 owner-scoped 最新 job，不调用 AI/不做拟合。
  - `api/v1/quant/model-ai-consent/route.ts`：GET/PUT 可撤销持续授权；撤销同时取消该用户未完成任务。
  - `User` 新增 `personalModelAiConsentAt/RevokedAt/Version`（迁移 `20261129210000_personal_model_ai_consent`）。
  - `personal-model-ai-consent.ts`：授权判定；`model-fit-queue.ts` 默认 runner 按 job 的 consentScope 决定是否调用 AI：`persistent` 执行时复查授权，`one_shot` 仅该 job，缺失则纯数学；`HABIT_MODEL_CODES` 只含本拟合器可评估模型。
  - `habit-model-fit-panel.tsx`：按钮入队并受限轮询状态；新增撤销式 AI 授权开关；明确“可离开页面”。
- 实际运行：
  - `test/habit-model-fit-route.test.mjs` → 1 pass（断言无 `runHabitModelFit`/AI 调用、202、守卫顺序）
  - `test/model-fit-queue.test.ts` → 13 pass（含 consentScope 传递）
  - `npx tsc -p apps/web/tsconfig.json --noEmit`、`npm run build` → 通过
- 未验证：浏览器交互未实测（未启动开发服务器）；真实 AI 授权调用未联网验证；撤销时已发出的 AI 请求无法撤回，仅拒绝其结果。
- 回滚：移除新路由与面板开关；不应用迁移。

## Task S1 提案审计一致性（并入 T03）

- 状态：TESTED_OFFLINE
- 变更：验证记录 `layers` 改为实际候选使用的层（AI 请求 priorLayer/evidenceWeight/fine 时重新计算并落库）；`ModelFitProposal.request` 保存 `requestedRates`、`filteredReasons`、`candidateModelStatus`（`requested_current|unsupported_not_executed`）、`attempt`、`inputHash`(sha256)；`outcome` 保存决策、实际采用状态与生效速率；`accepted` 仅表示结构/夹紧裁决。
- 实际运行：`test/habit-model-fit.test.ts` 22 pass（新增 3 项：实际层、未执行模型、attempt/hash/生效速率审计）。
- 未验证：无真实 AI 提案数据；`inputHash` 仅覆盖训练汇总、incumbent 与截止时间。
- 回滚：还原持久化与拟合服务。

## Task T05 Worker 生命周期与资源预算

- 状态：TESTED_OFFLINE
- 变更：
  - 新增 `model-fit-worker-config.ts`：`WORKER_ENABLED`、`JOB_CONCURRENCY(1..5)`、`COMPUTE_THREADS(≤max(1,N-1))`、`MAX_QUEUE_DEPTH`、`FIT_TIMEOUT_MS`、`MEMORY_BUDGET_MB`。
  - `model-fit-queue.ts`：队列背压（待处理达到上限不领取）、`shouldStop` 信号、单任务超时（超时结果丢弃并按失败退避；TS 无法强杀 CPU，隔离留待原生/线程引擎）。
  - `scripts/run-model-fit-jobs.ts`：读取配置、SIGINT/SIGTERM 停止领取、输出实际配置与汇总。
- 实际运行：`test/model-fit-queue.test.ts` 18 pass（含背压/停止/超时）；`test/model-fit-worker-config.test.ts` 2 pass；typecheck 通过。
- 未验证：真实 CPU 强杀、RSS 上限、Windows/Linux 服务启停；无真实负载测量。
- 回滚：删除配置文件并还原队列/脚本。

## Task T08 预测误差漂移语义与模型竞争接口

- 状态：TESTED_OFFLINE（部分）
- 变更：`enqueueHabitDriftChecks` 现在要求“有新证据”且“在用参数在 ≥8 个新留出日上的 ordinal log loss 比 last 基线高 ≥0.05 nats”；仅新反思不再视为漂移。评估器可注入，默认基于自评观测的预前预测且不消耗新留出窗口。
- 新增 `packages/core/src/model-competition.ts` 的 `comparePredictionCandidates`：只比较同一批已实现目标日、同一 5 级尺度且有有效概率的候选；权重仅来自固定网格（各候选 one-hot + 等权混合），要求累计留出损失严格低于 incumbent 才标记为改进；窗口/实际等级不一致、非法概率、<8 日、缺失 incumbent 均拒绝。权重学习与 Bayesian stacking 属后续阶段。
- `PersonalHabitFit.baselinePredictions`：拟合评估额外返回 last/median/mean/ewma/incumbent（AI 候选还含 math）在完全相同留出日上的逐日预测；`writeHabitFit` 在每个 `ModelValidationRun.metrics.competition` 写入同窗竞争裁决（candidate/math/last/incumbent，incumbent 为对照），仅作审计，不改变晋级决策。
- 实际运行：
  - `test/model-fit-queue.test.ts` 18 pass（漂移入队/不漂移不入队/仅在有新证据时评估）
  - `packages/core/test/model-competition.test.ts` 5 pass（同窗选择/不改进不宣称/窗口或尺度不一致/非法概率与不足天数/incumbent 缺失）
  - `packages/core/test/personal-baseline-predictions.test.ts` 1 pass（所有基线逐日预测与候选同日同实际等级）
  - `test/habit-model-fit-persistence.test.ts` 6 pass（含同窗竞争裁决落库）
- 未验证：真实数据的漂移误报率；0.05 nats 为预声明工程阈值，非心理学定律。竞争裁决尚未参与晋级门禁，也尚未学习真实权重。
- 回滚：还原 drift 函数；删除竞争模块、基线逐日预测与落库字段。

## Task T06 前向预测与 PredictionRecord（部分）

- 状态：TESTED_OFFLINE
- 变更：
  - `packages/core/src/habit-state-space.ts`：新增 `forecastHabitNextDay`，只用 `atMs ≤ nowMs` 的观测，目标为最后观测日的下一 UTC 日，返回归一化 5 级分布与期望等级；空历史返回 null，非法参数/时间抛 RangeError。
  - `PredictionRecord` 新表（迁移 `20261129213000_prediction_records`）：owner、subject、targetDefinition、modelCode、parameterVersion、inputRevision、predict→target 窗口、distribution、PENDING/SCORED、realizedLevel、ordinalLogLoss、outcomeEvidenceId。
  - `habit-model-fit-persistence.ts`：仅在实际应用参数时写入前向预测（采用后的参数、`inputRevision=fit.evidenceCount`）。
  - `prediction-record-service.ts`：窗口关闭后按用户自评等级结算（`-ln p`），不触碰未关闭窗口；非法分布跳过并计数。
  - fit GET 增加 owner-scoped 最近预测读取；worker 脚本先结算再处理队列。
  - 新增 `habit-prediction-diagnostics.ts`：按模型+参数版本聚合已结算预测的 ordinal log loss（PENDING 单列，不进入均值），≥8 个有效结算日才标记 `evaluable`；接入 fit GET 的 `diagnostics` 字段。可评估范围仅来自真实落库且已结算的记录，不虚构模型白名单。
  - 新增 `model-engines.ts` 统一注册 DTO：为 `QUANT_MODELS` 每个模型补 `role`（baseline/evidence/fitter/research）、`executable` 与预测目标；队列的可执行拟合器白名单改为由 `executableFitterCodes("habit")` 派生，新增模型缺角色会立即报错，避免白名单与实际部署漂移。
  - 新增 `habit-fit-engine.ts` 单一执行适配器：`prepareExecutableHabitFit` 只允许注册表内 `role=fitter && executable` 的习惯模型运行，baseline/research/未知代码抛 `MODEL_NOT_EXECUTABLE`；拟合服务、漂移评估与证据覆盖诊断全部改走 `prepareHabitModelFit`。
- 实际运行：
  - `packages/core/test/habit-forward-forecast.test.ts` 4 pass
  - `test/habit-model-fit-persistence.test.ts` 5 pass（含预测行字段测试）
  - `test/prediction-record.test.ts` 3 pass（结算/未来窗口/非法分布）
  - `test/habit-prediction-diagnostics.test.ts` 3 pass（分组均值/8 日门槛/空历史 null）
  - `test/model-engines.test.ts` 4 pass（唯一性/可执行白名单/baseline 与 research 不可执行/未知代码 null）
  - `test/habit-fit-engine.test.ts` 2 pass（唯一可执行适配器/拒绝 baseline、research 与未知模型）
  - typecheck 通过
- 未验证：真实数据库写入；预测覆盖率与校准（无真实用户样本）；baseline 仍由核心拟合内部评估，尚未作为独立适配器暴露。
- 回滚：不应用迁移；删除预测写入/结算/诊断/注册表/适配器即可。

## Task T07 证据缺口评分与聊天追问门禁

- 状态：TESTED_OFFLINE（聊天门禁部分）
- 变更：
  - `packages/core/src/evidence-gap.ts` 新增确定性 `scoreEvidenceGap`：覆盖度、可比样本、冲突、未知率、相关性加权，冷却期与低相关性抑制提问；不是信息增益计算。
  - `apps/web/src/server/assistant-follow-up-gate.ts` 新增后端追问门禁：可选追问每日最多 1 次，且必须存在可计数的持久回执；敏感凭据、与回复重复、过短、用户明确拒绝均拒绝；`chat`/`clarify` 意图不再追问。
  - `AssistantAction.followUpAsked`（迁移 `20261129220000_assistant_follow_up_flag`，默认 false + 索引）：追问被采纳时只更新本次请求的回执，不写入负性证据。
  - `api/v1/assistant/route.ts`：`followUp` 输出改为门禁结果；`hasDurableAssistantReceipt` 精确复刻 `executeAssistantCommand` 的回执落库条件（write 意图恒有回执；`chat`/`clarify` 与无写入的 `check_progress` 无回执，因此不提问）。
  - `readHabitEvidenceCoverage` 读取最近一次已采纳追问时间，以 24h 冷却写入缺口评分；冷却只抑制提问，不改变分数或伪造证据。
  - 证据率改为真实测量而非显式 0：`pairedSourceConflict` 只在同一天自评与聊天编码都存在时比较（相差 ≥2 级记为冲突，返回 pairs/conflicts/ratio）；未知率来自 `HabitEvent.outcomeState = UNKNOWN` 计数；两者与分母一并写入覆盖报告 `evidenceRates`。
  - 启动/执行分维已核实：契约、接口、越权校验与 UI 均已有独立的 `executionLevel` 字段，与 `initiationLevel` 分开存取；本轮未把执行维度送入习惯拟合（留给 M1 研究阶段）。
  - COM-B 五维来源假设：`packages/contracts` 新增 `comBHypothesesSchema`（capability/opportunity/motivation/automaticity/context × supports/hinders/unknown × self_report/chat_coded/objective，允许并存与未知）；核心 `deriveComBFeatures` 仅在同向证据一致时给出 0/1，未知不记零、冲突保留 null，且不产出总分或等级；新增 `GET/PUT /api/v1/habits/[id]/com-b` 与 `HabitComBHypothesis` 表（迁移 `20261129230000_habit_com_b_hypotheses`，含 `quote` 审计列，未执行），写入/读取均校验 habit 所有权。
  - AI 抽取已接入：`recordGrowthEvidence` 授权下，助手提示要求 0-3 条 COM-B 假设并给出来源原文片段；`groundedComBHypotheses` 只保留逐字出现在当前消息中的 quote（敏感/明确拒绝/重复/超量丢弃）；通过校验的假设在同一执行事务内落到被锚定的习惯上。
- 实际运行：
  - `packages/core/test/evidence-gap.test.ts` 4 pass
  - `packages/core/test/com-b.test.ts` 4 pass（一致/冲突/未知/无总分）
  - `test/assistant-follow-up-gate.test.ts` 7 pass（每日一次/敏感/重复/拒绝/无回执/意图/回执判定）
  - `test/habit-evidence-coverage.test.ts` 5 pass（含冷却中/冷却过期/真实未知率）
  - `test/quant-habit-observation-source.test.ts` 3 pass（含同源分离与同日跨源冲突）
  - `test/com-b-contracts.test.ts` 2 pass；`test/habit-com-b.test.ts` 3 pass（并存/未知/越权/冲突读取/quote 落地）
  - `test/com-b-grounding.test.ts` 3 pass（逐字接地/敏感与拒绝/去重与超量）
  - `test/habit-model-fit-route.test.mjs` 1 pass；typecheck、Prisma validate 通过
- 未验证/未完成：真实 AI 提供商尚未调用验证抽取质量；启动/执行分维未进入拟合；拒绝语义目前只抑制追问与 COM-B 写入，不阻止用户原文中明确拒绝的话被其他习惯字段解析（依赖既有 grounded 引文校验）；真实浏览器交互未实测。
- 回滚：不应用迁移；删除门禁模块与路由引用，恢复原 `followUp` 直出。

## Task T06/T07 追加：历史反馈与证据覆盖诊断

- 状态：TESTED_OFFLINE
- 变更：
  - 拟合服务读取最近 3 个已关闭验证窗口的聚合指标（decision/reason/two losses），作为可选 feedback 传给 AI 适配；不含当轮留出标签、原始文本或预测数组。
  - `proposeHabitModelAdaptation` 仅在提供 feedback 时把它加入请求；队列默认适配器转发。
  - 新增 `GET /api/v1/quant/habits/[id]/coverage` 与 `readHabitEvidenceCoverage`：owner-scoped、只读证据，返回覆盖度/可比评分/缺口评分与原因；证据不足返回 `insufficient_or_unidentifiable_evidence`，不伪造分数、不提问。
- 实际运行：`test/habit-model-fit.test.ts` + `test/habit-model-fit-ai.test.ts` 26 pass（含 feedback 内容与泄漏断言）；`test/habit-evidence-coverage.test.ts` 3 pass；typecheck 通过。
- 未验证：真实 AI 是否利用历史反馈改善策略（无真实调用/样本）；缺口评分尚未接入聊天提问与持久化冷却；冲突/未知率目前显式传 0，不冒充估计值。
- 回滚：移除 feedback 参数与 coverage 路由即可。

## Task T10/T11 无 DB 拟合热点基准（部分）

- 状态：TESTED_OFFLINE（部分）
- 变更：
  - 新增 `packages/core/scripts/benchmark-stats.mjs`（最近秩分位数、延迟汇总）与 `benchmark-stats.test.mjs`（TDD：先失败后通过）。
  - 新增 `packages/core/scripts/benchmark-habit-state-fit.mjs`：固定合成观测（12/50/100/500 条，每天 1 条，显式转移覆盖 reinforcement/decline/recovery），粗网格与细网格各预热 5 次后重复 30 次，另测单次状态同化（`assimilateHabitRating`）；校验首末次拟合参数一致（确定性），输出 `docs/validation/evidence/habit-state-fit-benchmark.json`。
  - `packages/core/package.json` 增加 `bench:habit-fit`，并把统计测试并入 core 测试命令。
- 实际运行：`npx tsx packages/core/scripts/benchmark-habit-state-fit.mjs`（初测约 8 分 50 秒；TS 热点优化后复跑约 3 分 04 秒；结果 JSON 已刷新）。
- 实测环境（随结果落盘）：Node v24.14.1；Windows 10.0.26300；x64；AMD Ryzen 7 8845HS；16 逻辑 CPU。合成基准仅用于引擎预算，不代表用户数据验证。
- 实测结果（P95，重复 30 次，均确定性一致；括号内为优化前基线）：

| 观测数 |     粗网格 P95 |      细网格 P95 | 单次状态同化 P95 |
| -----: | -------------: | --------------: | ---------------: |
|     12 |    17 ms（55） |    91 ms（252） |  <1 ms（取整 0） |
|     50 |   62 ms（167） |  366 ms（1010） |            <1 ms |
|    100 |  129 ms（328） |  733 ms（1963） |            <1 ms |
|    500 | 586 ms（1625） | 3481 ms（9760） |            <1 ms |

- TS 热点优化（本轮）：`stepHabitState` 此前每次调用重建 81 点网格并重算 81 个 GRM 对数似然，而这两者在一个拟合内只依赖固定形状参数。现增加模块级网格缓存（按 `hMin/hMax` 键控）与每等级 log-likelihood 缓存（按 `hMin/hMax/discrimination/thresholds` 键控，上限 16 组），表达式与运算顺序不变。等价性由 `packages/core/test/habit-fit-path-equivalence.test.ts` 固定（500 条粗/细网格参数与后验标准差，容差 1e-12）；C 对照复跑仍满足 1e-9 等价。全部工况 P95 约降 61%–69%（约 3 倍提速）。
- 同时修复：基准脚本默认输出路径原按 `process.cwd()` 解析，`npm run`（workspace cwd）会把证据写到 `packages/core/docs/...`；现改为按脚本位置解析到仓库根 `docs/validation/evidence/`，显式 `--output` 仍相对 cwd。
- 判定：单次轻量状态计算远低于 §7.3 的 10 ms P95 预算；整次网格拟合细网格 500 条 P95 已从 ≈9.8 s 降到 ≈3.5 s，但仍在秒级，仍必须放在独立 Worker 进程调用。§7.3 的原生迁移门槛要求同精度 P95 至少降低 25% 且安全/构建无不可接受退化；原生对照见下节（C 已实现并与 TS 等价）；迁移决定仍未作出。
- 未验证：Rust 对照（无工具链）、线程预算与内存、IPC/端到端成本、真实 DB 负载与并发；数字仅对上述机器成立。
- 回滚：删除两个脚本与证据 JSON、撤销 `bench:habit-fit` 与测试命令变更即可。

## Task T11 TS vs C 引擎对照（部分）

- 状态：TESTED_OFFLINE（性能门槛通过；安全/构建/集成未完成）
- 变更：最初新增单文件、静态内存、无网络/DB 的 C 参考实现 `packages/core/native/habit_state_fit.c` 与对照脚本 [compare-habit-fit-c.mjs](file:///E:/StepMark/packages/core/scripts/compare-habit-fit-c.mjs)。该旧单文件随后已由公共头文件、数值实现、严格协议、运行时和 CLI 的拆分实现取代并删除；下方 T11 数值是历史单文件对照，不能代表当前二进制。当前版本化构建、JSON Lines CLI、等价性与性能见 `packages/core/native/include/stepmark_habit_fit.h`、`packages/core/native/main.c` 和 `packages/core/scripts/build-habit-fit-c.mjs`；Worker/IPC 集成另行验收。
- 实际运行：`npx tsx packages/core/scripts/compare-habit-fit-c.mjs` → 等价通过；报告落盘 [habit-fit-engine-comparison.json](file:///E:/StepMark/docs/validation/evidence/habit-fit-engine-comparison.json)。
- 等价性：参数最大绝对差 4.44e-15，后验标准差最大绝对差 4.12e-15；8 个工况全部通过；编译 `gcc 14.2.0 -std=c11 -O2 -Wall -Wextra -Werror` 无警告。
- 实测 P95（本机 Ryzen 7 8845HS / Win10.0.26300 / Node v24.14.1；合成输入；TS 已含本轮网格/GRM 缓存优化）：

| 工况       | TS P50/P95 (ms) | C P50/P95 (ms) | P95 降幅 |
| ---------- | --------------: | -------------: | -------: |
| coarse@12  |         14 / 18 |          6 / 7 |    61.1% |
| fine@12    |         84 / 90 |        37 / 38 |    57.8% |
| coarse@50  |         57 / 63 |        26 / 28 |    55.6% |
| fine@50    |       339 / 357 |      159 / 170 |    52.4% |
| coarse@100 |       115 / 118 |        53 / 56 |    52.5% |
| fine@100   |       698 / 715 |      316 / 320 |    55.2% |
| coarse@500 |       562 / 578 |      277 / 290 |    49.8% |
| fine@500   |     3410 / 3479 |    1672 / 1740 |    50.0% |

- 对 §7.3 的门槛判定：性能门槛（同精度 P95 至少 -25%）在本机全部工况仍通过（现降幅 49.8%–61.1%；此前 TS 未优化时为 82.8%–85.2%）。但安全门槛未完成（MSYS2 工具链缺少 UBSan 运行库，`-fsanitize=undefined` 构建不可用），只做了 `-fstack-protector-strong`、边界固定与 `-Werror` 静态检查；构建可复现仅覆盖 Windows/MSYS2，Linux 未验证；未接入 Worker 子进程协议、未测 IPC/序列化与内存上限。因此**不做语言迁移决定**，继续保留 TS 在线路径。
- 未验证/阻塞：Rust 工具链不存在（`cargo` 未安装），无法完成 Rust 对照；真实用户分布与并发负载未测；C 参考实现未纳入生产代码或发布构建。
- 回滚：删除 C 文件、对照脚本与报告，撤销 npm 脚本即可。

## T05 拟合资源实测（部分）

- 状态：TESTED_OFFLINE（纯计算资源；服务启停未测）
- 变更：新增 [measure-habit-fit-resources.mjs](file:///E:/StepMark/packages/core/scripts/measure-habit-fit-resources.mjs)（`npm run measure:habit-fit-resources`），对 500 条观测的粗/细网格各重复 3 次，记录 RSS、堆、外部内存、单次阻塞时长与 CPU 时间。
- 实际运行：`npx tsx packages/core/scripts/measure-habit-fit-resources.mjs` → 结果 [habit-fit-resource.json](file:///E:/StepMark/docs/validation/evidence/habit-fit-resource.json)（TS 缓存优化后已刷新）。
- 实测（本机 Ryzen 7 8845HS / Win10.0.26300 / Node v24.14.1）：进程峰值 RSS 138 MB；首次到末次 RSS 增长 54 MB（堆增长 12 MB；单次运行、分配器高水位波动，不据此断言泄漏，也不与优化前 104 MB 直接比较为回归）；单次最长阻塞 3482 ms（细网格 500 条，优化前 10136 ms）；6 次拟合 CPU 用户态 12.19 s、系统态 0.27 s（优化前 35.19 s / 0.25 s）。
- 结论：细网格 500 条单次拟合仍会阻塞所在事件循环约 3.5 s，**必须保持在独立 Worker 进程**（现有 `fit:jobs` 即独立进程）；进程内直接调用不可用于在线请求。RSS 上限、Windows/Linux 服务启停与故障重启仍未验证。
- 回滚：删除脚本、JSON 证据与 npm 脚本即可。

## T00/T10 既有研究脚本离线复跑（部分）

- 变更：执行 `npm run test:scripts --workspace @stepmark/core`（= `node --test scripts/*.test.mjs`）→ 31/31 pass；覆盖原始题库结构审计、研究目录权利状态、模型对照报告、自动性预测比较、缺失界限等既有脚本。
- 发现并修复：`audit-original-forms.test.mjs` 在 Windows 工作区失败（`ORIGINAL_PUBLISHED_BANK_LOCK_DRIFT`）。定位为 **CRLF 检出导致的行尾漂移，内容未变**：Git blob SHA1（LF）与锁定值一致，但脚本按原始文本哈希。现 `gitBlobSha1` 与 SHA256 校验统一按 LF 归一化，并新增回归测试（LF/CRLF 返回同一锁值，内容修改仍报 `LOCK_DRIFT`）。
- 同时把两个脚本测试改为基于 `import.meta.url` 的路径，保证从任意 cwd 运行结果一致（此前仅能“从仓库根跑”）。
- 重要发现：`build-model-comparison.mjs` 重新生成的是较窄的四项汇总（GRM、状态空间、半衰期、滞后），**与已提交的人工汇总结论报告不是同一份内容**；直接按默认路径运行会覆盖含额外研究与叙述的报告。已增加 `REPORT_OVERWRITE_BLOCKED` 保护（内容不同必须显式 `--force`），并新增回归测试（先失败后通过，31/31）。
- 未验证：脚本所依赖的真实数据集/许可仍未提供；本次仅证明脚本与报告生成逻辑可离线复跑，不产生新的科研结论。
- 回滚：还原测试路径与哈希归一化改动，删除新增回归测试。

## Task T09 多端兼容与后台解耦（部分）

- 状态：TESTED_OFFLINE（部分）
- 变更：新增 `test/assistant-multi-client-compat.test.mjs` 静态回归：确认助手 API 仍接受小程序发送的全部字段、GET 仍返回 `{configured,userId}`、POST 仍保留 `reply/change/progress/workEvidenceAdded/goal/followUp`；确认助手路由与执行器不导入 worker/拟合器/提案器，后台 Worker 停止或故障不会阻断聊天（最多入队一次复核）。
- 实际运行：全量离线 Web 套件（45 个测试文件，排除 10 个 import `src/server/db` 且需要 `DATABASE_URL` 的集成测试）→ 218 pass / 0 fail（含兼容/解耦、回滚与全局晋级守卫静态断言）。
- 未验证：桌面交换路由（需 DB）与真机/桌面 UI 仍需产品决策与设备环境；启停服务联动未在 Windows/Linux 服务环境验证。本轮补充桌面 PKCE 纯逻辑离线测试 4 项（一次性码绑定 verifier/redirect/窗口、篡改拒绝、会话哈希不可由 nonce 冒充）。
- 回滚：删除该静态测试即可。

## §1.1 审计发现验收对照（本轮）

| 发现                      | 状态                     | 代码/测试证据                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | 仍缺                                                                                                             |
| ------------------------- | ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| S0 能力研究留出泄漏       | 已修复                   | 内验证选 q 后锁定、外部未来窗口只评分一次：[research-ability-parameters.ts:23](file:///E:/StepMark/packages/core/src/research-ability-parameters.ts#L23)、[:70](file:///E:/StepMark/packages/core/src/research-ability-parameters.ts#L70)；`research-ability-parameters.test.ts`、`ability-research-service.test.ts` 通过                                                                                                                                                                                                                                                                                                                                                                    | 真实校准数据仍缺，实际输出恒 `uncalibrated`                                                                      |
| S0 能力测量校准语义       | 已修复                   | 仅同一 task+calibrationVersion、生效日期后的证据进入同一组，混合量表不标 theta：[ability-research-service.ts:87](file:///E:/StepMark/apps/web/src/server/ability-research-service.ts#L87)、[:99](file:///E:/StepMark/apps/web/src/server/ability-research-service.ts#L99)、[:121](file:///E:/StepMark/apps/web/src/server/ability-research-service.ts#L121)；测试 5 pass                                                                                                                                                                                                                                                                                                                     | 需要真实校准元数据                                                                                               |
| S0 租约/业务提交 fencing  | 已修复                   | 同一事务内校验 jobId+leaseToken+attempt+到期+取消，再写参数并完成 job：[habit-model-fit-service.ts:422](file:///E:/StepMark/apps/web/src/server/habit-model-fit-service.ts#L422)；`habit-model-fit.test.ts` 含 5 项租约/取消测试                                                                                                                                                                                                                                                                                                                                                                                                                                                             | 真实 PostgreSQL 并发/锁待 T16                                                                                    |
| S1 任务聚合/公平/预算     | 已修复                   | 同日合并、notBefore 延迟重试、配额延后、退避、取消：[model-fit-queue.ts:43](file:///E:/StepMark/apps/web/src/server/model-fit-queue.ts#L43)、[:315](file:///E:/StepMark/apps/web/src/server/model-fit-queue.ts#L315)、[:387](file:///E:/StepMark/apps/web/src/server/model-fit-queue.ts#L387)、[:466](file:///E:/StepMark/apps/web/src/server/model-fit-queue.ts#L466)；测试 18 pass                                                                                                                                                                                                                                                                                                         | 多实例公平调度与真实 DB 约束未验证                                                                               |
| S1 HTTP 同步重计算        | 已修复                   | fit 路由只入队并返回 202，不在请求内拟合/调 AI：[fit/route.ts:32](file:///E:/StepMark/apps/web/src/app/api/v1/quant/habits/%5Bid%5D/fit/route.ts#L32)、[:61](file:///E:/StepMark/apps/web/src/app/api/v1/quant/habits/%5Bid%5D/fit/route.ts#L61)；静态测试断言无 `runHabitModelFit`                                                                                                                                                                                                                                                                                                                                                                                                          | 真实 AI/负载时延未测                                                                                             |
| S1 提案审计一致性         | 已修复（本轮补失败审计） | 保存实际候选使用的 layers、数值建议、夹紧原因、jobId/attempt/inputHash：[habit-model-fit-persistence.ts:254](file:///E:/StepMark/apps/web/src/server/habit-model-fit-persistence.ts#L254)；AI 超时/异常现写入有界失败审计且不存原文：[habit-model-fit-service.ts:264](file:///E:/StepMark/apps/web/src/server/habit-model-fit-service.ts#L264)、[:355](file:///E:/StepMark/apps/web/src/server/habit-model-fit-service.ts#L355)、[:502](file:///E:/StepMark/apps/web/src/server/habit-model-fit-service.ts#L502)；测试 [habit-model-fit.test.ts:429](file:///E:/StepMark/apps/web/test/habit-model-fit.test.ts#L429)、[:709](file:///E:/StepMark/apps/web/test/habit-model-fit.test.ts#L709) | 无变化/拒绝已有行；真实 AI 失败样本未联网产生                                                                    |
| S1 模型选择语义           | 已修复                   | 注册表角色+可执行白名单，非 fitter/未知代码拒绝执行：[model-engines.ts:63](file:///E:/StepMark/apps/web/src/server/model-engines.ts#L63)、[habit-fit-engine.ts:14](file:///E:/StepMark/apps/web/src/server/habit-fit-engine.ts#L14)；测试 4+2 pass                                                                                                                                                                                                                                                                                                                                                                                                                                           | 新可执行模型需独立验证后注册                                                                                     |
| S2 三级参数误差与习惯迁移 | 部分                     | 已按模型版本+ACTIVE+训练截止前创建时间筛选，并按习惯（`scopeId`）去重、只取截止前最新一条，避免重复历史双计：[habit-model-fit-service.ts:178](file:///E:/StepMark/apps/web/src/server/habit-model-fit-service.ts#L178)；`habit-model-fit.test.ts`“同一习惯重复行只计一次”通过；全局 20% 下限在代码注释中明确为保守策略而非经验定律：[personal-parameters.ts:131](file:///E:/StepMark/packages/core/src/personal-parameters.ts#L131)                                                                                                                                                                                                                                                          | 习惯类型维度在现有 `Habit` 模型中没有字段、设计书也未给类型学，未实现；按测量版本（量表/rubric）筛选同理缺元数据 |

- 本轮新增运行：`test/habit-model-fit.test.ts` → 25 pass（含失败审计2项、跨习惯去重1项）；Web 离线套件 → 218/218 pass。
- 说明：`accepted` 仅代表 schema/夹紧裁决，数学是否采用由 `plan.applied` 与验证结果分别记录；审计行不含原始错误文本与敏感原文。

## 本轮汇总

| 项                                                                               | 结果                                                    |
| -------------------------------------------------------------------------------- | ------------------------------------------------------- |
| core 测试                                                                        | 233 / 233 pass（含基准统计与网格缓存等价性测试）        |
| Web 离线测试（45 文件，排除 10 个需 `DATABASE_URL` 的集成测试；含 5 个静态断言） | 218 / 218 pass                                          |
| 类型检查                                                                         | pass                                                    |
| 生产构建                                                                         | pass                                                    |
| Prisma validate / generate                                                       | pass（离线）                                            |
| Prettier                                                                         | 已格式化（`.prisma` 由 Prisma 工具维护，不走 Prettier） |
| 数据库迁移/集成                                                                  | 未执行（本轮明确禁止）                                  |

## T00–T16 完成定义验收对照

基准：HEAD `7745c66`（工作区未提交，符合“本轮不推送”约束）；离线基线 core 233/233、Web 45 文件 218/218。以下“PASS（离线）”只表示该完成定义中不依赖真实 DB/设备/授权数据的部分已实测，不能替代 T16 发布验收。

| ID  | 完成定义要点                                                   | 判定                     | 已实测证据                                                                                                                                                                     | 未覆盖/所需授权                                                 |
| --- | -------------------------------------------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------- |
| T00 | HEAD、测试基线、范围与风险                                     | PASS（离线）             | 本节基准；`AI_NATIVE_PROGRESS.md` 全量记录                                                                                                                                     | 未提交，无远端 CI 证据                                          |
| T01 | 内层选参/外层留出；未校准不称 theta；不进 ACTIVE               | PASS（离线）             | `research-ability-parameters.test.ts`、`ability-research-service.test.ts`（5 pass）；[§11 对照](#11-审计发现验收对照本轮)                                                      | 真实校准数据                                                    |
| T02 | Mock 竞态/重复/撤权/重领/3 次失败/跨日配额                     | PASS（Mock）             | `model-fit-queue.test.ts` 18 pass（旧租约、重复来源合并、背压、停止、超时、3 次退避、每日配额延后）                                                                            | 真实 SQL 锁语义（T16）                                          |
| T03 | 旧 lease 不能提交；原子/幂等；实际 prior 与提案审计            | PASS（Mock）             | `habit-model-fit.test.ts` 25 pass；`habit-model-fit-persistence.test.ts` 6 pass；`usedLayers`/`requestedRates`/失败审计                                                        | 真实事务并发                                                    |
| T04 | 202 入队；授权后免逐次确认；不授权只跑数学；撤权/失败降级      | PASS（离线）             | `habit-model-fit-route.test.mjs`；AI 失败降级；授权解析/执行时裁决 4 项（含撤权优先）；consent scope 传递                                                                      | 路由级撤权与 DB 写入测试 `multiuser.test.ts` 未运行             |
| T05 | 启停/预算/超时/恢复；不阻塞聊天；资源实测                      | PARTIAL                  | `model-fit-worker-config.test.ts` 2；队列背压/停止/超时；兼容断言；资源实测（优化后）：峰值 RSS 138 MB、单次阻塞 3.5 s → 仍须独立进程                                          | 服务启停/故障重启、RSS 上限、线程池未测                         |
| T06 | 预测先于结果、可追溯、可评估白名单、AI 不见当轮留出            | PASS（离线）             | 诊断 3、预测 3、注册表 4、适配器 2、持久化竞争 1、前向预测 4、AI 聚合输入测试                                                                                                  | 真实结算样本                                                    |
| T07 | 低负担、来源独立、授权/撤回/修订、未知不记零                   | PARTIAL                  | COM-B 4、接地 3、覆盖 5、来源 3、追问门禁 7、聊天下载器测试                                                                                                                    | 撤回/修订测试需 DB（`multiuser`/`evidence-revision`）本轮未运行 |
| T08 | 真漂移、同窗竞争、候选锁定与独立前瞻、失败回退、不自动晋级全局 | PASS（离线，回滚仅静态） | 漂移入队/不入队 2、竞争 5、持久化拒绝/不证明/晋级 3；回滚静态 2；新增全局晋级守卫 2（无 modelVersion 写、个人写入含 owner/scope）                                              | 回滚未做行为测试；真实前瞻样本                                  |
| T09 | API 兼容、信息不足明确、关后台仍聊天                           | PARTIAL                  | `assistant-multi-client-compat.test.mjs` 2；coverage 的 `insufficient_or_unidentifiable_evidence`；聊天可用性状态；新增桌面 PKCE 离线测试 4（回环/重复参数/篡改过期/不可冒充） | 桌面交换路由与真机 UI/启停联动未验收                            |
| T10 | 更新真实报告；无 DB 负载；不自动晋级                           | PARTIAL                  | 合成基准 + TS/C 引擎对照；无晋级代码路径                                                                                                                                       | 授权数据集/报告重跑缺失；不得宣称新结果                         |
| T11 | 同精度公平实测、安全、构建；无收益不迁移                       | PARTIAL（性能门槛过）    | C 等价 ≤4.5e-15；TS 优化后 P95 降幅 49.8%–61.1%；`-Werror` 干净                                                                                                                | ASan/UBSan 不可用；Rust 无工具链；Linux/Worker 未验证；未迁移   |
| T12 | 分层/动态模型独立效标，无证据停留 research/shadow              | BLOCKED                  | 现有模型全部 research/shadow，无晋级                                                                                                                                           | 真实校准与独立效标数据                                          |
| T13 | 真实任务校准、留出、未校准 null                                | BLOCKED                  | 校准门禁已就位（输出恒 uncalibrated）                                                                                                                                          | 校准任务元数据与数据许可                                        |
| T14 | 自主目标、拒绝/暂停、有效效标                                  | BLOCKED                  | 拒绝语义仅用于追问/COM-B 抑制                                                                                                                                                  | 有效效标需真实用户实验                                          |
| T15 | 同人配对、可识别性、独立未来验证、数据权利                     | BLOCKED                  | 无                                                                                                                                                                             | 授权纵向数据与统计方案                                          |
| T16 | 隔离 PostgreSQL 迁移/并发/owner 隔离/恢复/发布                 | NOT RUN（禁止）          | 仅 schema/migration 文件与 Mock                                                                                                                                                | 需单独授权真实 DB 与发布审批                                    |

**总判定：目标未完成。** 离线可验收的 P0 主链（T01–T04、T06、T08）已达 Mock/静态标准；T05/T07/T09 仍有设备与 DB 行为缺口；T10–T15 依赖真实数据与环境；T16 按约束未执行。不存在可据以宣称“生产就绪”的证据。

## 未验证与阻塞

- 真实 PostgreSQL 的迁移、锁语义、并发与 owner 隔离：待 T16 授权。
- 能力研究无真实校准任务数据，实际输出恒为 `uncalibrated`。
- 真实 AI 提供商调用（授权/撤权/预算）未联网验证。
- 原生引擎：C 对照已完成且性能门槛通过；Rust 因无 `cargo` 未对照；UBSan 在本机 MSYS2 不可用；Linux 构建、IPC/内存与 Worker 集成未验证，故未迁移。
- 浏览器端面板交互未实测。
- 本地 Git 提交未执行：用户明确要求暂不提交/推送 GitHub；全部变更保留在工作区。

## 后续任务状态

| 任务                                     | 状态                    | 说明 / 下一步                                                                                                                     |
| ---------------------------------------- | ----------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| T06 统一模型 DTO / PredictionRecord      | TESTED_OFFLINE（部分）  | 预测行、结算、诊断聚合、fit GET、统一注册 DTO 与单一执行适配器已接入；真实数据评估与 baseline 独立适配器未做。                    |
| T07 COM-B / 主动证据缺口 / 启动-执行分维 | TESTED_OFFLINE（部分）  | 缺口评分、追问门禁、真实冲突/未知率、COM-B 契约/派生/持久化/owner 路由/逐字接地抽取已完成；真实 AI 抽取质量与执行维度拟合未验证。 |
| T08 漂移与模型竞争                       | TESTED_OFFLINE（部分）  | 预测误差漂移、固定权重同窗竞争接口与验证记录同窗裁决已实现；裁决不参与晋级门禁，权重学习未实施。                                  |
| T09 多端状态与证据展示                   | TESTED_OFFLINE（部分）  | 助手 API 与小程序字段/返回兼容、后台 Worker 与聊天解耦已有静态回归；桌面授权桥、设备 UI 与启停联动未验证。                        |
| T10 真实离线数据与真实效标               | BLOCKED（部分基准）     | 无 DB 合成负载基准已落盘；仍缺已授权真实数据集与运行环境，既有 Edgren/HABIRUPT/GRM 报告未重跑，不得宣称新结果。                   |
| T11 原生引擎基准                         | PARTIAL（性能门槛通过） | C 参考实现与 TS 等价（≤4.5e-15），TS 优化后本机 P95 降幅 49.8%–61.1%；未迁移，Rust/安全/Linux/Worker 集成未完成。                 |
| T12/T13/T14/T15 研究模型                 | BLOCKED                 | 需真实校准与独立效标；继续维持 research/shadow。                                                                                  |
| T16 真实数据库发布验收                   | BLOCKED                 | 本轮明确禁止连接/迁移真实数据库。                                                                                                 |

## 下一步可执行项（无额外授权即可）

1. T07：用真实 AI 提供商（经授权、限量）验证 COM-B 抽取质量与拒答语义；离线路径已就绪。
2. T09：在有设备环境后验证桌面/小程序证据状态展示（当前仅确认未调用新增量化接口）。
