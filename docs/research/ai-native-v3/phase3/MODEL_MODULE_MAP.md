# Phase 3-B 模块地图

日期：2026-12-02。路径相对仓库根 `E:\StepMark`。

## Rust 引擎

| 文件 | 作用 | 关键入口 | 测试 |
|---|---|---|---|
| `packages/core/native-research/src/models/hier.rs` | B03 分层习惯速率 | `run` → `select`/`predict`/`score`；`fit_rate`、`estimate_transfer_topic`、`user_prior`、`evaluate_holdout`、`parse_locked` | 同文件 7 个单测：已知速率恢复、负迁移回退、缺失 transition 保持 incumbent、未来排除、predict/score、哈希篡改、样本不足 |
| `packages/core/native-research/src/models/context.rs` | B05 情境条件能力 | `run` → `select`/`predict`/`score`；`compute_standardization`、`fit_coefficients`、`gradient_hessian`、`cholesky`、`parse_locked` | 同文件 6 个单测：情境改变预测不改 θ、缺失睡眠边际化、同意/晚到排除、任务不匹配、常量特征、哈希篡改 |
| `packages/core/native-research/src/models/learning.rs` | B07 双时间尺度 | `run` → `select`/`predict`/`score`；`replay_dual`、`replay_single`、`nelder_mead`、`fit_dual`、`numerical_hessian`、`parse_locked` | 同文件 7 个单测：合成识别、单状态/半衰期、预测冻结、迁移 unknown、哈希篡改等 |
| `packages/core/native-research/src/models/intervention.rs` | B09 干预规则 | `run` → `decide`/`score`；`catalog`、`candidate_stats`、`utility`、`decide`、`score`、`parse_decision` | 同文件 7 个单测：规则推荐、暂停/拒绝/冷却、敏感、历史改变选择、负担门禁、评分/拒绝、篡改/未来反馈 |
| `packages/core/native-research/src/models/mod.rs` | 模块注册 | `pub mod hier/context/learning/intervention` | 编译覆盖 |
| `packages/core/native-research/src/registry.rs` | 路由与 describe 诊断 | `IMPLEMENTED_MODELS`（9）、`PENDING_MODELS`（空）、`run` 分发 | `tests/library_boundary.rs` |
| `packages/core/native-research/src/result.rs` | describe 模型清单与 run 结果外壳 | `describe_result`、`build_run_result` | `tests/library_boundary.rs` |
| `packages/core/native-research/src/protocol.rs` | 信封、预算、canonical hash | `handle_request_*`（由 lib 调用）、`canonical_hash`、`verify_config_hash` | `tests/config_hash.rs` 10 个 |
| `packages/core/native-research/tests/library_boundary.rs` | 静态库边界 + 全夹具回放 + 未知模型隔离 | `RUN_FIXTURES`（62 个中的 run 夹具） | 5 个集成测试 |
| `packages/core/native-research/tests/cli.rs` | 进程级 CLI | stdin/stdout 协议 | 4 个 |
| `packages/core/native-research/tests/config_hash.rs` | 哈希契约 | 已知哈希、类型区分、篡改拒绝 | 10 个 |

## TypeScript

| 文件 | 作用 | 关键内容 |
|---|---|---|
| `packages/core/src/ai-native-research/types.ts` | 研究 DTO | envelope、payload、status、budget、describe/run 结果 |
| `packages/core/src/ai-native-research/validate.ts` | 请求/响应校验 | `IMPLEMENTED_MODELS` 9 个；`checkHier*`、`checkContext*`、`checkLearning*`、`checkIntervention*`；`validateRequestLine`、`validateRunResult`、`validateDescribeResult`、`validateProtocolResponse` |
| `packages/core/src/ai-native-research/posterior.ts` | B08X 后验来源 DTO/门禁 | `PosteriorSourceDto`、`validatePosteriorSource`；不启用生产 `posteriorSupported` |
| `packages/core/src/ai-native-research/index.ts` | 导出 | `export * from types.ts / validate.ts / posterior.ts` |
| `packages/core/src/ai-native-research/fixtures/` | 62 个请求 + 62 个 expected 响应 | 四个新模型 40 个请求 |
| `packages/core/test/ai-native-research-fixtures.test.ts` | 夹具/负例/契约/后验来源测试 | 结构校验、describe 覆盖、四模型输出、负例状态、TS 结构拒绝、来源门禁 |
| `packages/core/test/ai-native-research-protocol.test.ts` | 协议边界 | 超帧、多行、坏 JSON、未知模式、describe/run 结构 |

## Python 脚本与文档

| 文件 | 作用 |
|---|---|
| `packages/core/scripts/ai-native-research-verify.mjs` | 运行 release 引擎，16 项契约检查，`--write` 记录 expected 与 hydrated 请求 |
| `packages/core/scripts/ai-native-research-phase3-fixtures.py` | 固定合成机制生成 40 个 phase3 请求，调用 release 引擎水合 lock/decision |
| `packages/core/scripts/ai-native-research-phase3-reference.py` | 独立数值参考，70 项对比，`--write` 生成 `reference_comparison.json` |
| `packages/core/scripts/ai-native-research-phase3-experiments.py` | 固定种子恢复/负控/识别性实验，`--write` 生成 `synthetic_experiments.json` |
| `packages/core/scripts/ai-native-research-path.py` | Python cwd 无关路径 helper；相对 override 以仓库根解析；外部引擎输出 hash |
| `packages/core/scripts/ai-native-research-path.mjs` | Node 同逻辑薄 helper；供 verify 使用 |
| `packages/core/scripts/ai-native-research-phase3-b08x.py` | 真实 release CLI 已知后验信息增益与隐私/冷却/拒绝/尺度门禁，`--write` 生成 `b08x_experiments.json` |
| `docs/research/ai-native-v3/phase3/TASK_LEDGER.md` | 任务状态账本 |
| `docs/research/ai-native-v3/phase3/MODEL_CONTRACTS.md` | 模型输入/输出/错误/门禁/B08X 契约 |
| `docs/research/ai-native-v3/phase3/MODEL_MANIFEST.json` | 机器可读能力清单 |
| `docs/validation/ai-native-v3/phase3/METHODS.md` | 公式与复现 |
| `docs/validation/ai-native-v3/phase3/*.md` | 数据权利、参考对比、合成实验、真实数据、CLI、性能、路径、审计 |

## 数据流

```
fixture generator (Python)
  -> fixtures/*.json
  -> release engine (Rust) -> verify.mjs -> expected/*.response.json
  -> TS validator + TS fixture tests
  -> independent Python reference -> reference_comparison.json
  -> synthetic experiments -> synthetic_experiments.json
  -> B08X known-posterior engine checks -> b08x_experiments.json
```

## 不在地图内

- A 侧应用注册、数据库迁移、Provider、权限、UI：本轮未实现。
- 生产服务、Redis/队列、外部消息：本轮未实现。
- B06X/B10X 真实数据接入：DEFERRED。
- Linux/WSL/容器/macOS：DEFERRED_BY_USER。