# Phase 3-B 模型契约

日期：2026-12-02。协议：JSON Lines、`protocolVersion:1`、`schemaVersion:2`、单行一请求/一响应、8 MiB 帧上限、`requestId` ≤128 字符。
本轮全部模型均为 `researchStatus: RESEARCH`，所有 run 结果固定 `adoptionAllowed:false`。引擎不写数据库、不发消息、不修改用户任务或目标。

## 统一信封

成功 run 的 `result` 至少包含：

| 字段 | 值 |
|---|---|
| `schemaVersion` | 2 |
| `jobKey` | 请求原值 |
| `modelCode` / `mode` / `stage` | 请求原值 |
| `inputRevision` | 请求原值 |
| `engineLanguage` | `rust` |
| `engineVersion` | `0.1.0` |
| `protocolVersion` | 1 |
| `status` | `OK` / `INSUFFICIENT` / `INVALID` / `BUDGET_EXCEEDED` / `UNSUPPORTED` |
| `reasonCodes` | 字符串数组 |
| `output` / `metrics` / `diagnostics` | 模型输出 |
| `adoptionAllowed` | 固定 `false` |

协议错误（未知模型/模式、坏 JSON、超帧等）返回信封 `ok:false` + `errorCode`，不产生 run 结果。

## B03 `habit-hier-map-v1` / `hierarchical`

阶段：`select`、`predict`、`score`。

`select` 输入要求：

- `participantKey`、`targetTopicKey`、`topics`、`priorConfig`。
- 每个 topic：`topicKey`、`seriesKey`、`dimension`（`initiation`/`execution`）、`constructKey`、`measurementVersion`、`compatible`、`parameters`、`calibration`、`ratings`、`incumbent`，可选 `prior`。
- `parameters` 必须 `calibrated:true`，含 `hMin`、`hMax`、`q`、`discrimination`、`thresholds[4]`。
- `calibration.status` 必须为 `active` 且 `effectiveFromMs` ≤ `asOfMs`。
- 评级必须是 `source:self_report`、`scale:ordinal_0_4`、值为 0–4、`availableAtMs` ≤ `asOfMs`；同一 `evidenceId` 同一 revision 重复即 `DUPLICATE_EVIDENCE_REVISION`。

数值含义：

- `rate = 0.02 + 0.33 * sigmoid(z)`。
- 期望水平：`h = hMin + (hMax-hMin)*level/4`；强化/恢复 `h + rate*(hMax-h)`，下降 `h - rate*(h-hMin)`。
- 有序观测概率为分级反应模型 `GRM(level | mean - center, discrimination, thresholds)`。
- 每个目标主题的速率使用留一主题经验贝叶斯先验：其他主题的 MAP z 与 Laplace 方差，单主题时 `sd=sqrt(tauUserDefaultSd^2 + tauTopicSd^2)`，多主题时用加权均值与 DerSimonian-Laird 型组间方差；先验均值只使用其他主题。
- 目标主题用 1-D 黄金分割 MAP + 数值 Laplace SD；门禁：每速率 ≥2 事件且 ≥2 个不同日期、边界饱和、`sd>3`、Hessian 非负。
- 外层按时间切 30% 配对做 holdout，比较“跨主题迁移速率”与“incumbent 速率”的 NLL 差；只有 bootstrap 95% 区间下界 >0 才采用迁移，否则 `incumbent_fallback`。
- `configHash` 为锁定核心（不含 `configHash`/`configHashAlgorithm`）的规范 JSON SHA-256；`predict`/`score` 必须校验。

输出关键字段：`rates.{alpha,beta,rho}`（`mapZ`、`laplaceSdZ`、`interval95Rate`、`identifiable`、`fixedReason`）、`transferEvaluation`、`locked`、`configHash`、`priorPredictive`。

`predict` 接收 `ratings`、`target`、`plannedTransition`、`locked`；输出 5 类概率与 baseline 概率。`score` 接收冻结 `predictions` 与 `labels`，输出 log loss、Brier（有序不适用时 null）、RPS、覆盖率、MAE/RMSE 和按目标明细。

主要错误/状态：`INSUFFICIENT_TARGET_EVIDENCE`、`CONFIG_HASH_MISMATCH`、`INVALID_LOCKED_CONFIG`、`SCALE_MISMATCH`、`DUPLICATE_TARGET`、`INVALID_PREDICTION`、`OBSERVATION_BUDGET_EXCEEDED`。

## B05 `ability-context-v1` / `context`

阶段：`select`、`predict`、`score`。

`select` 输入：`participantKey`、`seriesKey`、`taskId`、`taskVersion`、`baseline`、`features`、`contextScales`、`ridgeLambda`、`ratings`。
基线必须 `calibrated:true`、`status:active`、生效时间不晚于 `asOfMs`；长期 `theta` 固定，不被情境系数修改。

