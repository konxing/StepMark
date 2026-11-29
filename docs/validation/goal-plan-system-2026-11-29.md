# 目标与计划系统验收记录

日期：2026-11-29

## 1. 验证范围与约束

本次只执行 TypeScript 类型检查、纯业务单元测试、Mock 事务测试、静态界面契约检查、AI 真实服务连通与结构化输出测试、生产构建、生产依赖审计和 Prisma 静态校验。

遵照用户明确要求，以下操作全部未执行：连接生产或测试 PostgreSQL、创建测试数据库、执行 Prisma migrate/deploy、数据库 Seed、数据库集成测试、数据库压力测试、修改或删除已有数据库数据。

因此，本文件中的“通过”仅代表所列非数据库检查通过，不代表真实数据库、事务、并发或迁移已验证。本页记录非数据库验收。

## 2. 已实现内容

- Goal、GoalStage、GoalProgressEvidence、GoalPlanRevision、GoalLink 的 Prisma 模型、关联、索引和手写迁移 SQL。
- 目标创建、列表、详情、状态、证据、更正/撤回、计划调整、关联管理 API。
- 现有 assistant 单次 AI 调用中的结构化 goalAction、真实性/归属/日期/引用授权和事务执行。
- 数量型、阶段加权、知识掌握和开放目标的统一 core 进度计算。
- 计划版本、稳定 stageKey、已完成成果保留和进度重算。
- 目标列表分页、详情上限、AI 上下文批量读取与 owner 限定。
- Web、Windows、微信小程序的目标列表/详情和状态操作；PUT 别名兼容 wx.request。
- 账户数据导出包含五类目标数据。
- README、架构文档、API/部署说明和本验收记录。

## 3. 已执行检查

| 检查                     | 结果                    | 说明                                                |
| ------------------------ | ----------------------- | --------------------------------------------------- |
| core 单元测试            | 通过：192 pass / 0 fail | 含数量、阶段、掌握与开放目标计算                                |
| Web 非数据库逻辑测试     | 与静态目标测试合计 97 项通过  | 契约、授权、Mock 事务服务等；明确排除数据库集成文件 |
| Web 静态目标测试         | 计入上行  | API 路由、导出、Web UI 契约                         |
| 微信小程序测试           | 通过：9 pass / 0 fail   | 5 个页面/交互 + 4 个 API 客户端测试                 |
| Windows 桌面静态测试     | 通过：6 pass / 0 fail   | 目标命令、视图和账号事件                            |
| 完整 TypeScript 类型检查 | 通过                    | Web/workspace 类型检查                              |
| 真实 AI 目标烟测         | 通过：9/9               | 三个场景连续重复三轮                      |
| Prisma validate          | 通过                    | 仅静态校验，未连接数据库                            |
| 生产构建                 | 通过                    | Next.js 构建；最终代码已重跑                        |
| 生产依赖审计             | 通过                    | npm audit --omit=dev，0 个生产漏洞                  |
| Git diff --check         | 通过                    | 无空白错误                                          |

真实 AI 测试命令：`npm run check:goals:ai --workspace @stepmark/web`。它复用现有 DeepSeek 网关与网络配置，不访问数据库。

测试入口审计说明：首次 Web 批次清单误包含了 `evidence-revision.test.ts`、`quant-migration.test.ts` 和 `quant-model-schema.test.ts` 三个数据库集成文件。它们在模块加载时因缺少 `DATABASE_URL` 触发了数据库访问保护，未建立连接、未执行查询或迁移；随后已用明确排除这三个文件的 10 文件清单重跑，58 项全部通过。该失败不计为数据库验证通过。

## 4. 22 条核心逻辑验收映射

