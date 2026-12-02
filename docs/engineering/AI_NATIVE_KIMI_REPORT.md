# StepMark V3.2 原生引擎独立复核报告

日期：2026-12-01  
执行范围：本地 `E:\StepMark`；无 Git 提交或推送，无生产数据库操作。

## 1. 结论边界

本报告证明源码边界、构建、测试、合成/夹具数值与工程接入。真实 Provider 只覆盖报告所列的 4 次有界调用；不证明真实用户数据效度、Provider 的普遍行为、浏览器/设备体验或所有平台资源隔离。

- 千问交接的 B02/B04/B06/B08/B10 Rust 实装模型保持研究用途，均 `adoptionAllowed:false`。
- B03/B05/B07/B09 没有实现；describe 将它们放在独立 `pendingModels`，执行结果为 `UNSUPPORTED`。
- 千问数值公式未因库/CLI 和配置校验重构而改写。模型文件 diff 涉及 locked config 解析/hash 验证，以及 B10 允许调用方显式请求一名参与者；多人区间算法不变，单 owner 的区间保持 `null`。
- 文档中的总数不掩盖后续未跑项目；最终组合回归另见集成报告和完成审计。

## 2. 交接与完整性

已完整阅读：

- `docs/research/ai-native-v3/HANDOFF.md`
- `docs/research/ai-native-v3/checksums.sha256`
- 相关研究验证报告和 Rust/TS fixtures

对 `checksums.sha256` 的 94 个条目执行过 `sha256sum -c`，全部匹配。原 release Rust 二进制在复核前的 SHA-256 为 `35e4ffd09560292d073384bc538fdae1a9b1300d9e655ee2c09fcfee94509d0d`。

## 3. Rust 独立复核

### 3.1 当前接口

- `packages/core/native-research/src/lib.rs`
  - `handle_request_value(Value) -> Value`
  - `handle_request_bytes(&[u8]) -> Value`
  - `verify_config_hash(lock, core)`
- `src/main.rs` 仅负责有界 UTF-8 JSON Lines I/O。
- `protocolVersion:1`、研究 `schemaVersion:2`、Cargo 引擎版本 `0.1.0`。
- `apps/web/src/server/native/rust-research-adapter.ts` 使用共享进程端口，校验请求/响应 DTO、job/model/mode/stage/inputRevision、预算和实际二进制 hash。

### 3.2 配置哈希

对 volatility predict、dual predict、fusion predict/score、lagged score 增加了 locked config 校验。陈旧参数和只改 hash 都返回 `INVALID_LOCKED_CONFIG`，reason 为 `CONFIG_HASH_MISMATCH`。

覆盖键序、Unicode、安全整数边界、整数 `1` 与浮点 `1.0`、非有限数、未知算法及 TypeScript JSON 往返。模型 parser 按 select 的声明类型重建 locked core，未通过删除校验解决跨语言问题。协议 v1 的历史无 hash fixture 保留兼容；新应用链必须保留实际 locked hash 和精确 trace。最终独立审查又在 B02/B04 应用服务增加缺 hash fail-closed 门禁：select 的非空 locked 参数没有 64 位小写 SHA-256 时不继续 predict/score；旧 fixture 兼容测试仍 10/10。

### 3.3 实际复跑

| 命令 | 实测结果 |
|---|---|
| `cargo test --locked --manifest-path packages/core/native-research/Cargo.toml` | 45 passed / 0 failed：27 单元/模式 + 4 CLI + 10 config hash + 4 library boundary |
| `cargo clippy --locked ... --all-targets -- -D warnings` | 通过，零告警 |
| `cargo build --release --locked ...` | 通过 |
| `node --import tsx packages/core/scripts/ai-native-research-verify.mjs` | 12/12 contract checks，22 次真实执行 |
| `python -B packages/core/scripts/ai-native-research-reference.py` | 67/67 |
| `python -B packages/core/scripts/ai-native-research-experiments.py` | volatility exact 3/12、adjacent 10/12；lag selected truth 2/3、improved 3/3；fusion weight MAE 0.09788776211562149；utility/failure true |
| 原生生命周期、真实 C17/Rust adapter 与基准门禁 | 47/47；另 `native-faults.json` 覆盖 6 类故障 |
| 完整 Web 集成 / MJS / Core scripts | 394/394；25/25；44/44；生产 `npm run build` 通过 |

当前 release `stepmark-research-engine.exe` SHA-256：

`ddea94a3022dbd53e88474d2ddc470220004b7bab5b5115fb828d1789fcf8042`

限制：本机 stable GNU toolchain 未安装 `rustfmt`，所以 `cargo fmt --check` 未执行；未自动安装组件。

## 4. C17 独立复核

### 4.1 模块与数学范围

- 公共 ABI：`packages/core/native/include/stepmark_habit_fit.h`
- 网格拟合：`habit_fit.c`
- ordinal 指标、基线、固定种子 block Bootstrap：`validation.c`
- 训练摘要、滚动预测与完整 personal-fit：`fit_batch.c`
- 严格协议：`protocol.c/.h`
- 平台线程/单调时钟：`runtime.c`
- 有界 CLI：`main.c`

workspace 单块所有权、无全局拟合状态、候选按索引并行、主线程有序归约。Windows wait/join 失败 fail-stop；协议日期与 TS Date 上限一致。toFixed(3) 等价通过高精度中间乘法和正数平局规则处理。

### 4.2 数值证据

真实 TS/C 对照覆盖 12/50/100/500 条、粗细网格、重复时刻、自定义 prior/incumbent、missing-level、decimal tie、非法协议与线程等价。

