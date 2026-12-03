# 原生计算接口与追溯契约

更新时间：2026-12-03。本文只描述当前代码中存在的接口；性能数字以 `docs/validation/evidence/` 的实际报告为准。

## 1. 统一应用端口

公共入口：`apps/web/src/server/native/native-compute-port.ts`。

- `NativeComputePort<Request, Result>`：`describe()` 与 `run(request, control)`。
- `NativeExecutionControl`：`timeoutMs`、`maxThreads`、`memoryBudgetMb` 和可选 `AbortSignal`。
- `NativeExecutionTrace`：精确请求/响应 UTF-8 文本、各自 SHA-256、引擎版本、二进制 SHA-256、协议版本、研究 schema 版本和起止时间。

`memoryBudgetMb` 是 Windows 原生任务所属 Job 的私有提交内存硬上限。经 SHA-256 校验的 C# 宿主使用 Windows 进程创建属性在引擎运行前原子加入 Job。原生 Job 最多 4 个活动进程，包含引擎和后代。硬限通知、超时、取消、宿主或父进程退出均依赖同一所有权边界回收。Windows trace 的 `peakJobCommitBytes` 为 Job 生命周期提交内存峰值，`peakRssBytes` 仅用于实际 RSS 采样。

## 2. 通用 JSON Lines 进程边界

实现：`apps/web/src/server/native/native-process.ts` 的 `runNativeJsonLine` 与 `openNativeJsonLineSession`。一次性调用和持久会话共用同一套二进制、帧、身份与资源边界；C17 适配器在一个 session 内严格串行执行请求，跨 prepare/evaluate 和连续任务复用同一 PID。

1. 请求必须是单个规范化 JSON 值；请求文本不得包含 CR/LF，UTF-8 长度最多 8 MiB。
2. 二进制必须为绝对路径的常规文件，启动前流式读取实际文件并核对 SHA-256。
3. `spawn` 使用 `shell:false`、固定工作目录、受控环境和有限参数；不向子进程传递应用凭据。
4. stdout 只接受一个换行终止的 JSON 帧；兼容 Windows 单个 CRLF 终止符，但哈希覆盖不含终止符的精确响应文本。
5. 校验 `requestId`、`protocolVersion` 和成功响应的 `engineVersion`。stderr 最多 64 KiB；超时、取消、退出、非法 UTF-8、多帧和超限分别失败。
6. 指定 C/Rust 后，原生失败由上层记录为失败或可重试任务，不允许静默改算 TypeScript。
7. 持久会话可接收业务 DTO validator；validator 在请求结算前运行，成功信封中的畸形业务数据会 poison 当前进程。合法领域错误仍按原错误码映射，不伪装成传输损坏。
8. 持久 session 排队最多 8 项及 16 MiB UTF-8 请求文本，每项独立计时和取消。完成或失败时释放响应缓冲区及请求监听器。超时、取消、资源硬限和非法响应会使当前进程退出，下一次使用健康 session。
9. Windows 宿主先应用当前请求的上限，再通过受限继承的匿名管道转交原始 JSONL。原生宿主在所有者退出时关闭 Job。空闲关闭默认为 30 秒，显式或空闲关闭等待宿主与所属进程退出。

独立验证：`apps/web/test/native-process.test.ts`；真实模型适配验证为 `c-habit-fit-adapter.test.ts` 与 `rust-research-adapter.test.ts`。pure-C 性能脚本也复用该生产 session，不再维护私有关联/帧解析实现；纯计算时延仍只累加原生 `elapsedMs`。

## 3. C17 习惯计算

### 3.1 模块与所有权

| 文件 | 职责 |
|---|---|
| `packages/core/native/include/stepmark_habit_fit.h` | 稳定 C ABI、DTO、状态码、allocator 和 workspace 所有权 |
| `packages/core/native/habit_fit.c` | 单批网格拟合；复用 TS 参考的数学规则 |
| `packages/core/native/validation.h/.c` | ordinal 指标、基线指标、固定种子 block Bootstrap 和晋级判定 |
| `packages/core/native/fit_batch.h/.c` | 训练摘要、滚动预测、基线、候选评估和完整 personal-fit 批次 |
| `packages/core/native/protocol.h/.c` | 严格 JSON 解析与序列化 |
| `packages/core/native/runtime.c` | Windows/POSIX 线程和单调计时 |
| `packages/core/native/main.c` | 有界 CLI 入口 |