| #   | 验收项                        | 证据                                                                                           | 本次结论              |
| --- | ----------------------------- | ---------------------------------------------------------------------------------------------- | --------------------- |
| 1   | 明确记录目标生成合法创建操作  | assistant-goal-command、assistant-goal-flow；真实 AI 明确创建用例                              | 通过（Mock/真实 AI）  |
| 2   | 讨论想法不错误建目标          | 授权测试拒绝普通讨论、疑问、假设；真实 AI 假设用例                                             | 通过                  |
| 3   | 简单目标不强制拆阶段          | goalCreateSchema 拒绝 simple+stages；创建授权允许 stages=null                                  | 通过                  |
| 4   | 长期目标生成可执行阶段计划    | goalAction stages schema；计划服务；plan 扩展 Mock 测试                                        | 通过（Mock）          |
| 5   | 阶段具有明确完成标准          | contracts 中 completionCriterion；保存/重算读取该字段                                          | 通过（契约/代码审查） |
| 6   | 多轮省略表达关联目标          | authorizeGoalAction 使用历史标题解析指代，但当前消息必须授权；assistant-goal-flow              | 通过                  |
| 7   | 自然反馈转换为正确更新        | 真实 AI 进展用例；recordGoalProgress；绝对/增量授权测试                                        | 通过                  |
| 8   | 重复反馈不重复累计            | 唯一约束 `(goalId,requestId,messageDigest)`；Mock 重放测试                                     | 通过（Mock）          |
| 9   | 未来计划不记为完成            | nonActualProgress/hypothetical 拒绝测试                                                        | 通过                  |
| 10  | 读完章节不等于知识掌握        | understandingLevel 必须提供；masterySummary 与阅读证据分离；core 测试                          | 通过                  |
| 11  | 更正后正确重算                | correctGoalEvidence 创建 superseding 证据；Mock 更正/撤回测试                                  | 通过（Mock）          |
| 12  | 范围扩大保留已完成成果        | 阶段按稳定 stageKey 回链；Mock 50%→25% 且 completedStages=1                                    | 通过（Mock）          |
| 13  | 暂停不判为失败                | 状态机与 changeGoalStatus；暂停/恢复 Mock 历史测试                                             | 通过（Mock）          |
| 14  | 长期无反馈不自动取消          | 无后台自动状态迁移代码；状态只能由显式操作改变                                                 | 通过（代码审查）      |
| 15  | 恢复保留历史                  | 状态变更只写 revision/审计/证据，不删除旧数据；Mock 测试                                       | 通过（Mock）          |
| 16  | 非法 AI 操作被拒绝            | 严格 Zod schema、置信度、意图、阶段键重复、引用原文、状态意图测试                              | 通过                  |
| 17  | 用户归属校验正确              | 所有 goal service 查询 owner 限定；关联目标 owner 校验；Mock 外部目标拒绝                      | 通过（Mock）          |
| 18  | 目标完成不直接改习惯/能力评分 | 目标表与评分引擎隔离；executeGoalAction 无 habit/ability 分数写入；静态/代码审查               | 通过                  |
| 19  | 同一证据不重复影响同一指标    | requestId+digest 去重；证据更正/撤回状态；core 只计算 active 证据                              | 通过（Mock/单元）     |
| 20  | 多端统一进度规则              | 客户端仅消费服务端派生进度；静态测试禁止本地虚构 percentage                                    | 通过（静态）          |
| 21  | AI 不可用仍可查询/手动管理    | GET/manual POST/PATCH/PUT 独立于 assistant provider；无 AI 依赖的路由和客户端路径              | 通过（代码审查）      |
| 22  | 写失败不虚假报告保存          | API await 事务成功后才返回 goal；Mock 写失败传播测试；assistant 返回前 await executeGoalAction | 通过（Mock）          |

## 5. 最终代码审查修复

独立审查任务未及时返回，已停止并改为逐段直接核对。审查发现并修复：

- AI `stageKey` 未映射到阶段证据：现按当前计划版本解析为 stageId，未知阶段拒绝。
- 计划更新只检查当前版本阶段：现通过全部阶段版本回溯稳定 stageKey，禁止删除任何有证据的阶段。
- 完成状态推断错误：现仅对 staged 目标根据阶段证据推断完成，数量目标的大数值不会误判阶段完成。
- 能力关联缺少归属校验： habit、ability、work_evidence 均校验同一用户，缺失校验器时拒绝写入。
- 计划更新缺少冲突检测：手动 API 必须传 expectedRevision；AI 从 ownedGoals 复制 revision，陈旧版本拒绝。
- 阶段验收标准可缺失：共享契约、AI schema 和服务层均要求非空 completionCriterion。
- 进度值与绝对/增量类型可单独出现：写入和更正时强制配对。
- 旧版本 stage_complete 可能修改历史阶段：现只更新当前计划版本阶段。

对应 Mock、契约和授权测试均已加入Web 非数据库回归。

## 6. 进度与授权回归点

- 210/500 = 42%；无证据返回 null；非法 total 返回 null。
- 绝对 210 + 后续 delta 5 = 215/500 = 43%，结果限制在总量内。
- 无权重阶段只返回阶段数量，不返回百分比。
- 计划增加阶段后允许百分比下降，旧阶段证据仍有效。
- “已经完成第一章”不能触发整个目标 COMPLETED。
- 重复 stageKey、无关联意图的 link、未来/假设/第三人称进展均被拒绝。
- “今天/昨天”使用客户端校验后的 localDate，按 day 精度保存；未知日期不伪造 occurredAt。

## 7. 尚未验证（明确保留）

以下项目均未执行，不能标记为通过：

1. 实际 PostgreSQL 连接与认证。
2. migration 在真实数据库的执行、约束建立和回滚。
3. 目标/阶段/证据/版本/关联的真实持久化与重启后读取。
4. Prisma 事务在真实数据库中的原子性、隔离级别和死锁行为。
5. 并发创建、并发进度、revision 冲突和幂等唯一约束的真实行为。
6. 部分唯一索引、外键、级联删除和 SetNull 的真实数据库行为。
7. owner 隔离、链接目标校验的数据库集成测试。
8. 索引性能、查询计划、N+1 的实际表现与数据库压力测试。
9. 完整 Web→API→数据库→AI→多端界面的端到端业务流程。
10. Windows 真机界面、微信开发者工具/真机、真实移动屏幕和视觉截图验收。
11. 真实数据库失败注入下的完整 API 端到端验证。

## 8. 后续数据库阶段建议

1. 使用独立测试库，先备份并验证恢复。
2. 执行 `npx prisma validate` 后运行 `npm run db:deploy --workspace @stepmark/web`。
3. 检查枚举、五张表、外键、唯一约束和 `Goal_userId_active_title_key`。
4. 完成创建→进展→重算→计划扩展→更正→撤回→状态→关联→账号切换流程。
5. 验证跨用户读写拒绝、并发幂等、revision 冲突、事务回滚和写失败不返回成功。
6. 执行小规模查询计划和索引检查，再进行压力测试。
7. 完成三端真机/开发者工具验收后再发布。
