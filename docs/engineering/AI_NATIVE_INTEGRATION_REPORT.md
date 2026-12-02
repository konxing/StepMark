# StepMark V3.2 工程集成与实际测试报告

日期：2026-12-01。工作区：`E:\StepMark`。HEAD 保持 `6f4b61dd29f6baf284b7fbdfd399b060ada6fc84`；未执行 Git commit/push，未启动或重启用户开发服务器，未连接生产数据库。

## 1. 证据口径

- **真实原生/真实数据库**：运行仓库中的 C17/Rust binary 与临时回环 PostgreSQL，不用 TS 重写或 mock 替代指定数学计算。
- **真实 Provider**：仅指 `acceptance-ai-provider.mjs` 通过应用既有配置发出的 4 次有界请求；路由测试中的固定 `fetch` 不冒充真实 Provider。
- **合成数据**：只证明工程行为和数值夹具，不证明真实用户效度、独立科研验证或模型可晋级。
- **route-level**：直接调用真实 Next.js route；没有 HTTP listener 时不写成完整 HTTP、浏览器或部署验收。
- 子代理报告只作为线索；下列结果均经主线程实际复跑或读取当前原始 JSON 复核。

## 2. 最终全量验证

| 范围 | 实际命令/入口 | 当前结果 | 边界 |
|---|---|---|---|
| Prisma 生成 | `npm run db:generate --workspace @stepmark/web` | PASS | 7.10.1，28 个迁移对应的最终 schema |
| Core 全量 | 根 `npm test` | **257/257** | 纯 Core/研究 DTO/TS 数值，不覆盖 Web/DB |
| 类型 | 根 `npm run typecheck` | Core、Contracts、Web 全通过 | 退出码 0 |
| 模块边界 | `npm run test:boundaries --workspace @stepmark/web` | **3/3** | AST 与原生依赖门禁 |
| 迁移 | `npm run test:migrations --workspace @stepmark/web` | **1/1；28 migrations** | 空库、旧状态、历史 TEXT prediction ID、schema 核对 |
| Web 集成 | `npm run test:integration --workspace @stepmark/web` | **394/394** | 同一临时回环 PostgreSQL；真实 C17/Rust 用例包含在内 |
| Web 静态/兼容 | `node --test apps/web/test/*.test.mjs` | **25/25** | 含模块边界、owner、模型晋级/回滚、多端契约 |
| Core 脚本 | `npm run test:scripts --workspace @stepmark/core` | **44/44** | 含 IPC 基准、科研数据门禁和统计工具 |
| Rust | `cargo test --locked --manifest-path packages/core/native-research/Cargo.toml` | **45/45** | 27 单元/模式 + 4 CLI + 10 config hash + 4 库边界 |
| Rust lint | `cargo clippy --locked ... --all-targets -- -D warnings` | PASS，零告警 | 本机已有 GNU 工具链；未安装新组件 |
| 真实 Rust 契约 | `node --import tsx packages/core/scripts/ai-native-research-verify.mjs` | **12/12 checks，22 次执行** | 该 fixture 脚本执行 5 个实装模型；4 个 pending 的真实 `UNSUPPORTED` 另见能力审计 |
| Python 独立参考 | `python -B .../ai-native-research-reference.py` | **67/67** | 数值参考，不是产品效度 |
| Python 合成实验 | `python -B .../ai-native-research-experiments.py` | 完成 | volatility exact 3/12、adjacent 10/12；lag truth 2/3、improved 3/3；fusion MAE 0.09788776211562149 |
| 原生生命周期/适配器/基准 | native-process + C17/Rust adapter + IPC benchmark tests | **47/47** | 真实二进制、session、身份、取消、RSS、DTO poison 和报告门禁 |
| 生产构建 | 根 `npm run build` | PASS | Next.js 16.4.6，43 个静态页面生成；无 dev server 启动 |

当前二进制与证据身份：