- personal-fit 场景：10 个。
- 最大完整 personal 响应数值差：`2.6645352591003757e-15`。
- 原 fit 参数最大差：`4.440892098500626e-15`。
- posterior SD 最大差：`4.121702978920894e-15`。
- 19 个非法协议用例通过。
- 原生测试连续两次通过，runtime wait-fault 测试通过。

当前 C17 二进制 SHA-256：

`de385ce27f116b6be8879551a7af9c203ed879c621daa5efc5e1cc7bd3e7900b`

限制：MSYS2 ASan/UBSan 因工具链链接问题不可用；未写成 sanitizer 通过。Linux 构建未在本机验收。

## 5. 实际 Worker/DB 接入证据

`apps/web/test/model-fit-native-postgres.test.ts` 在真实隔离 PostgreSQL 上执行真实 C17 adapter 和 `processModelFitJobs`：

- DONE 任务保存精确 request/response 文本及 SHA-256。
- `evidenceRevisionHash` 与完整有序证据身份清单一致。
- 模型、参数、引擎、二进制、协议和 schema 版本均持久化。
- 另一 owner 没有任务或参数投影。
- 缺失固定二进制时任务失败/待重试，无 TS 静默回退。

真实数据库复核还修复了两类竞态：拟合事务已 DONE 时队列重复完成计数，以及旧 lease 重排/覆盖新 DONE revision。最终又发现预取候选被另一进程抢走后错误消耗批次额度；确定性 stale-selection 测试先 RED（1/2），仅返还未实际 claim 的额度后转 GREEN。最终 queue unit 27/27（含续期与旧令牌隔离），真实双进程、真实 PostgreSQL 续期、fault 与 C17 组合 10/10；完整集成数量以最终复跑为准。

## 6. 资源与恢复

### 6.1 子进程资源

新增 `apps/web/src/server/native/native-resource-monitor.ts`：Windows 使用独立 PowerShell 只读采样，Linux 使用 procfs；监控进程使用精简环境。观测到 RSS 超过 `memoryBudgetMb` 时终止所属子进程。

RED 证据：实现前超额进程只得到 `NATIVE_TIMEOUT`。实现后返回 `NATIVE_MEMORY_BUDGET_EXCEEDED`，随后健康请求成功。最终原生生命周期、真实 C17/Rust adapter 与基准门禁组合 47/47，`test:native:faults` 的 6 类故障 PASS，根 typecheck 通过。

这是轮询式超限终止，不是 OS 地址空间硬上限；Linux 路径未本机验收，极短进程可能没有有效峰值样本。

### 6.2 dump/restore

命令：

```bash
npm run test:db:recovery --workspace @stepmark/web
```

脚本 `apps/web/scripts/acceptance-recovery.mjs` 拒绝非回环数据库，在临时实例内执行真实 `pg_dump`、创建第二数据库并 `pg_restore`。报告：`docs/validation/v3.2/recovery.json`。

最终复跑 PASS：28 个迁移及 11 类表的源/恢复逐表 SHA-256 完全一致，包含 40 条证据、2 条个人参数、1 条验证、1 个真实 C17 任务和 2 条前向预测。临时实例由 runner 停止并清理。

## 7. 最终工程结果与保留边界

- 最后一轮独立审查的三项补强均有 RED→GREEN：Worker 线程预算统一上限 8；B02 canonical 修订包含 asOfMs；B02/B04 非空 locked 缺 SHA-256 时不再续算。对应 queue/config 30/30、B02/B04 12/12、Rust 历史 hash 兼容 10/10，最终 Web 394/394。
- B02/B04/B06/B08/B10 均已进入统一 Worker、注册表和持久化读取路径；B02/B04/B06/B10 有实际研究 UI 投影，B08 复用 assistant 的现有追问门禁，不增加第二套问题 UI。完整 Web 集成 **394/394**。
- 独立审查后的补强均有真实证据：B06 volatility 进入 owner GET/UI，measurement/volatility 读取重算精确 request/response hash、绑定 response.result 并区分非 OK 失败，四项新增篡改/状态回归与 B06 合计 **14/14**；B04 使用生产同 modelCode 双角色预测并保持 candidateId 唯一，select-only INSUFFICIENT 不再消失；B10 单 owner 可计算配对误差，缺失跨参与者区间保持空值，FAILED/CANCELLED/SKIPPED 不再误报为证据不足。
- 写入型 personal-fit CLI 与线上 Worker 共用 `runHabitModelFit` 和 `readHabitFitRuntime`；真实 C17 隔离库文件 **4/4**，dry-run 保留真实计算 trace 且参数、验证、预测、提案均为零写入；生产 Worker CLI 两次实际启动覆盖 rev1/rev2，另有 `--loop` 两轮摘要、`stop` 退出、进程重启和启动异常清理实测。Linux/部署镜像按用户要求延后。
- 当前 C17 的 100 样本 Worker+DB 性能 P95 降低 **16.3020%（子项 FAIL）**、顺序吞吐提高 **36.6258%（PASS）**，按任务书 OR 规则总体 PASS；聊天 route-level P95 变化 **-0.9015%**，20% 门禁 PASS。旧失败报告和本次不利子项均保留。
- B03/B05/B07/B09 仍为 `NOT_IMPLEMENTED` / `UNSUPPORTED`；所有研究模型继续 `adoptionAllowed:false`。
- 浏览器视觉/交互、桌面安装、微信真机、Linux 实机、rustfmt、ASan/UBSan 和真实用户科研效度未由本机工程测试验收；这些限制不由全量测试绿色所掩盖。
