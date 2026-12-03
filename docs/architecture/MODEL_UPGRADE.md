# 模型新增、升级、禁用与回滚指南

更新时间：2026-12-03。原则：模型数学版本、引擎编译版本、参数版本、量表/量规版本和证据修订分别管理；任何研究模型默认不晋级。

## 1. 版本字段

| 字段 | 含义 | 示例 |
|---|---|---|
| `modelCode` / `modelVersion` | 数学语义与输出契约 | `habit-state-space-v1@2`、`ability-irt-research-v1@0.1.0` |
| `engineVersion` | 实际执行器/构建接口版本 | `stepmark-habit-fit-c17-v1`、Rust `0.1.0`、`ts-habit-state-space-v1` |
| `engineSha256` | 实际执行的二进制内容 | 64 位小写 SHA-256 |
| `parameterVersion` | 规范化参数内容的 SHA-256 | `sha256:<64 hex>` |
| `configHash` | 模型 locked config 的内容身份 | Rust select 输出 |
| `protocolVersion` / `schemaVersion` | 传输与研究载荷契约 | C `1`；Rust `1` / `2` |
| `inputRevisionText` / `evidenceRevisionHash` | 有序证据身份及修订 | 精确 JSON 文本及其 SHA-256 |
| `rubricVersion` / `calibrationVersion` | 测量尺度与校准语义 | 不使用引擎版本代替 |

历史预测按原字段解释。不得为了让新引擎通过而重写旧分布、损失或参数。

## 2. 新增 Rust 研究模式

1. 在 `packages/core/native-research/src/models/` 实现纯计算模块；输入先做长度、有限数、索引和预算检查。不要引入 DB、HTTP 或 Provider 依赖。
2. 在 `registry.rs` 的实装能力中登记 model/mode/stages；未实现模型只能放 pending。保持 `adoptionAllowed:false`。
3. 在 `packages/core/src/ai-native-research/types.ts` 与 `validate.ts` 更新共享 DTO/运行时验证；若破坏兼容，增加 schema 版本和独立 fixture，不静默改变旧语义。
4. 添加独立 Rust 数值测试、正常/不足/非法/预算 fixture、配置陈旧 hash、Unicode、整数/浮点及 TS JSON 往返测试。禁止删除旧数值断言。
5. 新应用链中的非空 locked 参数必须携带 select 实际输出的 64 位小写 `configHash`；缺失时在 select 后失败，不得利用旧 fixture 的无 hash 兼容继续 predict/score。若预测目标或窗口来自 asOfMs，必须把该时点纳入 canonical 输入修订。
6. 在 `apps/web/src/server/research/` 增加 owner-scoped repository 和用例；AI planner 只能看到注册表与真实 `describe` 的交集。
7. 复用 `RustResearchAdapter` 和 `runNativeJsonLine`；不要绕过统一端口另写 shell 调用。保存结果、精确 trace、输入修订和全部版本字段。
8. 在隔离 PostgreSQL 上验证 Worker、重试/fencing、owner 隔离、证据更正/删除、缺失校准和 native 失败。UI 只读持久化投影，不同步运行原生计算。

需要助手自动选择时，在现有 `research-job-definitions.ts` 声明 stage，并在 `assistant-decision-application.ts` 注册领域 handler。例如 B09 的 handler 复核目标、控制范围和证据修订，以 `decide` 入现有队列，并在结果投影携带闭合独立反馈。

`habit-ability-lag-v1` 的 score 保持默认 `minimumParticipants:5` 和 `minimumTestTargets:8`。产品中的单 owner 路径可显式传 `minimumParticipants:1`，只开放本人配对误差；此时 `improvementInterval95` 必须为 `null`、`interpretation` 为 `insufficient_evidence`，不得生成或展示跨参与者区间。升级时不得把这一参数覆盖解释为真实用户效度或放宽测试目标下限。

Rust 独立门禁：

```bash
cargo test --locked --manifest-path packages/core/native-research/Cargo.toml
cargo clippy --locked --manifest-path packages/core/native-research/Cargo.toml --all-targets -- -D warnings
cargo build --release --locked --manifest-path packages/core/native-research/Cargo.toml
node --import tsx packages/core/scripts/ai-native-research-verify.mjs
python -B packages/core/scripts/ai-native-research-reference.py
```

当前本机 `rustfmt` 组件未安装，因此 `cargo fmt --check` 是未执行项；安装组件属于显式环境变更，不能假装已检查。