`SmHabitFitWorkspace` 由调用方创建和销毁，可串行复用但不可并发共享。无全局拟合状态。自定义 allocator 的释放收到原始大小和 context。线程按候选索引计算并在主线程有序归约；等待或联结失败采用进程 fail-stop，避免线程继续引用已失效栈或 workspace。

C17 主程序复用 workspace 和请求缓冲，每批临时结果由原模块释放。Rust 的模型数据随单次进程终止回收。现有证据尚未显示值得替换分配器的持续碎片或分配开销，本轮沿用 C17 与 Rust 的现有分配器及 ABI。

### 3.2 C ABI

- `sm_habit_fit`：最多 500 条观测，最多 8 线程，支持粗细网格、自定义 prior/incumbent、重复时刻折叠和缺失等级规则。
- `sm_personal_fit_batch`：一次进程调用完成训练摘要与整个评估批次；禁止按观测或小公式逐次启动进程。
- `sm_evaluate_ordinal_forecast`、`sm_block_bootstrap`、`sm_check_identifiability`、`sm_decide_model_promotion`：独立可测的验证边界。

公共状态为 `SM_OK`、`SM_INVALID_ARGUMENT`、`SM_OUT_OF_MEMORY`、`SM_RUNTIME_FAILURE`。日期整数与 TypeScript `Date` 共用 `±8_640_000_000_000_000 ms` 上限。

### 3.3 IPC 操作

C 引擎：`stepmark-habit-fit-c17-v1`，`protocolVersion:1`。信封使用 `operation`：

- `describe`：公布操作、观测/线程上限和 runtime。
- `fit`：`observations/prior/incumbent/fineGrid/maxThreads` → `HabitStateFit`。
- `personal-fit`：在 fit 输入上增加 `testedThrough` 和可选 `proposal` → `fit/canPropose/trainingSummary/evaluation`。

应用适配器 `apps/web/src/server/native/c-habit-fit-adapter.ts` 校验完整响应结构、概率、指标、窗口和身份，不让未校验 JSON 进入业务层。`habit-fit-engine.ts` 通过 `HabitFitNativeEngine.prepare` 显式选择执行器；`run-model-fit-jobs.ts` 与 `fit-personal-models.ts` 共用 `native/habit-fit-runtime.ts` 和 `runHabitModelFit`，默认 C17，仅 `HABIT_FIT_ENGINE=ts` 明确回滚。CLI dry-run 仍执行真实 C17，但以 `persist:false` 禁止所有数据库写入。

构建和对照：

```bash
node packages/core/scripts/build-habit-fit-c.mjs --test
node --import tsx packages/core/scripts/compare-habit-fit-c.mjs
```

当前 Windows manifest：`packages/core/native/bin/stepmark-habit-fit-c17-v1.exe.manifest.json`。最终本地重建后的二进制 SHA-256 为 `de385ce27f116b6be8879551a7af9c203ed879c621daa5efc5e1cc7bd3e7900b`，manifest 与实际文件一致。MSYS2 ASan/UBSan 链接不可用，不能写成 sanitizer 通过；Linux 构建也未在本机验收。

## 4. Rust 研究计算

crate：`packages/core/native-research/`。`src/lib.rs` 暴露：

- `handle_request_value(value: serde_json::Value) -> serde_json::Value`
- `handle_request_bytes(bytes: &[u8]) -> serde_json::Value`
- `verify_config_hash(lock, core)` 与 `CONFIG_HASH_ALGORITHM="sha256"`

`src/main.rs` 只负责 UTF-8 JSON Lines 读写、每帧 8 MiB 限制和 I/O 错误。引擎版本为 Cargo `0.1.0`，信封 `protocolVersion:1`，研究载荷 `schemaVersion:2`，操作 `describe/run`。

