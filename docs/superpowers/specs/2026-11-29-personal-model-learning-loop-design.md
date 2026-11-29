# 个体化模型自动学习闭环 — 设计规格（2026-11-29）

> 本文保留实施前的设计。当前实现和验证结果以项目文档为准。[个体化模型参数机制](../../research/PERSONAL_MODEL_PARAMETERS_2026-11-29.md) · [模型对照报告](../../validation/MODEL_COMPARISON_2026-11-29.md)

实施时将 DeepSeek 调参放在习惯详情，由用户确认后发送训练期摘要。DeepSeek 可以提出数值候选，候选距离数学拟合值最多 0.05，服务端使用后续评分独立验证。后台队列只运行数学拟合。数据库迁移和集成验收仍待执行。

## 目标

补齐“聊天反馈 → 有效观测 → 自动资格检查 → 数学拟合 → 留出验证 → 采用/拒绝 → 快照重算”闭环；AI 只作为诊断与提案核心，数学模型与后端门槛掌握最终裁决。

## 实施前的现状与差距

- 聊天 AI 编码写入 `HabitReflection.aiLevel`，拟合只读 `initiationLevel`（`apps/web/src/server/quant-snapshots.ts`）。
- 拟合只有手动脚本/手动按钮，无自动触发、无队列、无去重。
- `partialPool` 仅被单元测试调用，未进入拟合或在线计算。
- 能力侧只有状态更新与 `PENDING_REFIT` 失效，无能力参数研究拟合。
- 更正/删除已置 `PENDING_REFIT` 并失效快照，可复用。
- 后台任务惯例：受限领取 + 租约 + 有界批次（`scripts/process-habit-reflections.ts`），由服务器调度器调用。

## 原设计架构

### A 观测来源适配

- 两个独立来源：`self_rating`（`initiationLevel`）与 `chat_coded`（`aiLevel` + 原文关联）。
- 适配器按来源分别推导转移，**绝不把 `aiLevel` 复制进 `initiationLevel`**；同日聊天证据每天仅保留最新一条；AI 自报置信度不作为可靠性权重。
- 聊天来源要求：同意、COMPLETED、`conversation-intent-v1`、原文可定位（`groundedHabitInitiationQuote`）、关联已完成且符合日期精度的行为事件。
- 主拟合只用 `self_rating`；`chat_coded` 作为独立 shadow 序列，留出日 ≥8 时单独评估并记录 `ModelValidationRun`（`observationSource=chat_coded`），永不采用为 ACTIVE。

### B 自动拟合闭环

- 写路径只做轻量资格检查并写入 `ModelFitJob`（唯一 `dedupeKey` 去重）。
- 触发来源：`new_evidence`、`correction`、`ai_request`、`error_drift`（扫描 `fittedThrough` 之后有新证据/待重拟合）。
- `scripts/run-model-fit-jobs.ts`：恢复过期租约 → 有界领取（≤3）→ 复用拟合服务 → 结果写回 job；按用户限流；单用户同时只允许一个 CLAIMED。
- 不在聊天请求内同步拟合。

### D AI 自适应层（双向）

- 拟合诊断（聚合数值：证据/留出天数、数学与当前参数、后验 SD、基线损失、残差摘要、最近裁决与原因）随请求回传 AI。
- AI 返回受严格 schema 约束的 `AdaptationRequest`：`refit`、`targetKeys` 子集、`evidenceWeight`（conservative|balanced|personal）、`priorLayer`（global|user|subject）、`searchRadius`（≤0.05）、`strategy`（coarse|fine）、`candidateModelCode`（仅允许注册表中存在且可评估的模型）、`rationale`。**不能返回参数值**。
- 后端夹紧：目标键必须已拟合；范围夹紧；fine 策略仅在 AI 请求时给网格补充中点候选；候选模型仅记录建议，不自动切换。
- 所有提案写入 `ModelFitProposal`（append-only）：AI 模型、提示词版本、夹紧后的请求、裁决与耗时。
- 数值候选仍走既有 `HabitRateProposal`（[0.02,0.35]、距数学拟合 ≤0.10），由 core 复核。

### C 三级参数

- 全局：注册表先验；用户：本人**其他习惯**的 ACTIVE 参数（精度加权）；单项：该习惯的拟合证据。
- 个人权重随证据单调上升（`subjectWeight = n / (n + k)`，`k` 由证据权重档位决定）；`priorMean/priorSd` 记录层级先验，`metrics.layers` 记录权重。
- 群体层仅留接口与权利门禁占位，本轮不接入真实群体数据。

### E 能力研究管线

- 仅使用“可比、已校准”的表现证据（既有审核与校准标志）。
- 研究拟合：`q`、保持/衰减参数、实践-能力关联、衰退恢复；全部走留出验证与可识别性门槛。
- 结果只写 `ModelFitJob.result` / 研究输出，**不写 ACTIVE**；证据不足返回 SKIPPED + 原因。

### F 验收与文档

- 个人参数采用门槛：预测改善 + 稳定性 + 可识别性 + 回滚可用（沿用并扩展既有 gate）。
- 模型状态仍由注册表决定；单个参数拟合成功不等于整个模型上线。
- README 与个体化模型文档写明：已自动拟合 / 仅手动 / 研究候选；AI 如何影响更新；参数如何参与量化；已执行与未验证的边界。

## 数据持久化（本次提供代码与迁移文件，不执行迁移）

- `ModelFitJob`：owner、subject、modelCode、requestSource、唯一 `dedupeKey`、status、attempts、租约、priority、lastError、result Json。
- `ModelFitProposal`：owner、jobId、aiModelId、promptVersion、request/outcome Json、accepted、createdAt。
- 复用 `PersonalModelParameter` 的 `priorMean/priorSd/posteriorSd`；`ModelValidationRun.metrics` 增加来源、层级权重、推理策略、残差摘要。

## 测试边界

- 纯算法与 Mock 业务逻辑测试；不连库、不迁移、不跑数据库集成/压力测试。
- 覆盖任务书 10 项 + 队列去重/租约/限流、AI 越界夹紧/拒绝、三级权重单调、能力研究门槛。
