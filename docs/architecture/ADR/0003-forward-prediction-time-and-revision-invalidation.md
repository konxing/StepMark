# ADR 0003：前向预测签发时间与证据修订失效

日期：2026-12-01  
状态：Accepted（本地实现，真实用户预测效度未验收）

## 背景

旧习惯前向预测把目标日错误地锚定到“最后一条观测后的第二天”。当第 1 天有观测、第 10 天才签发时，这会生成第 2 天的伪前向预测，实际标签早已存在，无法用于诚实评估。

证据可更正或删除。如果只更新当前状态而保留旧预测为已评分，就会让已经变化的证据继续支持原预测；如果直接改写旧分布或损失，又会破坏历史审计。

## 决策

1. `forecastHabitNextDay(..., issuedAtMs)` 以真实服务端签发时刻计算下一 UTC 日；预测必须满足 `predictedAt < targetFrom <= targetThrough`。
2. 同一拟合同时保存 incumbent 与 candidate 的原始分布。是否采用由独立门禁决定；被拒绝候选仍可保留为前向比较样本，但不能成为 ACTIVE。
3. 签发使用 `issuanceKey` 幂等，同键不同分布明确冲突。`inputRevisionText` 固定完整证据身份和 revision，`inputHash` 校验该精确文本。
4. 结算只使用同 owner 的已完成事件和合法证据；无标签先经过宽限期，再进入 `MISSING` 终态。非法分布为 `INVALID`。
5. 证据更正、删除和事件修订把相关预测置为 `INVALIDATED`，记录原因，不改写原始分布或损失。
6. 前向 forecast 当前仍由 TypeScript 执行，因此 PredictionRecord 的 `engineVersion` 为 `ts-habit-state-space-v1`，即使拟合阶段由 C17 完成。

## 后果

- 预测评估不再使用签发前已可知的标签冒充前向能力。
- 修订后的证据不会被旧预测结算静默复用；重算产生新的输入修订与记录。
- 保留不利、缺失和失效结果，模型误差反馈不会只选择成功样本。
- 时区语义固定为 UTC 日；未来如需用户本地日前向目标，必须新增目标定义/版本，不能改变旧记录含义。

## 验证

- `packages/core/test/habit-state-space.test.ts`：签发日晚于最后观测时，目标为签发后的下一 UTC 日。
- `apps/web/test/prediction-record-postgres.test.ts`：真实隔离库中的幂等、冲突、owner 过滤、并发结算、宽限/缺失、篡改 hash、路由更正/删除和事件修订失效。
- `apps/web/test/model-fit-native-postgres.test.ts`：C17 拟合追踪与 TS 前向预测引擎身份分离。