`apps/web/src/server/native/rust-research-adapter.ts` 的每次 describe/run 都通过一次性 `runNativeJsonLine` 独立启动进程：一个 Rust 进程只接收一帧请求并返回一帧响应；持久 session 复用仅用于 C17。适配器先以 TS validator 校验请求/响应，再核对 jobKey、modelCode、mode、stage 和 inputRevision。`payload.budget.maxThreads` 必须等于执行控制值。

实装模型：

| modelCode | mode | stages |
|---|---|---|
| `ability-irt-research-v1` | `volatility` | select/predict/score |
| `ability-irt-research-v1` | `measurement` | select |
| `habit-dual-v1` | `dual` | select/predict/score |
| `stacking-time-v1` | `fusion` | select/predict/score |
| `evidence-utility-v1` | `utility` | decide/score |
| `habit-ability-lag-v1` | `lagged` | select/score |
| `habit-hier-map-v1` | `hierarchical` | select/predict/score |
| `ability-context-v1` | `context` | select/predict/score |
| `learning-dual-v1` | `learning` | select/predict/score |
| `intervention-rule-v1` | `intervention` | decide/score |

B03/B05/B07/B09 均已接入应用 Worker、owner 投影和独立反馈；B09 只允许建议或 `no_action`，其 outcomeScore 与预测评分字段分离。B03 的 `predict` 使用同一引擎的真实 `select` 锁定对象，并保留原始 JSON 数值 token 以通过原生哈希验证。所有研究响应保持 `adoptionAllowed:false`。B10 score 允许调用方显式设置 `minimumParticipants:1`；这不改变多人 bootstrap，单 owner 在 cluster 不足时返回空区间和 `insufficient_evidence`，`minimumParticipants:0` 仍为 INVALID。

## 5. 配置哈希和输入修订

应用侧 `canonicalJsonText` 对键排序，拒绝非有限数、undefined、非普通对象、保留键和过深结构。精确请求/响应哈希使用原始 UTF-8 文本，不依赖重新序列化。

Rust 锁定配置使用既有 canonical hash：对象键排序；整数保持整数身份，浮点值使用 IEEE-754 位模式，因此通用 helper 中 `1` 与 `1.0` 不碰撞。各模型 parser 按 select 的字段类型重建 locked core，处理 JavaScript JSON 往返把 `1.0` 写成 `1` 的情况。提供 `configHash` 时必须匹配；不支持的非 SHA-256 算法显式拒绝。协议 v1 的历史无哈希 locked fixture 暂时兼容，但 B02/B04 新应用链要求非空 locked 参数必须携带 64 位小写 SHA-256，否则 select 后立即失败，不继续 predict/score；新应用记录同时保存实际输出 hash 和精确原生追踪。

习惯任务另外保存 `inputRevisionText`：完整、有序的 `evidenceId/revision/source/atMs/eventId/eventRevision` 清单；`evidenceRevisionHash` 是该精确文本的 SHA-256。证据更正或删除使相关预测 `INVALIDATED`，不改写原始分布和损失。

## 6. 故障边界与未验收项

- 二进制缺失、hash 改变、版本不兼容、非法响应、超时和取消均 fail closed。
- 真实 C17 Worker + 隔离 PostgreSQL 已验证结果、精确追踪和跨 owner 隔离；B02/B04/B06/B08/B10 的 Rust 垂直链也分别由真实 Worker/DB/owner 读取测试覆盖，完整 Web 集成为 394/394。
- 原生生命周期、真实 C17/Rust adapter 与基准门禁组合 47/47；6 类故障 PASS。当前 C17 100 样本 Worker+DB 的 P95 降低 16.3020%（子项 FAIL），顺序吞吐提高 36.6258%（PASS），按 OR 规则总体 PASS，详见 `docs/validation/evidence/habit-fit-ipc-performance.json`。
- Windows Job Object 的 Job 内存硬限制、故障隔离与后续恢复已由原生套件验证；短生命周期样本不能证明所有长期泄漏不存在。sanitizer、真实用户数据效度和浏览器/设备验收不因上述接口存在而视为通过。Linux/部署镜像按用户最新要求延后，未修改 Dockerfile/Compose，也不宣称其实机或 Worker 入口已验收。真实 Provider 的既有有界选择/优化/误差反馈证据不证明本轮真实网络负载或模型效度。
