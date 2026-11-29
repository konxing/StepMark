# StepMark 量化升级数据库兼容性与部署说明

日期：2026-11-29
适用范围：P0 证据字段与 P1 模型版本/参数/快照/验证表。

## 1. 升级前检查

1. 备份当前 PostgreSQL 数据库，并确认备份可恢复。
2. 记录当前应用版本、Prisma migration 状态和 `HEAD`。
3. 在测试库先执行本说明的迁移与回归流程。
4. 确认应用使用 `prisma migrate deploy`，不使用 `db:push`。
5. 确认旧版客户端仍可发送原有 `eligible`、`completed`、`initiationLevel` 字段。

## 2. 新增迁移

- `20261128120000_quant_evidence_fields`
  - 新增 `OpportunityState` 枚举。
  - `HabitEvent` 新增 `outcomeState`、`contextTag`。
  - `HabitReflection` 新增来源、执行等级、时间精度、审核状态、置信度和 revision。
  - `WorkEvidence` 新增能力、行为等级、辅助程度、独立贡献、难度、审核状态、置信度、时间精度和 revision。
- `20261129100000_quant_model_tables`
  - 新增 `ModelVersion`、`PersonalModelParameter`、`QuantStateSnapshot`、`ModelValidationRun`。
- `20261129120000_opportunity_state_corrections`
  - 补充四态更正约束、情境标签、时间精度和 revision/CAS 相关字段。
- `20261129130000_reflection_observed_at`
  - 反思增加显式 `observedAt`；未知日期不再由 `createdAt` 伪造。
- `20261129140000_work_evidence_task_identity`
  - 成长证据增加真实任务身份、子维度、行为锚定、辅助与独立贡献、难度及审核字段。
- `20261129160000_personal_parameter_history`
  - 唯一性约束限于当前生效参数，允许保留同一参数历次候选、撤回和替换记录。
- `20261129160000_work_evidence_observed_day`
  - 新增可空的行为发生日。历史记录继续保留，未知发生日保持空值。

## 3. 兼容性规则

- 旧布尔字段保留，不删除历史数据。
- 迁移将历史 `HabitEvent` 回填为 `DONE`、`MISSED`、`NO_CUE`。
- 旧代码产生的新记录可能使用 `outcomeState=null`；新适配器按旧布尔字段派生四态。
- 显式 `UNKNOWN` 表示已确认有机会但结果未知，不等同于 `MISSED`。
- 历史 AI 标注不会转换成本人自评。
- 旧客户端不提交新字段时，新字段使用安全默认值。
- 新 API 保留原有响应字段，并新增 `dynamics`、`abilities`、模型状态等字段。

## 4. 部署顺序

```bash
npm ci --ignore-scripts
npm run db:generate --workspace @stepmark/web
npm run db:deploy --workspace @stepmark/web
npm run typecheck
npm run test
npm run build
```

随后按既有部署流程启动应用。不要在新迁移未完成时启动依赖新字段的应用版本。

## 5. 验证

至少检查：

- 新字段、枚举、外键和索引存在。
- 历史习惯事件能正确派生四态。
- 旧数据记录可读取、导出和删除。
- 新记录可保存显式 `UNKNOWN`。
- 用户删除会级联删除个人参数和状态快照。
- 反思/成长证据更正的 revision/CAS 行为。
- 跨用户无法读取参数、快照或验证记录。
- 回滚 API 要求重新认证且只影响当前用户主题。

本次交付按用户要求未执行 PostgreSQL 运行时验证，因此以上项目必须在可用测试库中补做后才能部署。

## 6. 回滚方案

### 应用回滚

1. 停止新版本写入。
2. 恢复上一应用版本。
3. 保留新增表和字段，避免数据丢失。
4. 观察旧版应用是否正常读取旧字段。

### 数据回滚

只有在确认新版本已停止写入且新增数据不再需要时，才执行：

1. 备份当前数据库。
2. 删除 `ModelValidationRun`、`QuantStateSnapshot`、`PersonalModelParameter`、`ModelVersion`。
3. 删除新增索引和字段。
4. 删除新增枚举类型。
5. 在测试库验证旧版应用。

禁止通过删除历史 `HabitEvent`、`HabitReflection` 或 `WorkEvidence` 来“回滚”。

## 7. 运行任务

- 状态更新：由有效证据写入触发，不进行高成本参数拟合。
- 参数更新：仅在离线脚本运行时执行。
- AI 日记分析：继续使用独立调度任务，不随网页启动自动运行。
- 数据清理：继续使用既有 `db:prune` 定时任务。