- Rust release SHA-256：`ddea94a3022dbd53e88474d2ddc470220004b7bab5b5115fb828d1789fcf8042`；真实 describe 和四个 pending 的逐项执行见 `docs/validation/v3.2/rust-capability-audit.json`。
- C17 SHA-256：`de385ce27f116b6be8879551a7af9c203ed879c621daa5efc5e1cc7bd3e7900b`；manifest 与实际文件一致。
- 性能报告：`docs/validation/evidence/habit-fit-ipc-performance.json`，SHA-256 `0d06506548e3caf7cbf24a862de80259ae97d56312c507fabba1d9921e1c1f72`。
- 聊天报告：`docs/validation/v3.2/chat-load.json`，SHA-256 `945e8952afa3de8cf2dc5a7fd40d87aadeb1fcc186e03d72ec6431b4fa5638e3`。
- 恢复报告：`docs/validation/v3.2/recovery.json`，SHA-256 `877b869dd6d091e8d99fb5cb62748daefd44023b6c625be530713ee19d504174`。
- Provider 报告：`docs/validation/v3.2/ai-provider.json`，SHA-256 `41c266cd418358ae9c9daeb7fd39a5e7f867a69959578b1997fd60e673818ff7`。

## 3. 五种 Rust 模型的真实应用链

统一路径为 `research-job-definitions.ts` / `research-capabilities.ts` → 持久化 `ModelFitJob.inputPayload` → `processModelFitJobs` → `research-runner.ts` → `RustResearchAdapter` → DTO/hash/revision 校验 → fenced DB result → owner 读取。注册表为 `model-engines.ts`，路由不直接启动原生进程。

| 模型 | 应用入口与持久化/展示 | 主线程证据 |
|---|---|---|
| B06 `ability-irt-research-v1` | `measurement-evidence/route.ts` 同时投影 measurement 与四项 volatility；`measurement-evidence-panel.tsx` 分区展示；AI planner 只从真实 describe 能力交集选择 | B06 聚焦 **14/14**，含真实 Worker/AI、volatility owner GET/UI、证据边界、跨 owner 隔离、非 OK 状态分离及 result/response/hash 篡改拒绝 |
| B10 `habit-ability-lag-v1` | WorkEvidence 创建/更正/删除重开受影响 owner/habit/ability revision；`research/habit-ability/route.ts` 与 `habit-ability-research-panel.tsx` | **13/13**，含单 owner 真实 select/score、RMSE/有效目标、精确 hash、未来/其他 owner 隔离及 FAILED/CANCELLED/SKIPPED 与证据不足分离 |
| B02 `habit-dual-v1` | dual repository/service、统一 Worker、`habit-growth-panel.tsx`；initiation/execution 分维 | 真实 DONE、owner GET、证据修订重跑和其他 owner 不可读 |
| B04 `stacking-time-v1` | fusion repository/service、统一 Worker、`habit-model-fit-panel.tsx`；只读冻结的样本外候选 | 与 B02 组合 **8/8**；真实 `issueHabitPredictions`/`resolveHabitPredictions` 生成同 modelCode 的 INCUMBENT/CANDIDATE，角色化 candidateId 唯一；select-only INSUFFICIENT 及 reasonCodes 可显示 |
| B08 `evidence-utility-v1` | 正常 assistant POST 持久化同 requestId 的 input/job；owner GET 投影；`evidence-utility-read.ts` 区分 null/no_action/ask，复用既有 follow-up gate | 生产 POST→DB→真实 Rust Worker→owner 消费、no_action veto、重放及 owner 隔离均含在最终集成中 |

B10 的产品调用显式 `minimumParticipants:1`，但不少于 8 个配对测试目标仍由 Rust 强制执行。单 owner 可得到本人基线/增强误差；跨参与者 cluster bootstrap 不足时 `improvementInterval95:null`、`interpretation:"insufficient_evidence"`，不得伪造区间或合并其他用户。`minimumParticipants:0` 仍为 INVALID，多人数学路径未改。