数值含义：

- 累计 logit 有序回归：`eta = theta + sum(beta_j * x_j)`；四阈值分级概率。
- 特征标准化：sleep 使用训练完整行的总体均值/总体标准差；fatigue/stress/energy 使用配置量程中点与半宽；timeOfDay 使用 sin/cos；exercise 使用总体标准化。
- 缺失情境不填 0：默认要求完整行；`predict` 可将缺失特征在经验分位数样本上边际化，并显式输出 `missingFeatures`、`marginalization`。
- 岭惩罚 Fisher scoring / Newton，Cholesky 求解；观测 Hessian 条件数用于诊断。
- 训练/验证按时间切分；仅当 holdout 改善区间下界 >0 才将 `effectiveModel` 设为 `context`，否则保持 `baseline`。

输出关键字段：`coefficients`、`fit`、`holdout`、`effectiveModel`、`baselineModified:false`、`locked`、`configHash`。
`predict` 输出 `probabilities`、`baselineProbabilities`、`details.contextEta`、`details.longTermThetaModified:false`。
`score` 输出有序 log loss、Brier、RPS、覆盖率、MAE/RMSE。

主要错误/状态：`INSUFFICIENT_COMPLETE_CONTEXT_EVIDENCE`、`INVALID_BASELINE`、`INSUFFICIENT_ROWS`、`HESSIAN_NOT_POSITIVE_DEFINITE`、`CONFIG_HASH_MISMATCH`、`SCALE_MISMATCH`、`OBSERVATION_BUDGET_EXCEEDED`。

## B07 `learning-dual-v1` / `learning`

阶段：`select`、`predict`、`score`。

输入：`participantKey`、`seriesKey`、`taskId`、`taskVersion`、`events`、`initial`、`fixed`。
事件：`kind:practice|test`、`atMs`、`availableAtMs`、`dose`（练习，0–1）、`result`（测试，0/1）、`source`、`consent`、可选 `taskId`/`taskVersion`/`transfer`。
必须满足：≥8 个非迁移测试、≥4 个测试日期、≥3 次练习；测试/练习间隔比不足或 Hessian 不可用即 `DUAL_SCALE_NOT_IDENTIFIABLE`。

数值含义：

- 快/慢状态按天数指数衰减：`f *= exp(-lambdaFast*dt)`、`s *= exp(-lambdaSlow*dt)`。
- 练习更新：`f += kFast*dose*(1-f)`，`s += kSlow*dose*(1-s)`，二者夹在 [0,1]。
- 回忆链接：`guess + (1-guess-lapse)*(w*f + (1-w)*s)`。
- 5 个自由参数在无约束变换空间用 Nelder-Mead 多起点拟合；单状态与半衰期基线比较；冻结后 `predict` 只使用 `atMs < predictAtMs` 的练习事件。
- `predict` 的迁移目标没有独立未训练任务证据时固定 `INSUFFICIENT / NO_INDEPENDENT_TRANSFER_EVIDENCE / transfer:unknown`。
- 参数不确定性通过协方差 Monte Carlo 传播；协方差不可用则区间 null，不伪造。

输出关键字段：`chosenModel`、`dualIdentifiable`、`comparison.train/holdout`、`locked`（含 `covariance`、`baselineHalfLifeDays`、`configHash`）、`parameters`。
`score` 输出二元 log loss、Brier、覆盖率、MAE/RMSE。

**科学限制**：合成实验显示单个用户 10 个二元测试不足以稳定识别 5 个参数；`select` 的识别门禁和 holdout 比较是必要条件，不是充分科学证据。该模型保持 RESEARCH，不得用于生产决策。

## B09 `intervention-rule-v1` / `intervention`

阶段：`decide`、`score`。

`decide` 输入：`ownerKey`、`goal{goalRef,goalVersion,approved,revoked,approvedAtMs,scope}`、`state{phase,burdenPreference,maxBurden,sensitiveConsent}`、`obstacles[]`、`strategyWhitelist[]`、`history[]`、`utility`、`decisionWindowDays`、`evidenceStatus`。

固定候选目录：`task_decomposition`、`difficulty_adjustment`、`cue`、`feedback`、`rest`、`replanning`、`no_action`。每个候选有规则先验进步、负担、风险、所需障碍类型、证据键、持续时间。

授权门禁（任一触发即 `no_action`）：目标未批准/撤销、范围不含 habit、用户暂停、用户拒绝、冷却中、证据不足、证据冲突、敏感障碍未同意。

选择规则：

