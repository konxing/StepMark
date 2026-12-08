# 独立自评按发生地自然日去重

本次补充修复以 `origin/main=1e288cc14400c26a114f62e15f8198f8715deaa2` 和本地 `df53eddb3a8391d50892a057d3514feef4af9962` 为核对基线；两者仍存在同一独立自评 UTC 分日缺陷。聊天/UI 的真实 A 阶段最终运行 SHA 为 `3919717`，使用日期修复前的已构建版本；本日期变更仅完成下述纯检查，不声称已在新 schema 的真实数据库或客户端运行。

## 复现与原因

`habitSelfRatingEvidence` 原先仅从关联事件的 `opportunityKey` 取本地日。独立自评的 `observedAt` 入库后只保留绝对时刻，原 offset 不再可恢复，核心在没有 `localDate` 时按 UTC 日去重。实际生产计分函数的纯调用可复现：

| UTC+8 的真实发生时间 | 原结果 | 修复后预期 |
| --- | --- | --- |
| 12/8 07:30 与 12/8 19:30 | 被当作 2 天，示例进度上限 80 | 1 个自评日，上限 65 |
| 12/8 23:30 与 12/9 07:30 | 被当作 1 天，示例进度上限 65 | 2 个自评日，上限 80 |

示例固定提供 500 次已记录完成和等级 4，以观察原有证据日上限；没有修改任何公式或门槛，不能把这些合成参数视为真实用户成长结果。

## 最小变更

- 新增可空的 `HabitReflection.observedLocalDate`，保存明确报告的 `YYYY-MM-DD` 发生日。迁移仅新增一列，无回填，不从 quote、createdAt、提交日或服务器时区补日期。
- POST 支持显式本地日；原始发生时间具有非零 offset 时可保留其日期。只有 Z / UTC 时间戳时不冒充知道本地日。
- PUT 仅明确时间/日期更正处理日期字段；备注、数值确认和同一时间重传保持原日。关联事件优先使用 `daily:` 或 `session:` 的事件日，独立自评与同日事件仍共用一天证据预算。
- 发生时间未知（没有 observedAt，或 timePrecision 为 unknown/period）的感受不以创建时间生成证据。已有 observedAt 且精度为 exact/day、但新字段为空的旧记录及兼容请求仍沿用 UTC fallback；这不表示知道其本地自然日，不批量改变旧结果。AI 来源、本人自评身份及置信门槛保持原样。
- Web 仅在用户勾选“此刻感受”时提交当前本地日；微信备用入口增加默认关闭、用户可见的“发生在今天”确认。不确认仍只保存未知日期感受。桌面原生代码没有独立手选自评 POST 入口，其列表读取沿用同一服务端进度；本次不扩建原生功能。

## 验证与迁移边界

必要纯检查通过真实 `readHabitGrowthSummaries → readHabitEstimateEvidence → habitSelfRatingEvidence → calculateHabitProgress` 调用链，数据库依赖为内存 stub；覆盖上述两组 UTC+8 时刻、同日 linked+independent、历史补录/确认/备注/重试、事件日优先、未知无日期及旧 UTC fallback。另核对动态摘要使用相同发生日。

实际结果：34 项相关纯检查全部通过，Web 类型检查通过，`git diff --check` 通过。新增回归为既有测试文件中的 4 项（服务端 3 项、微信 1 项），其余为相关既有检查。

| 命令（仓库根目录） | 实际结果 |
| --- | --- |
| `cd apps/web; node --import tsx --test --test-concurrency=1 test/habit-estimate-evidence.test.ts` | 4/4，使用内存 stub 的生产 reader 链，没有数据库连接。 |
| `cd apps/wechat-miniapp; node --test scripts/api-client.test.mjs` | 5/5，网络/页面对象均为纯模拟；明确今天才传本地日，未知与 linked 分支不传。 |
| `node --import tsx --test --test-concurrency=1 packages/core/test/habit-progress.test.ts packages/core/test/habit-dynamics.test.ts` | 25/25，原公式与证据门槛保持不变。 |
| `npm run typecheck --workspace @stepmark/web` | 通过。 |
| `npm run test:boundaries --workspace @stepmark/web` | 5/5，新增日期辅助模块没有引入依赖环。 |
| `npm run build --workspace @stepmark/web` | 生产构建通过；未启动该产物或对现有库应用迁移。 |

Web/桌面/微信的实际入口已经静态核对；本次未启动带新字段的服务，未声称新控件已做真人或实机验证。

迁移文件：`apps/web/prisma/migrations/20261209120000_habit_reflection_local_date/migration.sql`，只增加一个可空的 VARCHAR(10) 列。仅编写该迁移；未在现有隔离库或真实数据库执行，也未主动运行数据库专项测试。聊天真实验收结束且应用、Worker、隔离 PostgreSQL 正常停止后，已串行执行 Prisma 7.10.1 客户端类型生成；它不代表数据库已迁移。新 schema 的真实运行与迁移验收未发生，本报告不以此前 A 阶段结果替代它。
