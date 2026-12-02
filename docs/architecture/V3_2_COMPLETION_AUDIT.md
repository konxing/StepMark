# StepMark V3.2 逐项完成审计

审计日期：2026-12-01。结论：**本次授权的 Windows 本地工程工作已完成；Linux/部署镜像按用户最新要求延后，外部设备、真实用户科研效度及未实现的 B03/B05/B07/B09 均不属于已通过项。**

本文件把 `StepMark_V3.2_Kimi_K3.1_Pro_Task_A.md`、A00–A09、模块化验收和 13 条补充要求映射到当前工作树的文件、命令与原始报告。agent 自述、计划、静态检查、合成数据、mock Provider 或历史报告均不单独构成完成证据。实际结果汇总见 `docs/engineering/AI_NATIVE_INTEGRATION_REPORT.md`。

## 1. 基线与工作树保护

| 要求 | 当前证据 | 状态 |
|---|---|---|
| 在既有 `E:\StepMark` 继续，不重新克隆，不丢弃千问未提交成果 | 全部工作均在原工作树；交接文档、原始 fixtures、TS/Python 参考与 Rust 模型仍在；未执行 clone/clean/reset/覆盖工作树 | PASS |
| 不提交、不推送 | 最终 `git rev-parse HEAD` 为 `6f4b61dd29f6baf284b7fbdfd399b060ada6fc84`，与执行期间一致；未执行 commit/push | PASS |
| 保护千问已验证数学算法 | 原 22 次真实 fixture 执行和 Python 67/67 在最终 Rust binary 上继续通过；C17 对照最大 personal 差 `2.6645352591003757e-15`；B10 仅允许显式一名参与者的输入下限，原多人计算与区间算法不变 | PASS |
| 迁移后生成噪声 | 生产 build 生成的 `next-env.d.ts` 额外 import 已恢复为原两条 reference；最终类型检查单独保留 | PASS |

## 2. 三个 P0

| 项目 | 必须验收的结果 | 当前证据 | 状态 |
|---|---|---|---|
| 数据库迁移 | 最小完整 CASE cast；空库全量迁移；旧事件/更正逐行与计数不变；历史 TEXT prediction ID 可创建、更新、结算；schema diff 无未解释差异 | `20261128120000_quant_evidence_fields` 与 `20261129120000_opportunity_state_corrections` 使用完整 CASE 显式转换；`PredictionRecord.id @db.Text`；`test:migrations` 实测 1/1、28 migrations | PASS |
| 积压继续排空 | 水位只限制新工作；阈值、超阈值、停止、恢复均有真实领取/剩余数；新建/合并返回真实 owner jobId/status/consent | `model-fit-queue-postgres.test.ts`、真实双 Worker、生产 Worker CLI 重启；最终并发组合 10/10、全量 394/394 | PASS |
| 前瞻预测 | 第 1 天观测、第 10 天签发预测第 11 个 UTC 日；`predictedAt < targetFrom <= targetThrough`；旧预测、回测、新预测及原始分布可区分 | Core `habit-forward-forecast.test.ts`、Web prediction/PostgreSQL 测试及最终 Core 257/257、Web 394/394 | PASS |

## 3. A00–A09 工程验收