B08 当前 assistant 没有受支持的后验，因此明确写 `posteriorSupported:false`。DTO 中均匀数值只是 Rust 必填结构的非语义占位，真实 decide 返回 `POSTERIOR_UNSUPPORTED/no_action`；不得据此伪造 ask 或采用研究模型。首次响应只把 `followUp` 合并进既有 receipt，保留工作证据 receipt 的脱敏 reply，避免把用户原文重新写入持久结果。

## 4. C17、CLI、队列与故障隔离

- 最后一轮独立审查补了三项真实边界：`computeThreads` 在环境配置和直接 Worker 调用处都限制到原生协议上限 8；B02 的 canonical 输入修订包含实际 `asOfMs`，同证据不同时点不再共享结果身份；B02/B04 的 select 若给出非空 locked 参数却缺 64 位小写 `configHash`，应用立即失败且不执行后续 predict/score。三项均有 RED→GREEN；B02/B04 两文件 **12/12**、queue/config **30/30**，Rust 旧无 hash fixture 兼容测试 **10/10** 保持通过。
- `fit-personal-models.ts` 和 `run-model-fit-jobs.ts` 共用 `runHabitModelFit` 与 `native/habit-fit-runtime.ts`。真实 CLI/生产 Worker 文件 **4/4**：dry-run 有至少 2 条真实 C17 trace，参数/验证/预测/提案均为 0；非 dry-run 原子写入；生产 Worker CLI 实际启动两次，完成 rev1 后在新 revision 重启并继续 DONE；`--loop` 另经两轮摘要、`stop` 退出、新进程重启，以及启动入队失败时 stdin 未关闭也能退出等实测。
- 共享习惯服务 **29/29**；显式 `persist:false` 不谎报 applied，也不写 AI failure。
- `test:native:faults` 的进程退出、坏帧、错误版本、timeout、RSS、cancel **6 类 PASS**；原生组合 **47/47**。
- `test:db:concurrency` **10/10**：两个独立 OS Worker、同用户串行/不同用户并行、revision/attempt/lease fencing、运行中续期、过期恢复、取消、旧 lease 不得刷新新 DONE、真实 C17 提交。
- 竞态修复均有失败证据：旧 Worker 刷新新 DONE、stale selection 消耗批次额度均先 RED；最终只返还未实际 claim 的额度，同用户冲突仍消耗额度以避免忙循环。
- 模型替换 **2/2**：真实 TS/C17 共用队列与验证链；错误 pin fail closed；显式 TS 回滚保留 C17 历史，不自动晋级。
- 全量共享库曾复现生产 CLI 首轮 `completed:0`：前序测试遗留的两条 dual 重试任务占用了 `BATCH_SIZE=1`。该文件现与其他集成文件一致，在每个用例前取消遗留活动任务；真实 CLI/C17/rev1/rev2 断言未削弱，前序组合 116/116 和最终 394/394 均通过。

C17 数值对照保留：10 个 personal-fit 场景、232 个确定性 fit 响应、8 个线程等价响应；参数/SD/personal 最大差分别为 `4.440892098500626e-15`、`4.121702978920894e-15`、`2.6645352591003757e-15`。

## 5. 最终性能矩阵

原始报告：`docs/validation/evidence/habit-fit-ipc-performance.json`。每层 100 个计测任务、3 次预热；pure C/真实 IPC/真实 C17 Worker+DB/默认 TS Worker+DB 使用相同工作负载，canonical 业务结果与数值对照一致。

| 层 | P50 ms | P95 ms | P99 ms | 逐任务时延样本吞吐 jobs/s |
|---|---:|---:|---:|---:|
| pure C | 13.227300 | 15.124000 | 15.724700 | 74.622789 |
| JSON IPC | 15.472500 | 17.317400 | 18.100000 | 64.174510 |
| C17 Worker+DB | 44.328500 | 55.534600 | 67.106300 | 22.027836 |
| TS Worker+DB | 62.737400 | 66.351200 | 67.329200 | 15.883561 |

