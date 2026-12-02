# AI 核心数据流与故障路径

更新时间：2026-12-01。下列流程对应当前代码及最终真实 Worker/隔离 PostgreSQL 回归；合成与 route-level 证据不外推为真实用户效度或完整浏览器验收。

## 1. 模块依赖

```text
浏览器 / 小程序 / 桌面客户端
        │ 认证后的 HTTP 与薄 DTO
        ▼
API / 应用用例
        ├─ owner、授权、来源、时间、修订校验
        ├─ AI 编排：读取真实能力 → 有界结构化提案
        ├─ Repository：证据快照与入队
        ▼
持久化 ModelFitJob（PENDING / CLAIMED / 终态）
        │ 仅后台 Worker 领取
        ▼
模型注册与确定性门禁
        │ 显式 C17 / Rust / TS 执行器
        ▼
原生适配器 → 有界子进程 → 响应验证 → 精确 trace
        │
        ▼
带 lease token / revision 的事务提交
        ├─ 参数、验证、提案、预测和研究结果
        ├─ owner 读取持久化投影
        └─ 预测误差、漂移与新证据进入下一轮 AI 提案
```

依赖只能向端口和公开 DTO 方向前进。原生/Rust 数学模块不导入 Next.js、Prisma、Provider SDK、HTTP 或数据库。

## 2. 习惯证据到前向预测

1. 反思/事件路由在 owner 事务中保存证据及 revision，并使受影响的既有预测失效；HTTP 请求不执行重型拟合。
2. `enqueueHabitFitCheck` 校验 owner 和未归档 habit，以同日、同 habit、同模型 dedupe。新建和合并都返回真实 jobId/status/consentScope。
3. `processModelFitJobs` 在用户行锁下原子领取，使用 lease token、attempt 和 requestedRevision。一个用户串行，不同用户可由不同 Node 进程独立推进。
4. `runHabitModelFit` 读取同一证据快照。C17 为默认计算引擎，先 `prepare`，再按训练摘要和完整批次 `evaluate`；只有显式 `HABIT_FIT_ENGINE=ts` 才选择 TS 执行器。
5. AI 在授权仍存在时读取训练摘要、近期预测误差和真实可执行模型列表，只提议目标参数、搜索半径、重算策略和候选模型。请求其它真实研究模型不会把它冒充为当前可执行 fitter。
6. 应用层约束提案并执行相同验证、基线、Bootstrap 和晋级门禁。Provider 失败只取消该次 AI 提案，仍可执行同一引擎的数学评估；这不是原生失败后的 TS 回退。
7. 参数、验证、提案、双预测和任务完成在 Serializable 事务与 fencing 下提交。原生 request/response 文本、哈希、证据修订、参数版本、模型/引擎/协议版本写入任务。
8. incumbent/candidate 前向分布使用实际服务端 `issuedAtMs` 计算下一 UTC 日。当前这一步由 `ts-habit-state-space-v1` 计算，记录不会冒称由 C17 生成。

`fit-personal-models.ts` 不复制数值或 Worker manifest 逻辑，而与 Worker 共用 `runHabitModelFit` 和 `readHabitFitRuntime`。`--dry-run` 仍运行真实 C17，但以 `persist:false` 禁止参数、验证、预测和 AI 提案/失败写入；进程结束前显式 close 原生 session，再断开 DB。

## 3. 预测结算与误差反馈

- 签发以 `issuanceKey` 幂等；同键不同分布返回 `PREDICTION_ISSUANCE_CONFLICT`。
- `inputHash` 必须等于精确 `inputRevisionText` 的 SHA-256；仅格式正确的篡改值也会被拒绝。
- 结算只读取同 owner、同 habit 的已完成事件及证据修订。无标签先等待宽限期，之后为 `MISSING`；非法分布为 `INVALID`。
- 证据更正、删除和事件修订把受影响记录置为 `INVALIDATED`，保留原分布与损失，确保历史语义可解释。
- 近期验证和预测损失进入 AI 反馈；只有预先声明的漂移规则触发新任务，不因一条新证据直接晋级。

## 4. 研究模型流

统一入口为 `NativeComputePort` 和真实 `RustResearchAdapter`。应用 repository 负责把 owner 证据映射为研究 DTO，原生进程不读取数据库或原始聊天密钥。

已交付研究引擎能力包括 B02/B04/B06/B08/B10，五种均有统一 Worker/DB 实链；独立 fixture 不被当作应用验收。B03/B05/B07/B09 只保留 pending 元数据并返回 `UNSUPPORTED`。

