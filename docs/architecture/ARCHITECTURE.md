# StepMark 运行架构

2026-12-12 核对。本文描述仓库内的运行路径。历史决策见 [ADR 0001](ADR/0001-modular-monolith-native-boundaries.md)，各模块的实现索引见 [README](README.md)，本轮验证范围见 [架构复核记录](../validation/architecture-2026-12-12/README.md)。

StepMark 采用模块化单体。三端复用 Web 的用户身份、写入用例和评分口径。Web 请求进程和后台 Worker 各自运行，持久任务通过 PostgreSQL 协调。原生计算由适配器启动，计算进程不访问用户数据库。

## 模块地图

表中服务端相对路径从 `apps/web/src/server` 起算。API 路由位于 `apps/web/src/app/api/v1`。

| 模块 | 入口 | 负责的边界与依赖 | 主要验证入口 |
| --- | --- | --- | --- |
| Windows 工作台 | `apps/desktop/ui/app.js`、`ability-summary.js` | Tauri 命令位于 `src-tauri/src/lib.rs`、`ai_workspace.rs`。会话、草稿和重试按账号隔离。摘要读 `measurement-evidence?view=summary`，详情打开 Web | `verify-desktop.test.mjs`、桌面 Rust 单测 |
| Web 工作台 | `app/dashboard/dashboard-client.tsx`、`assistant-chat-panel.tsx` | 聊天、独立页面和导航。客户端用 `use-ability-evidence.ts` 分开缓存摘要和详情，改变范围或账号时旧请求失效 | `dashboard-habits-async.test.ts`、`assistant-message-state.test.ts` |
| 微信小程序 | `apps/wechat-miniapp/pages/index`、`lib/api.js`、`pages/abilities` | 微信登录换取会话。列表、提醒和会话过期处理须属于当前读取。服务端决定可见数据和计算结果 | `api-client`、`assistant-stream`、`verify-layout`、`ability-coverage` |
| 身份、导出和删除 | `security.ts`、`auth`、`account`、`admin` 路由 | 受保护的请求由服务端解析身份。所有权、授权范围、限流和原站校验各有职责。导出走 `GET account/export?kind=…`，删除走 `POST account/delete` 并要求 Web 重新认证 | 账号与会话用例，以及另行授权的集成验证 |
| 对话与回执 | `assistant/route.ts`、`assistant-analysis.ts`、`assistant-execute.ts` | 对话依赖、授权、当前用户上下文、提案和事务执行。关联 `assistant-request-claim.ts`、`assistant-receipt.ts` 和 `assistant-conversation-jobs.ts` | `assistant-account-flow`、`assistant-completion`、`conversation-protocol` |
| 目标、习惯、行为 | `goals/index.ts`、`assistant-habit-actions.ts`、`habits` 和 `observations` 路由 | 阶段和进展按计划版本读写。完成、触发机会、启动感受各有证据。更正沿用原事件与版本并保留审计 | `goal-service`、`assistant-goal-correction`、`assistant-habit-replay` |
| 作品与评估 | `work-evidence-proposal.ts`、`work-evidence-store.ts`、`ability-assessment.ts` | 校验原话、归属、引用版本和本人贡献。原始报告与派生评价分离。更正影响评估内容时重新排队 | `ability-assessment-grounding`、`ability-performance-change` |
| 能力与预测 | `ability-growth-input.ts`、`ability-growth-state.ts`、`ability-growth-summary.ts` | 取证与快照归服务端。纯计算归 `packages/core/src`，共享响应归 `packages/contracts/src`。前瞻预测需可核对的事前记录与独立结算 | `ability-weekly-comparison`、`ability-task-coverage`、核心测试 |
| Worker 与原生计算 | `apps/web/scripts/run-model-fit-jobs.ts`、`model-fit-queue.ts` | 队列装配处理器，`model-fit/scheduler.ts` 调度，`model-fit/job-store.ts` 负责租约和有条件的状态更新。C17 习惯拟合和 Rust 研究计算通过 `native/` 调用 | `model-fit-queue`、`model-fit-worker-config`、原生适配器测试 |
| 持久化和 Windows 部署 | `apps/web/prisma/schema.prisma`、`db.ts`、`deploy/windows` | PostgreSQL 保存原始记录、回执、任务、审计及派生快照。安装资源与运行数据分离，路径见 [运行目录](RUNTIME_PATHS.md) | `deployment-contract`、`service-lifetime`、`loopback-health` |

## 一轮聊天如何变成可核对的表现

1. 客户端为本次请求生成标识。服务端根据已认证用户和请求标识查找回执、核对请求内容并协调并发。网络中断后先按原标识查询结果。流式回复到达不代表写入成功。
2. AI 只接收已授权的相关上下文，输出提案。服务端从本轮原话和可核对的上下文解析目标、日期、事件与作品。缺少必要指代时先澄清。写入和回执由服务端事务负责。对话分析、作品评估、能力重算可分别处于等待状态。
3. 习惯只记录已经知道的机会和执行情况。没有日期且没有可靠事件的感受保留未知日期。练习预测与实际表现分开。目标查询按用户、目标和计划版本核对当前阶段。
4. 已核对的作品通过来源引用进入评分。一次作品更正按版本取舍，同材料重新作答可以保留多次。能力分沿用 0–100，证据不足留空。只有相同评分条件下、两周都足够的同类任务参与周变化。
5. 书面表达的材料标记取自明确引用的题干或原文。核心在去重后先查该能力的完整合格历史，再取周窗口。历史辅助作答也能证明材料出现过。材料标记不进入正式分数或表现版本哈希。详情只显示匹配作答的分类次数，摘要和聊天不获得内部材料标识。缺少可核对材料、仅有旧快照或正在重算时，省略标记。

## 进程与依赖约束

- `packages/core` 独立于 Next.js、Prisma、HTTP 和模型供应商。跨包使用已声明的公共出口。执行 `npm run test:boundaries --workspace @stepmark/web` 检查依赖图。
- 模型供应商不能直接写入用户记录。新独立作答、同一作答更正和重算旧作答分别处理。可撤销的个人建模授权与普通登录分开检查。接入外部聊天产品需要显式绑定身份和授权，参见 [账户关联](ACCOUNT_LINKING_PLAN.md)。
- Worker 按领取版本、租约和取消状态写回。新更正合并后，旧版本的失败或延期不能耗尽新版本的重试。每日任务额度按领取时的 UTC 日计算。习惯与作品的发生日按用户本地日计算。
- `model-fit-worker-config.ts` 的批量、并发任务数和每任务计算线程数默认分别为 3、1、1，实际还受资源上限约束。聊天等待和原生计算使用不同的并发控制。研究结果进入正式评分前需要独立验证。参见 [原生计算](NATIVE_COMPUTE.md)。
- 根目录 `npm test` 运行共享核心测试，`npm run build` 构建 Web。两条命令都无法覆盖桌面、小程序、原生引擎或完整安装。迁移和数据库集成验收另行安排。