## 3. 升级 C17 习惯执行器

1. 保留 `include/stepmark_habit_fit.h` 的 ABI；破坏性字段或语义变化使用新 engine/protocol 版本。
2. 修改数学前先用现有 TS/C 对照建立固定输入。候选并行保持按索引计算、主线程有序归约；workspace 无跨线程共享写。
3. 用 `node packages/core/scripts/build-habit-fit-c.mjs --test` 生成版本化 binary 和 manifest。将实际 SHA-256 交给 Worker 配置，禁止更新期望值来接受未知二进制。
4. 跑完整 personal-fit 对照，不只比较最终参数：逐日分布、全部基线、训练摘要、指标、Bootstrap 区间和最终决策都要在声明容差内。
5. 运行原生故障测试、真实 adapter 测试、真实 Worker+隔离 PostgreSQL 测试。指定 C17 失败不得触发 TS 计算。
6. 对 pure C、IPC 和 Worker+DB 使用同精度测量，保留不利数据。Windows 独立记录 Job 私有提交内存峰值、进程 RSS 和 V8 堆。

相关测试与矩阵（从仓库根执行）：

```bash
npm run test:native:faults --workspace @stepmark/web
npm run test:db:concurrency --workspace @stepmark/web
npm run test:db:recovery --workspace @stepmark/web
npm run bench:v32 --workspace @stepmark/web
npm run bench:chat --workspace @stepmark/web
```

Worker 和 `fit:personal` 必须继续共用 `runHabitModelFit` 与 `readHabitFitRuntime`。CLI dry-run 的真实原生执行不能变成数据库写入；升级后运行 `fit-personal-models-cli-postgres.test.ts`，同时验证 trace、零写入和非 dry-run 原子持久化。

## 4. 在同一个调度链中替换实现

- 新实现必须实现现有公共端口并消费相同 typed input，不在 scheduler 添加数学公式。
- 在组合根注册新 adapter；旧 adapter 和旧版本记录保留。替换只改变执行器选择，不自动改变采用状态。
- 用同一 owner 证据快照运行 incumbent 与 candidate，保存独立参数版本和前向预测。候选被拒绝时仍可保留比较样本，但不能成为 ACTIVE。
- 模型不可用、hash 不匹配或版本不兼容时 fail closed。不得用另一个语言实现静默代替被指定的引擎。

C17 习惯 Worker 当前提供显式回滚：设置 `HABIT_FIT_ENGINE=ts` 才使用 TS。恢复 C17 时移除该覆盖并确认 manifest 的 engine/protocol/hash 与实际二进制一致。该开关是操作回滚，不是失败时自动 fallback。

## 5. 晋级、禁用与回滚门禁

1. 研究输出和合成恢复率不是真实数据效度。没有独立真实数据验证时保持 `adoptionAllowed:false`。
2. 只有冻结的样本外预测、预先声明的基线、时间块 Bootstrap、可识别性/稳定性和应用层晋级规则都满足时，才可讨论个人参数采用。
3. AI 可提出优化策略和候选模型，但不能直接改状态、授权或 ACTIVE 参数。
4. 禁用模型时停止新任务选择；已有记录继续按 model/engine/parameter/config 版本读取。不得删除历史来制造干净状态。
5. 回滚到旧实现前，验证旧客户端契约、旧参数可读、相关证据修订和预测失效语义不变。若输入或输出不兼容，明确拒绝并保留最后一次有效状态。

## 6. 发布前证据清单

- [ ] 纯数学独立测试无需 DB/AI/网络。
- [ ] TS/C/Rust 契约、配置 hash、输入修订和响应身份均验证。
- [ ] 隔离库迁移、集成、并发、事务、恢复和 owner 隔离通过。
- [ ] 真实 Worker 使用实际二进制，DB 中 request/response hash 与精确文本一致。
- [ ] 同精度性能、CPU、吞吐、可获取的 maxRSS/peak RSS 有原始报告；未测项明确标记。
- [ ] 真实浏览器、设备、真实 Provider 和真实数据效度分别验收，不用 mock 或合成 fixture 代替。
- [ ] 核对原生实现、应用注册与实际数据门槛。已接应用的 B03/B05/B07/B09 与其余研究模型均不可采用。
- [ ] 更新模块索引、数据流、原生接口和实际测试报告；保留失败和无法验收项。
