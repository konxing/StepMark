# StepMark 模块索引

更新时间：2026-12-01。本文描述当前代码；研究模型的数学实现、应用接入和真实数据效度分别判断。

## 依赖规则

允许方向为 `API/客户端 -> 应用用例 -> AI 编排或领域公开接口 -> 端口契约`。Prisma、AI Provider 与 C/Rust 进程适配器实现端口，由组合根注入。

- `packages/core` 与 `native-research` 不依赖 Next.js、Prisma、Provider SDK、HTTP 或数据库。
- 路由不导入具体原生适配器，不同步执行拟合或研究计算。
- AI 只产生有界结构化提案；持久化、授权、采纳和晋级由应用层确定性规则决定。
- 跨习惯与能力的数据组合由应用 repository/协调器负责，领域实现不得互相导入内部函数。
- 可执行模型与 pending 模型分开；研究结果保持 `adoptionAllowed:false`。

自动门禁：`npm run test:boundaries --workspace @stepmark/web`，最终 3/3。测试位于 `apps/web/test/module-boundaries.test.mjs`，使用 TypeScript AST 检查 TS 导入，并检查 Rust/C 的基础设施依赖。

## 公共接口与组合根

- `apps/web/src/server/native/native-compute-port.ts:14` 定义 `NativeExecutionTrace`，`:28` 定义 `NativeComputePort<Request, Result>`；`native-process.ts` 实现固定二进制、hash、无 shell、UTF-8 JSON Lines、8 MiB 帧、独立 timeout/cancel、持久 session 与资源监控。
- `apps/web/src/server/model-engines.ts:56` 是统一模型 DTO 注册表；`research/research-job-definitions.ts:36` 描述持久化 job 到实际模型/mode 的映射。
- `apps/web/src/server/model-fit-queue.ts:836` 是共享 Worker 主体；`research/research-runner.ts:22` 按注册能力分派，不含模型公式分支。
- `apps/web/src/server/habit-model-fit-service.ts:264` 是线上路由、Worker 与写入型 CLI 共用的习惯拟合服务；`native/habit-fit-runtime.ts:12` 是同一个 C17/显式 TS runtime 工厂。

详见 `NATIVE_COMPUTE.md`。

## 当前文件到模块的映射

| 逻辑模块 | 当前公共入口/文件 | 所有权与依赖 | 独立验证与当前状态 |
|---|---|---|---|
| AI 认知与编排 | `assistant-provider.ts`、`habit-model-fit-ai.ts`、`research/research-ai-planner.ts` | 只生成结构化提案；不直接写库或执行代码 | 习惯优化/误差反馈、真实 describe 能力交集上的选择已接入；真实 Provider 有界验收 4 次调用 PASS |
| 证据与测量 | `quant-snapshots.ts`、`ability-evidence.ts`、`research/ability-research-repository.ts` | owner、来源、授权、观测时间、量规和修订 | B06 真实 Rust/Worker/DB/GET/UI 链完成；真实用户效度未验证 |
| 习惯领域 | `habit-fit-engine.ts`；`packages/core/src/habit-state-space.ts`、`personal-fitting.ts`、`model-validation.ts` | TS 编排与数值参考；领域不依赖 Web/DB | 默认 Worker/CLI 使用真实 C17；仅显式 `HABIT_FIT_ENGINE=ts` 回滚；前向 forecast 如实标识 TS |
| 能力领域 | `ability-research-service.ts`、`research/` | owner 证据 DTO、规划与研究用例；依赖公共原生端口 | B06/B10 真实 Worker、revision、owner GET 与面板已接入 |
| Rust 研究计算 | `packages/core/native-research/src/lib.rs:19` bytes 入口、`:65` value 入口；薄 `main.rs`、registry/protocol/result | 九种原生模型，六种已接应用；纯 stdin/stdout JSON Lines | B03 实链验证见 Codex 交接 |
| C17 数值计算 | `packages/core/native/include/stepmark_habit_fit.h:92`、`habit_fit.c`、`validation.c`、`fit_batch.c`、`protocol.c`、`runtime.c` | 公共 ABI、workspace、滚动验证、基线/Bootstrap、线程与计时；无 DB/AI/网络 | 数值等价、线程确定性、真实 Worker/DB、CLI dry-run 和性能矩阵通过 |
| 注册与生命周期 | `quant-models.ts`、`model-engines.ts`、`research/research-capabilities.ts` | code/version/role/status、实际引擎/mode/stage 与 adoption 门禁 | 六种模型接入应用、三种仍为应用 pending；研究模型均不可采用 |
| 预测与结算 | `prediction-record-service.ts`、`habit-model-fit-persistence.ts` | 前向签发、结算、修订失效与审计 | 实际签发日、双分布、精确输入 hash、幂等、MISSING/INVALID 和修订失效通过 |
| 队列与资源 | `model-fit-queue.ts`、`model-fit-worker-config.ts`、`scripts/run-model-fit-jobs.ts` | 持久任务、租约、fencing、批次与预算；不含模型公式 | queue unit 27/27；真实双进程/续期/fault/C17 10/10；原生生命周期/C17/Rust/基准 47/47 |
| 原生适配 | `native/native-compute-port.ts`、`native-process.ts`、`c-habit-fit-adapter.ts`、`rust-research-adapter.ts` | 公共契约、通用进程边界和严格 DTO validator | 6 类故障 PASS；session poison/replacement、独立排队取消、idle/close 与 monitor 回收通过 |
| 持久化 | `apps/web/prisma/schema.prisma`、`prisma/migrations/`、`src/server/db.ts` | owner 隔离、事务、版本和审计；无数值算法 | 28 个迁移、历史 ID/状态、并发、恢复和 owner 隔离通过 |
| API 与客户端 | `apps/web/src/app/api/v1/`、`src/app/dashboard/` | 认证、授权、薄 DTO 与展示；不直接启动原生进程 | B02/B04/B06/B10 有持久化 UI 投影；B08 复用 assistant 追问门禁。真实浏览器/设备未验收 |
| 独立科研验证 | `packages/core/scripts/ai-native-research-reference.py`、`ai-native-research-experiments.py` | NumPy/SciPy 独立参考；不是生产后端 | 参考 67/67；弱合成结果原样保留，不等于真实产品数据效度 |

