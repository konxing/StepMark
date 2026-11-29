# StepMark 量化升级 P1 验证记录

日期：2026-11-29
范围：本地 `E:\StepMark` 工作树
Git：未提交、未推送、未创建 PR。

## 已实现

- `ModelVersion`、`PersonalModelParameter`、`QuantStateSnapshot`、`ModelValidationRun` Prisma 模型与迁移 SQL。
- 双向习惯状态空间：强化、衰退、恢复、沉默不确定性增长。
- 动态能力状态空间：未校准任务拒绝条件更新。
- 全局/用户/主题三级部分汇聚与可辨识性检查。
- 时间前移、基线对照、聚类 Bootstrap 和模型晋级判定。
- 个人习惯离线拟合 core 与 `fit:personal` 脚本。
- 模型注册、shadow 快照、证据变更失效；ACTIVE 个人参数接入在线 shadow 状态，更正/删除触发 `PENDING_REFIT`。
- 模型摘要 API 与需重新认证的回滚 API。

## 实际执行结果

| 检查                                            | 结果                                                                                   |
| ----------------------------------------------- | -------------------------------------------------------------------------------------- |
| `npm run test`                                  | 175/175 core 测试通过                                                                  |
| `npm run typecheck`                             | 通过                                                                                   |
| `npm run build`                                 | Next.js 16.4.6 生产构建通过                                                            |
| `npm run audit:prod`                            | 0 个生产依赖漏洞                                                                       |
| `npx prisma validate`                           | P0/P1 schema 有效                                                                      |
| `npm run db:generate --workspace @stepmark/web` | Prisma Client 生成成功                                                                 |
| `fit-personal-models` 无参数 CLI 检查           | 正确返回 usage，退出码 2                                                               |
| `npm run check:ai --workspace @stepmark/web`    | 真实 DeepSeek 连通性通过，约 1039 ms                                                   |
| `check-assistant-context.ts` 真实 AI 三组测试   | 通过；多轮省略正确关联晚间阅读且日期保持未知；假设句未写入；AI 辅助贡献提取到 1 条证据 |
| PostgreSQL 迁移/集成测试                        | 按用户要求暂不执行                                                                     |

## 真实 AI 观察

- 初次测试中，DeepSeek 将“基本不用了”误判为 `record_opportunity`；服务端安全拒绝，未产生错误写入。
- 修正系统提示词后，模型返回 `record_reflection`，服务端关联到“晚间阅读”，`when=null`。
- 假设性“不要真的记录”句子返回普通聊天，不写量化记录。
- AI 辅助起草、本人核对事实的句子返回 1 条成长证据提议，仍需服务端 grounding 和用户确认。

## 未执行与边界

- 按用户要求，不运行数据库迁移、数据库集成测试或持久化脚本。
- `fit:personal` 的数据库事务路径仅有类型检查，未做运行时验收。
- 回滚 API 仅有类型检查，未做真实账户/数据库验收。
- 复杂模型没有真实 StepMark 用户数据验证，不得作为正式能力分或习惯形成概率。
- P2 的 GRM 恢复和有序状态空间合成研究已完成；半衰期与滞后关联仍因缺少许可个体数据未运行。