- 无历史：按目录顺序选择第一个合格候选，`selectionBasis:rule_only`，效用字段为 null。
- 有历史：`expected=(n0*prior + sum(values))/(n0+n)`，`sd` 含先验方差与残差；`net=progressWeight*expected - burdenWeight*burden - riskWeight*risk`；仅选择 `net > minimumNetUtility` 的最大值，否则 `no_action`。
- 决策身份哈希覆盖 `ownerKey`、目标引用/版本、候选、冻结窗口、`policyHash`、`policyVersion`；`score` 必须重算并匹配。

`score` 只接受冻结窗口内、关闭、独立、同一决策/所有者/候选的反馈；拒绝记录不计为负面能力证据；至少一条 progress 否则 `INSUFFICIENT / NO_CLOSED_PROGRESS_FEEDBACK`。输出 `realizedUtility`、`feedbackCount`、`refusals`、可选 bootstrap 区间、`causalClaim:false`。

主要错误/状态：`USER_REFUSED`、`USER_PAUSED`、`COOLDOWN_ACTIVE`、`SENSITIVE_NOT_CONSENTED`、`INSUFFICIENT_EVIDENCE`、`CONFLICTING_EVIDENCE`、`RULE_ONLY_MATCH`、`POSITIVE_SHRUNK_UTILITY`、`NO_POSITIVE_NET_UTILITY`、`DECISION_HASH_MISMATCH`、`DUPLICATE_FEEDBACK`、`FUTURE_FEEDBACK`、`FEEDBACK_OUTSIDE_WINDOW`。

## B08X 后验来源契约与合成门禁

`packages/core/src/ai-native-research/posterior.ts` 提供研究用 `PosteriorSourceDto` 与 `validatePosteriorSource`；它只判断来源是否可被 B08 考虑，**不会**把应用默认 `posteriorSupported` 改为 true，也不实现生产后验服务/存储。任何后续后验输入必须满足：

| 字段 | 要求 |
|---|---|
| `sourceScope` | 明确产生该后验的主题/数据域；不得与本主题相同 |
| `measurementVersion` | 必须与被预测主题的测量版本一致 |
| `availableAtMs` | 必须 ≤ 当前 `asOfMs`；未来后验拒绝 |
| `revision` | ≥1；同源多版本必须显式选择 |
| `mean` / `sd` | 有限；`sd>0` 且不超过 5 |
| `independentEvidenceCount` | ≥1，避免把同一证据重复计权 |
| `sourceRights` | 非空，声明可用范围 |

同一主题的后验不得复用为该主题自身先验；没有来源权利或版本不匹配时返回缺失/`INSUFFICIENT`，不得用默认值填充。B03 的 `prior` 解析已按此形状实现一部分；B08X 的完整来源服务与存储未在本轮实现。

已验证的拒绝码：`SAME_SCOPE`、`VERSION_MISMATCH`、`FUTURE_POSTERIOR`、`INVALID_REVISION`、`INVALID_DISTRIBUTION`、`INSUFFICIENT_EVIDENCE`、`MISSING_RIGHTS`、`INVALID_SOURCE`。合成已知后验（0.5/0.5，0.95/0.05 答案似然）信息增益为 0.4946319372140727 nats；真实 release CLI 只在净效用 >0 时 `ask`，在无信息、隐私成本过高、冷却、未同意、`posteriorSupported:false`、错误后验/答案尺度、重复状态、未知字段时全部 `no_action` 或 `INVALID`。证据：`docs/validation/ai-native-v3/phase3/b08x_experiments.json`、`COMPLETION_AUDIT.md`。

### 给 A 的最小接入建议

1. 保持应用默认 `posteriorSupported:false`；不得用 uniform prior、AI 自信或伪造答案概率替换。
2. 只有在真实来源服务返回后，先调用 `validatePosteriorSource(source, target)`；失败即 no_action，不写半可信概率。
3. `consent`、`cooldownActive`、`privacyCost` 仍由现有追问门禁提供，不能绕开；信息增益 >0 不是发送问题的充分条件。
4. 把 DTO 的 `sourceScope`/`measurementVersion`/`availableAtMs`/`revision`/`sourceRights` 写入审计记录；跨主题复用必须拒绝。
5. 真实答案似然未校准前，不把 B08X 结果标为 calibrated 或生产推荐；`adoptionAllowed` 保持 false。

## B06X / B10X 数据门槛

- **B06X（校准锚题/评分者交叉）**：DEFERRED。当前没有可核实的校准锚题与评分者交叉数据，不能声称纵向 θ 不变性或跨评分者测量等价性。
- **B10X（同人可比时序）**：DEFERRED。当前没有同一人、同一构念、可比任务版本的连续时序，不能声称习惯到能力的因果或稳定滞后关系。

两者均保持 RESEARCH/BLOCKED（科学效度），不得用合成数据替代真实数据门槛。