## 研究垂直链

- B02：`dual-habit-research-*` → Worker/Rust → 持久化结果 → `habit-growth-panel.tsx`，启动与执行保持分维。
- B03：`hierarchical-habit-*` → 已审批主题和转移 → 同一 Worker/Rust → 冻结预测与独立评分 → owner fit GET。
- B04：`prediction-fusion-*` → Worker/Rust → `habit-model-fit-panel.tsx`，只消费冻结的样本外候选；同 modelCode 的 INCUMBENT/CANDIDATE 以角色形成不同 candidateId，select-only INSUFFICIENT 保留原因代码。
- B06：measurement/volatility repository/service/projection → owner GET → `measurement-evidence-panel.tsx`；AI 只在真实能力中提议选择，两种模式均有持久化 UI 投影。
- B08：assistant POST 持久化 input/job → Worker/Rust → `evidence-utility-read.ts` 的 null/no_action/ask → 原 follow-up gate；不发明 posterior 或第二套问题 UI。
- B10：WorkEvidence 创建/更正/删除重开受影响 revision → lagged Worker/Rust → `research/habit-ability/route.ts:15` → `habit-ability-research-panel.tsx`；单 owner 可显示配对误差，跨参与者区间不足时保持空值，过程失败与证据不足分离。

B05/B07/B09 已有千问 Rust 原生实现，应用注册仍为 pending。助手研究授权契约见 [AI 核心](AI_CORE.md)。B03 的专用研究入口见 [数据流](DATA_FLOW.md)。所有研究输出保持 `adoptionAllowed:false`，正式评分沿用应用基线。

## 已知边界

1. Windows RSS 是轮询采样后终止，不是操作系统地址空间硬上限；Linux procfs/构建未在本机验收。
2. 当前 Windows 环境缺 Rust `rustfmt`；C 的 MSYS2 ASan/UBSan 链接不可用。Linux/部署镜像按用户最新要求延后，Dockerfile/Compose 未在本轮改动。
3. 真实浏览器、桌面安装、微信开发者工具/真机和真实科研数据效度未由静态、mock、合成或 route-level 测试替代。
4. 两个历史迁移的完整 `CASE` 显式转换、`PredictionRecord.id @db.Text` 和索引 reconciling 已在本地修复并由隔离库验证。

数据流、原生接口与升级操作分别见 `DATA_FLOW.md`、`NATIVE_COMPUTE.md`、`MODEL_UPGRADE.md`。实际结果见 `docs/engineering/AI_NATIVE_INTEGRATION_REPORT.md` 与 `V3_2_COMPLETION_AUDIT.md`。