| 模型 | 输入与修订 | owner 消费 |
|---|---|---|
| B02 dual | 习惯证据/事件生成持久化 inputPayload；canonical 修订同时包含实际 asOfMs 和有序 ratings；更正/删除重开受影响 revision；非空 locked 缺 SHA-256 时不续算 | fit 读取的 `researchJobs.dual` → `habit-growth-panel.tsx`，两个维度独立显示 |
| B04 fusion | 冻结、已结算且签发早于目标窗的候选；目标、尺度和版本不一致即拒绝；同 modelCode 双角色以 predictionRole 形成不同 candidateId；locked 缺 SHA-256 时不续算 | fit 读取的 `researchJobs.fusion` → `habit-model-fit-panel.tsx`；select-only INSUFFICIENT 和 reasonCodes 不消失，处理失败另行展示 |
| B06 volatility/measurement | 四能力独立证据、量规/校准/修订；planner 只能选择 describe 实交能力 | measurement GET 同时投影 measurement 与四项 volatility → `measurement-evidence-panel.tsx`；重算 request/response hash 并绑定 `response.result` 与持久化 result，过期 revision、篡改或非 OK 结果不会冒充 ready |
| B08 utility | 正常 assistant POST 写同 requestId 的 input/job；当前无受支持 posterior 时显式 `posteriorSupported:false` | read 区分 null/no_action/ask；ask 仍过既有 gate，no_action 禁止 provider 回退追问 |
| B10 lagged | WorkEvidence 创建、behaviorLevel 更正、删除只重开实际受影响 ability 的 owner/habit jobs；单 owner 显式 minimumParticipants=1，测试目标不足 8 个仍拒绝评分 | `research/habit-ability` GET → `habit-ability-research-panel.tsx`；不匹配 revision 的 DONE 不可读；单 owner 无跨参与者区间时保持 null；FAILED/CANCELLED/SKIPPED 不冒充证据不足 |

研究结果写 `ModelFitJob.result` 时，必须同时保留匹配的 modelCode/modelVersion、mode/stage、inputRevision、引擎版本和原生 trace。研究结果始终 `adoptionAllowed:false`，不能覆盖 `ability-behavior-evidence-v1` 等正式基线，也不能仅因损失降低而进入 ACTIVE。

assistant 首次响应的 `followUp` 通过 owner/request/digest/intent/旧 result CAS 合并进 receipt；不会用完整响应覆盖工作证据 receipt 的脱敏 reply。普通习惯操作仍保存并重放同一完整结果。

## 5. 并发、取消、失败和恢复

| 情况 | 确定性行为 |
|---|---|
| 两个 Worker 竞争 | PostgreSQL 状态/attempt 条件更新和用户行锁保证一次领取；预取后未实际 claim 不消耗批次额度，同用户冲突仍消耗额度以避免忙循环 |
| 运行中续租 | 默认每 30 秒用 leaseToken/attempt/requestedRevision/cancel 条件延长到期时间；settle 前停止并等待心跳，旧 token 不得续新 Worker 的租约 |
| 运行中出现新证据 | `requestedRevision` 增加；旧尝试提交后只重排仍匹配自身 lease 的新修订，不消费一次重试 |
| 旧 lease token 提交 | 更新数为零或 `JOB_LEASE_LOST`，不写新参数，也不能清除或覆盖新 attempt 已完成的 DONE 结果 |
| 收到 SIGINT/SIGTERM | 停止领取新任务；当前有界批次按既有语义结束 |
| 原生超时/取消/非法输出 | 仅终止所属子进程；任务记录有界错误并退避，保留旧有效状态 |
| 指定 C/Rust 不可用 | 任务失败/待重试，不静默改用 TS |
| AI Provider 不可用 | 记录受限失败摘要；授权和持久化门禁不变，可走确定性策略 |
| 用户撤权/取消 | 后续执行重新读取授权；取消标志使运行任务不能按原状态完成 |

`fitTimeoutMs` 对异步原生工作有真实子进程终止边界。`memoryBudgetMb` 仍不是 RSS 硬限制；CPU/RSS 资源隔离和满载聊天 P95 必须另测。

## 6. 在线读取原则

测量和习惯读取只取轻量统计或持久化结果，不在 GET 中同步运行 Rust/C 网格拟合。研究 UI 展示实际模型状态、尺度、校准、不确定性和证据数；无结果、证据不足和进程故障必须可区分。任何面板都不提供绕过 Worker、授权或晋级门禁的第二入口。
