# StepMark AI 目标与计划管理系统

日期：2026-11-29
状态：本地代码与迁移已实现；数据库运行时验证按用户要求暂不执行。

## 1. 功能边界

目标（Goal）是用户想完成的事情；习惯（Habit）是重复行为；能力（Ability）是可迁移的表现。三者分别管理，不建立固定分数转换。

系统支持：

- 通过自然聊天记录目标，区分明确目标、兴趣、假设、他人行为和未来计划。
- 六种生命周期：待开始、进行中、暂缓、已完成、已取消、已归档。
- 简单目标使用完成标准或数量进度；复杂目标使用可调整的阶段计划。
- 从用户反馈保存进展证据，自动重算进度、更新当前阶段和下一步建议。
- 计划版本、证据更正/撤回、用户隔离、幂等和事务写入。
- Web、Windows、微信小程序共用后端与 core 进度计算。

不包含项目管理看板、甘特图、团队协作、自动提醒或复杂预测模型。

## 2. 模块与调用链

目标服务实现位于 `apps/web/src/server/goals/`，`goal-service.ts` 只保留兼容导出。审查时可以按职责独立阅读：

| 文件          | 职责                                        |
| ------------- | ------------------------------------------- |
| `types.ts`    | 事务客户端、创建/进展/更正请求类型          |
| `shared.ts`   | 归属校验、阶段校验、证据/阶段映射、摘要工具 |
| `plan.ts`     | 目标创建、计划版本、已完成成果保留          |
| `progress.ts` | 进度重算、进展记录、阶段完成、证据更正/撤回 |
| `status.ts`   | 生命周期变更、审计和状态证据                |
| `links.ts`    | 习惯、能力、工作证据关联及归属校验          |
| `queries.ts`  | 列表、详情、AI 规划上下文查询               |
| `actions.ts`  | 将已授权的 AI 操作分发到对应服务            |
| `index.ts`    | 统一导出                                    |

```text
Web / Tauri / 微信小程序
        │ REST + 现有认证
        ▼
/api/v1/goals* ────────────────┐
        │                     │
        │                goal-service.ts
        │                     │
        └── /api/v1/assistant ─┤
                │             │
                ▼             │
       assistant-provider     │
        （单次 AI 调用）        │
                │             │
                ▼             │
       assistant-goal-command │
        （保守授权）           │
                │             │
                └──────┬──────┘
                       ▼
              @stepmark/core goal-progress
                       │
                       ▼
              Prisma 事务 + AssistantAction 幂等收据
```

AI 只返回结构化提议，不执行 SQL，不直接写百分比。所有正式目标、阶段、进展和计划修订均写入 PostgreSQL。

## 3. 数据模型

迁移：`apps/web/prisma/migrations/20261129150000_goal_plan_system/migration.sql`。

### 3.1 Goal

保存用户归属、标题、描述、类型、状态、完成标准、进度模式、数量总量/单位、可选截止日期、当前计划版本、派生进度快照、当前阶段、下一步建议、revision 和归档时间。

`derivedProgress` 是服务端从有效证据重算出的缓存，不是 AI 可覆盖的权威百分比。唯一索引 `Goal_userId_active_title_key` 防止同一用户创建重复的未取消/未归档目标。

### 3.2 GoalStage

保存目标、稳定 `stageKey`、标题、目标、执行内容、可观察验收标准、前置依赖、预计分钟数、工作量权重、状态、顺序、计划版本和 revision。

同一计划版本内 `(goalId, planVersion, stageKey)` 唯一。计划扩展时旧阶段行保留，证据通过 stageId 回溯稳定 stageKey，已完成阶段状态和成果不会丢失。

### 3.3 GoalProgressEvidence

保存目标/阶段、用户、请求 ID、消息摘要、反馈类型、原文引用、实际内容、观测进度值、绝对/增量类型、理解等级、未解决问题、发生时间、时间精度、AI 摘要、来源、审核状态、supersedesId 和 revision。

`(goalId, requestId, messageDigest)` 唯一，重复请求不会重复累计。更正创建新证据并将旧证据标记为 corrected；撤回标记为 withdrawn。

### 3.4 GoalPlanRevision

保存目标、版本、原因、变更前/后内容、变更来源和时间。每次计划调整都追加版本，不覆盖历史。

### 3.5 GoalLink

保存目标与习惯、能力或工作证据的多对多关联。链接只表达关系，不直接改变习惯或能力评分。

## 4. 生命周期与状态机

- `PENDING`：已记录，尚未开始。
- `ACTIVE`：正在执行。
- `PAUSED`：用户明确暂缓，未来可能继续。
- `COMPLETED`：用户明确确认达到完成标准。
- `CANCELLED`：用户明确取消，需要 `cancelConfirmation=CANCEL`。
- `ARCHIVED`：默认列表隐藏，历史保留。

长期无聊天、无登录、无反馈不会自动改变状态。AI 只有收到明确意图才提议状态变更；界面快捷操作走相同服务端校验。

## 5. 进度计算

统一实现：`packages/core/src/goal-progress.ts`。

### 5.1 数量型

`Progress = completed / total × 100%`