| 范围 | 当前真实证据 | 状态 |
|---|---|---|
| A00 基线与隔离库 | `with-isolated-postgres.mjs` 强制回环临时实例，`DATABASE_URL`/`DIRECT_URL` 一致；实际日志记录 127.0.0.1、随机端口、库与 role；空库、第二旧库升级、失败恢复与 checksum 均有测试 | PASS |
| A01 迁移与结构 | 28 migrations 空库/旧库升级、历史 TEXT ID、状态/计数、schema/index 核对 1/1；真实 pg_dump/pg_restore 第二库逐表 canonical hash PASS | PASS |
| A02 领取、提交与真实回执 | 两个独立 OS 进程竞争；同用户串行、不同用户并行；运行中续租、过期重领、退避、跨日 quota、取消/撤权；旧 token 零写入；参数/验证/提案/预测/完成原子提交。queue unit 27/27，真实组合 10/10 | PASS |
| A03 后台 Worker | 默认 batchSize/jobConcurrency/computeThreads 为 3/1/1，配置和直接 Worker 调用的线程上限均为 8；生产 `run-model-fit-jobs.ts` 被真实 spawn 两次并完成 rev1/rev2；新增 `--loop`、`stop` 与可中断等待，CLI 文件 4/4 覆盖两轮摘要、停止、重启和启动异常时 stdin 清理；超时/取消回收、CPU/RSS/停止时延有原始报告；聊天双 Worker 均 exit 0 | PASS（Windows 本地）；部署镜像按用户要求延后 |
| A04 预测与结算 | 实际签发时间、incumbent/candidate 双预测、完整版本与证据修订、原始分布、签发/结算幂等、迟到宽限、MISSING/INVALID、修订失效与有效目标计数均由 Core/Web/PostgreSQL 测试覆盖 | PASS |
| A05 AI、授权与多端 | 一次/持续授权、撤回、超时、非法提案、拒绝与数学路径在最终集成覆盖；真实 Provider 4 次有界调用 PASS；桌面 PKCE、小程序旧行为、Worker 离线聊天由静态/隔离路由测试覆盖 | PASS（本地）；真实设备无法验收 |
| A06 C17 迁移 | 公共 `.h/.c`、整批 personal-fit、滚动预测、基线、Bootstrap、线程配额和 CLI 均接入；12/50/100/500、粗细网格、10 personal cases、232 deterministic responses、8 thread-equivalent 通过；HTTP 读取不拟合；CLI 与 Worker 共用服务 | PASS |
| A07 原生故障与性能 | 固定路径、无 shell、8 MiB、timeout/exit/cancel/坏帧/版本/hash/RSS 均 fail closed；6 类故障 PASS、原生组合 47/47；pure C/IPC/Worker+DB 同精度 100 样本；总体 OR 性能门槛 PASS，P95 子项 FAIL 如实保留；聊天 P95 门槛 PASS | PASS（Windows 本地）；Linux/sanitizer 无法验收 |
| A08 B06 | volatility 与 measurement 均完成 AI/describe 交集 → Worker → Rust → DTO/hash 验证 → DB → owner GET/UI；四能力、辅助作答、单能力、旧量规、新任务、证据更正/删除、尺度/校准/区间及正式基线不变均覆盖。Worker 与读取层绑定 response.result、重算精确哈希；非 OK、篡改和 stale 不再冒充 ready。B06 聚焦 14/14 | PASS（工程）；真实用户效度无法验收 |
| A08 B10 | owner/habit/ability/time 配对；真实单 owner score 显示 baseline/enhanced RMSE、改善、区间空值与有效配对数；8 个测试目标下限仍执行；跨 owner/未来数据隔离、无配对和改善不明确、双 trace、过程失败区分均覆盖。B10 13/13 | PASS（工程）；真实用户效度无法验收 |
| A08 B02/B04/B08 | B02 双维 select/predict/score，canonical 修订包含 asOfMs；B04 生产同 modelCode 双角色行以角色化 candidateId 融合，冻结样本外输入及 select-only INSUFFICIENT UI；B02/B04 非空 locked 缺 SHA-256 时 select 后停止；B08 真实 POST/Worker/Rust/owner 消费并复用原 follow-up gate，不捏造 posterior。B02/B04 两文件 12/12，B08 含于最终全量 | PASS（工程） |
| A08 注册与研究边界 | `protocolVersion:1`、研究 `schemaVersion:2`、8 MiB、固定 binary/hash、无 shell；requestId/op/jobKey/model/mode/stage/inputRevision 校验；统一 Worker 保存 result/trace；OK/INSUFFICIENT/UNSUPPORTED/进程故障分离 | PASS |
| A09 总验收 | Prisma generate、Core 257/257、root typecheck、Web 394/394、MJS 25/25、Core scripts 44/44、并发 10/10、native 47/47、fault 6 类、恢复、回滚、最终 build 均实际执行通过 | PASS（本地） |

## 4. 模块化强制验收

| 验收项 | 实际证据 | 状态 |
|---|---|---|
| 模块边界 | `docs/architecture/README.md` 映射真实文件、公开入口和依赖方向；`module-boundaries.test.mjs` 对 TS AST 与 C/Rust 基础设施依赖执行门禁，3/3 | PASS |
| 独立测试 | C17/Rust/纯 TS 无需 DB/AI/网络；应用可替换 repository/AI/IPC；Rust 45/45、契约 12/22、Python 67/67 与隔离库集成分别执行 | PASS |
| 模型替换 | `model-replacement.test.ts` 2/2：真实 TS/C17 走同一调度/验证链，错误 pin fail closed，默认不晋级 | PASS |
| 故障隔离 | 人为终止、非法输出、超时、RSS、取消后健康任务继续；任务可追踪失败/重试，旧参数和 fencing 保持；monitor/child 回收有测试 | PASS |
| 版本升级与回滚 | model/engine/parameter/config/protocol/schema/rubric/input revision 分列；旧预测不改写；不兼容拒绝；显式 TS 回滚保留 C17 历史；事务原子性由真实库验证 | PASS |
| 维护性 | `README.md`、`DATA_FLOW.md`、`NATIVE_COMPUTE.md`、`MODEL_UPGRADE.md` 与 ADR 给出从功能到公共入口、测试和替换操作的实际路径 | PASS |
| 性能与成本 | 当前报告记录硬件、样本、P50/P95/P99、CPU、可获取 RSS、IPC/序列化成本及限制；未增加无必要远程服务 | PASS（记录完整）；P95 子项 FAIL 不隐藏 |

## 5. 最终性能数值

