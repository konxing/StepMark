# StepMark 核心量化升级最终验收审计

日期：2026-11-29
工作树：`E:\StepMark`
Git 基线：`d286e25`
交付范围为 GitHub main 的代码和非数据库验证。

## 1. 验收结论

当前已完成 P0/P1/P2 的代码、迁移、研究脚本、文档和非数据库验证。独立代码审查发现的问题已修复并回归；复杂模型仍保持研究或 shadow 状态，不因合成实验通过而晋级。PostgreSQL 运行时验收按用户要求未执行，因此本结论不等于数据库或生产发布验收。

已明确不声称完成的事项：

- PostgreSQL 迁移和数据库集成测试按用户要求暂不执行。
- 真实用户心理测量效度、跨语言等值性和人群常模尚未建立。
- P2 半衰期与习惯—能力滞后关联未在真实个体数据上运行。
- 微信真机、Windows 真机、生产部署、代码签名和合规验收未执行。
- 数据库运行验收和生产部署留待独立阶段。

## 2. 任务书章节到工件

| 任务书章节             | 主要工件                                                                                           | 状态                                         |
| ---------------------- | -------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| 一、目标与原则         | `README.md`、设计规格、core/server 分层                                                            | 已实现                                       |
| 二、六模块架构         | assistant、evidence adapter、habit/ability model、parameter、validation 模块                       | 已实现                                       |
| 三、AI 对话与证据      | `assistant-provider.ts`、`assistant-command.ts`、`assistant-execute.ts`、 provenance/revision 字段 | 已实现，真实 AI 冒烟通过                     |
| 四、习惯量化           | `habit-dynamics.ts`、`habit-state-space.ts`、四态 `HabitEvent`、生命周期/趋势                      | 已实现                                       |
| 五、能力量化           | `ability-evidence.ts`、`ability-state-space.ts`、四项行为锚定                                      | 已实现，未校准 theta 保持 null               |
| 六、能力保持/衰退/恢复 | 动态能力不确定性、半衰期研究模块                                                                   | 已实现研究层                                 |
| 七、习惯—能力关联      | 现有 `HabitAssociation`、`research-habit-ability.ts`                                               | 已实现研究层，无固定换算                     |
| 八、个体化参数         | `personal-parameters.ts`、`personal-fitting.ts`、四张模型表、离线脚本、回滚 API                    | 已实现                                       |
| 九、研究依据           | `RESEARCH_AND_FORMULAS.md`、数据目录与权利门禁                                                     | 已更新                                       |
| 十、公开数据验证       | catalog checker、研究脚本、模型对照报告                                                            | 已运行外部 SRBAI 预测比较；复杂能力模型仍缺适用效标                 |
| 十一、18 项回归        | core/Web 单元测试与保留的数据库集成测试                                                            | 非数据库部分通过；数据库部分按用户要求未运行 |
| 十二、工程要求         | Prisma 迁移、幂等、用户隔离、资源上限、文档                                                        | 已实现，数据库运行时未验收                   |
| 十三、实施顺序         | P0/P1/P2 三份计划                                                                                  | 已按顺序执行                                 |
| 十四、反向优化准入     | `ModelStatus`、`decideModelPromotion`、验证运行、回滚                                              | 已实现                                       |
| 十五、交付             | README、模型文档、数据说明、对照报告、参数机制、部署/回滚说明                                      | 已提供迁移、技术文档及非数据库验证记录  |

## 3. 明确命名文件/模块核对

- `assistant-provider.ts`：支持限长历史、可选 followUp、真实 AI 测试。
- `assistant-command.ts`：历史只解析指代，不单独授权写入；未知日期保持未知。
- `assistant-habit-actions.ts`：复用现有习惯写入与幂等机制。
- `work-evidence.ts`：新增能力/辅助/审核字段选择。
- `work-evidence-store.ts`：复用现有去重、结果补全和用户串行化。
- `habit-progress.ts`：保留 legacy v3，不再作为唯一主指标。
- `habit-dynamics.ts`：新增启动/执行自动化、执行/情境稳定性、趋势、生命周期。
- `chat-automaticity.ts`：保留聊天自动性历史展示，不混入本人自评。
- `measurement-evidence.ts`：保留 E0 与未校准阻断。
- `ability-evidence.ts`：新增四能力行为锚定与证据状态。
- `habit-service.ts`：四态事件、直接自评读取、快照失效接入。
- `packages/core/scripts/`：新增 GRM、状态空间、半衰期、滞后关联、catalog、对照报告脚本。

## 4. 18 项回归映射