端到端 gate 使用整体 Worker 循环顺序吞吐，而非上表的逐任务时延倒数：

- C17 P95 `55.534600019454956 ms`，TS `66.35119986534119 ms`；P95 降低 **16.3020%**，子项 **FAIL**。
- C17 顺序吞吐 `21.493371025011886 jobs/s`，TS `15.731557953868672 jobs/s`；提高 **36.6258%**，子项 **PASS**。
- 任务书为 P95 或吞吐至少改善 25% 的 OR gate，因此本次总体 **PASS**，但 P95 子项失败明确保留。200 次计测 C 调用真实完成，无失败任务。
- 优化前 `habit-fit-ipc-performance.pre-session.json` 的 FAIL 与不利指标继续保留。顺序、非随机化测量不外推为饱和并发吞吐；CPU/RSS/序列化成本和采样覆盖见原始 JSON。

聊天报告：`docs/validation/v3.2/chat-load.json`。

- 真实 assistant route、鉴权、DB 与双独立 Node/C17 Worker；外部 Provider 仅为固定 25ms 合成响应。
- 空闲 P95 `49.040899991989136 ms`，满载 P95 `48.59879994392395 ms`，变化 **-0.9015%**，20% gate **PASS**。
- 两个 Worker 均 exit 0、被回收，停止时延 `43.3421 / 51.3957 ms`。
- 如实保留 32 次 `FIT_INPUTS_CHANGED_RETRY`、1 次 `TransactionWriteConflict` 和停止采样后的 **240** 个合成 PENDING；没有写成全部排空或零冲突。

## 6. 恢复与真实 AI

- `npm run test:db:recovery --workspace @stepmark/web` PASS。真实 `pg_dump`/`pg_restore` 到第二隔离数据库，28 个迁移及 11 类表逐行 canonical SHA-256 一致，含真实 C17 job、精确 request/response/evidence hash、参数、验证和 2 条前向预测。
- `npm run test:ai:provider --workspace @stepmark/web` PASS，真实 Provider `deepseek-flash` 共 4 次有界调用：1 次能力选择、1 次优化提案、2 次闭合预测误差分析。后续误差反馈改变了提案文本；Provider 不输出凭据或私人原文，不写 ACTIVE 或 adoption 状态。报告中的数学 `decision` 是确定性基线评估结果，不是 Provider 自行晋级。

## 7. 保留的非完成/不可验收边界

- B03/B05/B07/B09 **NOT_IMPLEMENTED**：只在 pending 元数据保留扩展接口，执行为 `UNSUPPORTED`。
- 所有研究模型继续 `adoptionAllowed:false`，不替代正式评分模型；合成恢复和真实 Provider 提案均不等于真实用户效度。
- 真实浏览器视觉/交互、桌面安装、微信开发者工具/真机、rustfmt、MSYS2 ASan/UBSan 未验收。Linux/部署镜像按用户要求延后，未修改 Dockerfile/Compose；现有 Compose 仍只有 maintenance，不宣称已接入模型 Worker。
- Windows RSS 是轮询采样后终止，不是 OS 地址空间硬上限；聊天是 route-level 固定延迟合成负载，不是生产网络或真实 Provider 压测。

## 8. 可复现入口

```text
npm run test:native:faults --workspace @stepmark/web
npm run test:db:concurrency --workspace @stepmark/web
npm run test:db:recovery --workspace @stepmark/web
npm run bench:v32 --workspace @stepmark/web
npm run bench:chat --workspace @stepmark/web
npm run test:ai:provider --workspace @stepmark/web
```

逐项 prompt-to-artifact 映射见 `docs/architecture/V3_2_COMPLETION_AUDIT.md`；模块、数据流、原生接口和升级操作见 `docs/architecture/`。