| 指标 | 当前实测 | 判定 |
|---|---:|---|
| C17 / TS Worker+DB P95 | 55.534600 / 66.351200 ms；降低 16.3020% | 子项 FAIL |
| C17 / TS Worker+DB 顺序吞吐 | 21.493371 / 15.731558 jobs/s；提高 36.6258% | 子项 PASS |
| 总体端到端性能门槛 | P95 或吞吐至少改善 25%（OR） | PASS |
| 聊天 idle / loaded P95 | 49.040900 / 48.598800 ms；变化 -0.9015% | PASS（≤20%） |
| 聊天停止后的合成任务 | 240 PENDING；32 FIT_INPUTS_CHANGED_RETRY + 1 TransactionWriteConflict | 如实保留，未写成全部排空 |

原始文件：`docs/validation/evidence/habit-fit-ipc-performance.json`、`docs/validation/v3.2/chat-load.json`。测量顺序固定且非随机化，不能外推为饱和并发或生产网络性能。

## 6. 13 条补充要求

| # | 当前证据 | 状态 |
|---|---|---|
| 1 | 原 `E:\StepMark` 和千问成果保留，无 clone/clean/reset/覆盖 | PASS |
| 2 | HANDOFF、checksums 和验证报告先读；94 个原始 SHA-256 条目修改前全部匹配；原清单不冒充当前工作树 hash | PASS |
| 3 | Rust 库/薄 CLI、协议、registry、版本、构建、测试、数值独立复核；最终 45/45、Clippy、release、12/22、Python 67/67 | PASS |
| 4 | 五种实装 Rust 模型进入 AI/Worker/统一注册表/DB/owner 读取；B02/B04/B06/B10 有 UI，B08 进入 assistant 追问门禁；不是独立 demo | PASS |
| 5 | 公共端口、依赖门禁、独立构建/测试、模型替换、版本字段、故障隔离均有真实证据 | PASS |
| 6 | canonical JSON、Unicode、整数/浮点身份、locked config SHA-256、证据修订与精确 request/response trace 均验证；篡改/陈旧 hash 拒绝，B02 修订包含 asOfMs，B02/B04 缺 hash 不续算；旧无 hash fixture 兼容未删除 | PASS |
| 7 | C17 迁移、多进程、多线程、资源控制及同精度性能测试完成；不利指标保留 | PASS（Windows 本地） |
| 8 | 迁移、集成、并发、压力、事务、恢复和 owner 隔离全部使用临时回环 PostgreSQL | PASS |
| 9 | B03/B05/B07/B09 仅 pending 元数据，真实执行 UNSUPPORTED | PASS（未实现状态如实保留） |
| 10 | AI 从真实 describe 交集选择，能提出优化和分析闭合预测误差；真实 Provider 4 次调用中后续反馈改变提案；授权与晋级由确定性门禁控制 | PASS（有界工程行为）；不等于科研效度提升 |
| 11 | 研究输出、DB 投影与 UI 均保持 `adoptionAllowed:false`，不替代正式评分；唯一直接 `adoptionAllowed:true` 字面匹配位于协议负例测试，用于证明该值会被拒绝 | PASS |
| 12 | 模块索引、数据流、原生接口、升级指南、ADR、两份工程报告和本审计均已同步最终数据 | PASS |
| 13 | 全部成果本地，HEAD 不变，未 commit/push | PASS |

## 7. 阶段状态与不可验收项

| 阶段/项目 | 本地实现 | 验证状态 |
|---|---:|---|
| A00–A09 工程与模块化 | Windows 本地已完成；部署镜像延后 | 当前授权的本地必要矩阵通过 |
| B02/B04/B06/B08/B10 工程接入 | 已完成 | 真实 Rust + 隔离 PostgreSQL；非真实用户效度 |
| B03/B05/B07/B09 | **0%** | 未实现；pending/UNSUPPORTED，不伪造 |
| 真实用户科研效度与独立标注 | 未执行 | **无法验收**；继续保持 adoptionAllowed:false |
| 真实浏览器视觉与交互 | 未执行 | **无法验收**；UI 只有代码/投影/route 证据，未启动用户 dev server |
| 桌面安装、微信开发者工具/真机 | 未执行 | **无法验收**；只有兼容/PKCE/静态或路由证据 |
| Linux 构建、procfs 实机资源路径 | 按用户要求延后 | **无法验收**；本轮不开展 Linux 工作 |
| 部署镜像 Worker 入口 | 按用户要求延后 | Dockerfile/Compose 未修改；现有 Compose 仍只有 maintenance，不宣称已接入 |
| rustfmt、MSYS2 ASan/UBSan | 未执行 | **无法验收**；本机组件/链接不可用，未自动安装 |
| 生产部署、全局晋级 | 未执行 | 不属于本地交付，不宣称完成 |

## 8. 最终审计出口

当前必要的本地工程要求均有实际文件、命令或原始报告对应；没有已知失败测试被隐藏。性能只按任务书的 OR 规则判定总体通过，P95 子项失败继续可见。上述“无法验收”与 0% 项不因 394/394 或生产 build 成功而变成通过；研究模型仍不可替代正式评分。
