# StepMark 量化升级 P0 验证记录

日期：2026-11-29
范围：本地 `E:\StepMark` 工作树
Git：未创建提交、未推送、未创建 PR；验证时 HEAD 为 `d286e25`。

## 已实现

- 共享 Zod 契约：多轮历史、时间精度、辅助程度、审核状态、机会状态、执行自动化和证据更正。
- core：GRM/有序指标、习惯动态基线、四项能力行为锚定与证据状态。
- 助手：限长会话历史、省略表达关联、可选澄清追问；历史不能单独授权写入。
- 数据：Prisma schema 与兼容迁移 SQL；旧布尔字段保留，新增 `outcomeState`、provenance、review、assistance、revision 字段。
- API：习惯进度返回 `dynamics` 与 `legacyProgress`；测量证据返回四项 `abilities`，继续 `theta=null`。
- Web：习惯动态维度为主、legacy 综合分为折叠历史；能力行为证据卡片。
- 微信：发送最近对话上下文，保留既有 bearer/PUT 兼容。
- 证据更正：反思与成长证据 revision/CAS、审计日志、导出字段。

## 实际执行结果

| 检查                                                               | 结果                                            |
| ------------------------------------------------------------------ | ----------------------------------------------- |
| `npm run test`                                                     | 132/132 core 测试通过                           |
| Web 非数据库测试（contracts/context/provider/adapters/completion） | 18/18 通过                                      |
| 微信 transport/layout 测试                                         | 8/8 通过                                        |
| `npm run typecheck`                                                | 通过                                            |
| `npm run build`                                                    | Next.js 16.4.6 生产构建通过                     |
| `npm run audit:prod`                                               | 0 个生产依赖漏洞                                |
| `npx prisma validate`                                              | schema 有效                                     |
| `npm run db:generate --workspace @stepmark/web`                    | Prisma Client 7.10.1 生成成功                   |
| `npm run db:deploy --workspace @stepmark/web`                      | 阻塞：PostgreSQL `P1010 User was denied access` |
| `quant-migration.test.ts`、`evidence-revision.test.ts`             | 未运行：缺少可用 `DATABASE_URL`/测试库          |
| 完整 `test:integration`                                            | 未运行：同一数据库阻塞                          |

## 数据库兼容性

- 迁移 `20261128120000_quant_evidence_fields` 只新增字段、枚举和索引。
- 现有 `HabitEvent.eligible/completed` 保留；历史行按旧值回填 `outcomeState`。
- 新代码对旧行使用布尔值派生状态；显式 `UNKNOWN` 与旧 `MISSED` 可区分。
- 新字段可空或有安全默认值；没有删除或重写历史用户数据。
- 回滚需要在新代码停止写入后，按部署文档移除新增列/索引/枚举；本环境未执行回滚演练。

## 未完成与边界

- 需要可用 PostgreSQL 测试数据库后执行迁移、跨用户、陈旧版本、审计和完整集成测试。
- 尚未执行真实 AI 多轮端到端测试、微信真机和 Windows 真机验收。
- 执行自动化的直接 UI 输入和成长证据人工确认 UI 已补齐；真实设备交互仍需人工验收。
- P1 个人参数、状态快照、模型验证与回滚机制尚未实现。
- P2 GRM/状态空间/动态 IRT/半衰期/滞后关联研究尚未实现。
- 当前能力结果均为行为证据，不是校准能力分；习惯动态基线不是心理测量学效度证明。