| 编号 | 场景                         | 证据                                                       |
| ---- | ---------------------------- | ---------------------------------------------------------- |
| 1    | 90 次强制执行不判定形成      | `habit-dynamics.test.ts`                                   |
| 2    | 少次数自然启动且证据有限     | `habit-dynamics.test.ts`                                   |
| 3    | 高自动化后启动困难           | `habit-dynamics.test.ts`                                   |
| 4    | 长期不聊天不扣分             | `habit-dynamics.test.ts`、`ability-state-space.test.ts`    |
| 5    | 无触发机会不算失败           | `habit-dynamics.test.ts`、adapter 测试                     |
| 6    | 恢复趋势                     | `habit-dynamics.test.ts`                                   |
| 7    | 单习惯衰退不直接判定能力下降 | `ability-evidence.test.ts`、模型边界                       |
| 8    | 多次可比任务下降             | `ability-evidence.test.ts`                                 |
| 9    | 单次错误不判定长期衰退       | `ability-evidence.test.ts`                                 |
| 10   | AI 辅助与用户贡献分离        | `ability-evidence.test.ts`、真实 AI 冒烟                   |
| 11   | 不同用户参数差异             | `personal-parameters.test.ts`、`habit-state-space.test.ts` |
| 12   | 同用户不同习惯参数独立       | 参数 scope 模型与 personal fitting                         |
| 13   | 数据不足退回基线             | `habit-state-space.test.ts`、`personal-fitting.test.ts`    |
| 14   | 新参数预测变差不替换         | `model-validation.test.ts`                                 |
| 15   | 多轮省略关联                 | `assistant-context.test.ts`、真实 AI 冒烟                  |
| 16   | 修改/撤回后重算              | revision/CAS、快照失效；数据库集成测试未运行               |
| 17   | 用户证据/能力/参数隔离       | owner-scoped 查询与回滚；数据库集成测试未运行              |
| 18   | AI 异常不生成虚假结果        | 现有 AI 网关测试与 fail-closed 路由；数据库集成测试未运行  |

## 5. 数据库兼容性

- 新增迁移：
  - `20261128120000_quant_evidence_fields`
  - `20261129100000_quant_model_tables`
  - `20261129120000_opportunity_state_corrections`
  - `20261129130000_reflection_observed_at`
  - `20261129140000_work_evidence_task_identity`
- 旧 `eligible/completed` 保留，历史 `outcomeState` 回填。
- 新字段可空或有安全默认值。
- 用户删除级联删除个人参数和状态快照。
- 回滚方案：停止新版本写入 → 恢复上一应用版本 → 保留新增表/字段 → 在确认无新数据依赖后删除新增列/索引/枚举。完整步骤见 `docs/architecture/QUANTIFICATION_DEPLOYMENT_2026-11-29.md`。
- 按用户要求，迁移未在 PostgreSQL 实际执行，运行时兼容性仍未验收。

## 6. 模型准入与回滚

- `RESEARCH`：只研究。
- `SHADOW`：计算但不作为正式结果。
- `ACTIVE`：只允许通过验证的模型。
- `RETIRED`：保留历史。
- 参数状态：`CANDIDATE`、`ACTIVE`、`REJECTED`、`SUPERSEDED`、`PENDING_REFIT`。
- 验证决策：`ADOPT`、`REJECT`、`INCONCLUSIVE`、`ROLLBACK`。
- 回滚 API 要求 Web 同源、重新输入密码和显式确认。

## 7. 实际验证证据

| 命令/检查                    | 结果                       |
| ---------------------------- | -------------------------- |
| `npm run test`               | 192/192 core 测试通过      |
| 非数据库 Web 回归            | 97/97 通过（包括目标与静态契约检查）                 |
| 微信 transport/layout        | 9/9 通过                   |
| P2 研究模型测试              | 19/19 通过                 |
| catalog/report 脚本测试      | 4/4 通过                   |
| `npm run typecheck`          | 通过                       |
| `npm run build`              | Next.js 16.4.6 构建通过    |
| `npm run audit:prod`         | 0 个生产依赖漏洞           |
| `npx prisma validate`        | schema 有效                |
| `npm run db:generate`        | Prisma Client 生成成功     |
| `npm run check:ai`           | 真实 DeepSeek 连通性通过   |
| `check-assistant-context.ts` | 三组真实 AI 冒烟通过       |
| `git diff --check`           | 通过                       |


## 8. 研究数据与模型报告

- 数据目录：10 个条目；1 个已取得聚合 fixture，5 个远程元数据已核验，3 个直接许可待核验。
- GRM 合成恢复（140 人拟合、60 名未见参与者留出）：discrimination MAE 0.20，threshold MAE 约 0.246，留出有序对数损失 1.2147。
- GRM 反例必须保留：同一留出集 weighted Kappa 仅 0.0047，接近随机一致；对数损失尚可不等于个体等级判别有效，不能据此宣称真实用户能力测量通过。
- 有序状态空间合成基准（70 人校准选参、30 名未见参与者时间前移评估）：候选有序对数损失 1.2526，优于 median 1.2847、EWMA 1.3069、last 1.4661；仅说明该合成设定下的预测优势。
- 半衰期真实数据：未运行。
- 习惯—能力滞后真实数据：未运行。
- 报告：`docs/validation/MODEL_COMPARISON_2026-11-29.md`。

## 9. 审查修复与未覆盖风险

- 独立代码审查发现的问题已处理：四态统计不把 UNKNOWN 算失败；个人拟合不使用留出目标；快照刷新与参数失效闭环；未知日期不伪造；能力证据需真实任务身份且用户不能自设 system_verified；P2 使用真正留出且公平曲线比较；历史不能单独授权执行写入；他人或引用内容不能保存为本人反思。
- ACTIVE 个人参数已接入在线习惯 shadow 状态；更正和删除会把参数置为 `PENDING_REFIT`，后续刷新前不使用陈旧参数。
- 未运行真实 PostgreSQL 集成测试，不能确认迁移、回滚 API 和快照失效的运行时行为。
- 未证明复杂模型在真实 StepMark 用户上优于简单基线。
- 未完成生产容量、真实网络、设备、合规和备份恢复验收。