- `absolute`：用户报告当前位置，例如“已经看到第 210 页”。
- `delta`：用户报告新增量，例如“今天又看了 20 页”。
- 混合证据：以最新 absolute 为基线，只累加其后的 delta；没有 absolute 时累加全部 delta。
- 无有效数值、total<=0、混合无法解释时返回 null，不编造百分比。
- 结果限制在 0..total。

### 5.2 阶段型

`Progress = Σ(wᵢ × pᵢ) / Σwᵢ`

- 已完成阶段 p=1；否则取该阶段有效证据中的最大进度值。
- 所有阶段都有正权重时才输出百分比。
- 缺权重时返回已完成阶段数、总阶段数和当前阶段，不输出虚假精确百分比。
- 计划扩展后百分比可能下降，表示范围扩大；已完成阶段和证据仍保留。

### 5.3 知识掌握型

理解等级：0 接触过、1 初步理解、2 能独立应用、3 能跨场景迁移。阅读完成、内容覆盖率不等于掌握率；未掌握内容作为 open issue 展示。

### 5.4 开放型

不输出百分比，展示当前阶段、成果、未解决问题、最近进展和下一步行动。

### 5.5 个人化规划上下文

服务端按目标批量读取最多 12 个活跃目标、300 条证据和阶段，计算平均进展间隔、平均 delta 和常见问题，随 ownedGoals 传给 AI。少于 3 条证据返回 null，不预测完成时间。

## 6. AI 操作与真实性校验

assistant provider 在现有一次调用中返回可选 `goalAction`：

- `create_goal`：当前消息必须明确要求记录；简单目标不强拆阶段。
- `record_progress`：必须关联用户拥有的目标；quote 必须是当前消息真实子串；未来计划、假设、他人行为拒绝。
- `update_plan`：必须有原因、有效阶段和与 ownedGoals 一致的 expectedRevision；禁止删除有证据的阶段；stageKey 不得重复。
- 每个阶段必须有非空、可观察的 completionCriterion；AI 返回的 stageKey 会映射到当前计划阶段，未知阶段拒绝。
- `change_status`：暂停、恢复、完成、取消、归档均需明确意图；“完成一章”不会完成整个目标。
- `link`：必须有明确关联意图，目标归属与关联目标均需校验。
- `none`：不写入，可返回一个简短 followUp。

日期处理：用户明确说“今天/昨天”时，使用后端已校验的客户端本地日期，落地为 day 精度；未说明日期时 occurredAt=null，不用 createdAt 伪造。

## 7. API

| 方法        | 路径                                     | 用途                                    |
| ----------- | ---------------------------------------- | --------------------------------------- |
| GET         | `/api/v1/goals?status=&offset=`          | 分页目标列表                            |
| POST        | `/api/v1/goals`                          | 手动创建目标                            |
| GET         | `/api/v1/goals/:id`                      | 目标详情、阶段、证据、计划历史          |
| PATCH / PUT | `/api/v1/goals/:id`                      | 修改目标或状态；PUT 为小程序兼容别名    |
| POST        | `/api/v1/goals/:id/evidence`             | 手动补记进展                            |
| PATCH       | `/api/v1/goals/:id/evidence/:evidenceId` | 更正或撤回证据                          |
| PUT         | `/api/v1/goals/:id/plan`                 | 保存计划调整（必须带 expectedRevision） |
| GET / POST  | `/api/v1/goals/:id/links`                | 查询/添加关联                           |
| DELETE      | `/api/v1/goals/:id/links/:linkId`        | 删除关联                                |

写路径均使用现有身份认证、Web 同源校验、限流、owner 查询和事务。列表最多 50 条，证据详情最多 50 条。

## 8. 多端界面

- Web：dashboard 新增目标总览与详情，展示状态、有依据的进度/当前阶段、最近进展、下一步、困难和历史；提供讨论、暂停/恢复、完成、归档。
- Windows：Tauri 新增 `get_goals`、`get_goal_detail`、`set_goal_status`，账号面板展示目标列表、详情和状态操作。
- 微信小程序：新增 goals 区块，支持列表、详情、讨论预填和状态操作；`wx.request` 不支持 PATCH，因此使用 PUT 别名。

三端不各自实现进度公式。

## 9. 与习惯/能力量化的关系

- 目标完成不直接增加能力或习惯分数。
- 目标暂停不等于能力衰退。
- 目标进展证据与 WorkEvidence、HabitEvent 分开存储、分开去重。
- 目标执行中产生的真实能力证据仍走现有成长证据通道。
- GoalLink 只保存关系，不复制评分引擎。

## 10. 部署与回滚

后续数据库验证阶段按顺序执行：

1. 备份数据库并确认可恢复。
2. 在测试库执行 `npm run db:deploy --workspace @stepmark/web`。
3. 验证五张新表、枚举、外键、部分唯一索引和用户级联删除。
4. 执行目标创建、进展、计划扩展、更正、撤回、跨用户隔离和并发测试。
5. 验证无误后再部署应用。

应用回滚：停止新版本写入 → 恢复上一应用版本 → 保留新增表和字段 → 确认旧版本不受影响后再考虑删除新增对象。

本次未执行上述任何数据库操作，不能声称迁移、事务、并发或索引性能已经验证。
