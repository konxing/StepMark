# 引擎构建与命令验证（2026-12-01）

基线：`main@dc67852b13fcb9525bbb67a0915c1d4d9e156ec1`。以下命令均从仓库根 `E:\StepMark` 运行；未提交、未推送。

## 环境

| 项目 | 值 |
|---|---|
| OS | Windows 11 `10.0.26300`，x64 |
| Shell | Git Bash（MSYS2） |
| Rust | `rustc 1.100.1 (20ddd0171 2026-11-25)`，stable，`x86_64-pc-windows-gnu` |
| Cargo | `cargo 1.100.1 (3acc79c0c 2026-11-05)` |
| Node.js | `v24.14.1` |
| Python | `3.12.10` |
| NumPy / SciPy | `2.5.5` / `1.18.1` |
| 引擎二进制 | `packages/core/native-research/target/release/stepmark-research-engine.exe` |
| 二进制 SHA-256 | `35e4ffd09560292d073384bc538fdae1a9b1300d9e655ee2c09fcfee94509d0d` |
| 二进制大小 | 2,439,605 字节 |

## 指定命令与结果

| 命令 | 退出码 | 结果 |
|---|---:|---|
| `cargo build --release --locked --manifest-path packages/core/native-research/Cargo.toml` | 0 | `Finished release profile`，未重新编译（0.13 s） |
| `cargo test --locked --manifest-path packages/core/native-research/Cargo.toml` | 0 | **26 passed**，0 failed，0 ignored（0.02 s） |
| `cargo clippy --locked --manifest-path packages/core/native-research/Cargo.toml --all-targets -- -D warnings` | 0 | 无告警（0.13 s） |
| `npm test`（根，`@stepmark/core`） | 0 | **256 passed**，0 failed，0 skipped（6.48 s） |
| `npm run typecheck`（core + contracts + web） | 0 | 三个工作区均通过 |

原始日志：`logs/cargo.log`、`logs/npm.log`。

## 夹具与独立验证

| 项目 | 结果 |
|---|---|
| release 二进制夹具 | `node --import tsx packages/core/scripts/ai-native-research-verify.mjs`：**12/12 合同检查，22 次执行**，退出码 0 |
| 独立 NumPy/SciPy 参考 | `python -B packages/core/scripts/ai-native-research-reference.py`：**67/67 检查通过**（q 波动、双维、滞后、融合、信息增益、四项能力） |
| 合成回收 | `python -B packages/core/scripts/ai-native-research-experiments.py`：q 精确 3/12、相邻 10/12；滞后选中真实滞后 2/3、改善 3/3；融合权重 MAE 0.098；信息增益与拒绝通过 |
| 数据复跑 | Edgren/Fiorella 与 HABIRUPT 聚合 JSON 与记录完全相等；LEARNING BRAIN 81 行 / 4050 试次 |

夹具请求位于 `packages/core/src/ai-native-research/fixtures/`，预期响应位于其 `expected/` 子目录；逐次执行明细见 `fixture-run.json`。

## 预算与边界

- 请求与响应帧各上限 8 MiB；`requestId` 1–128 字符；每个进程只处理一行非空 JSON。
- 夹具使用 `maxObservations=1000`、`maxCandidates=16`、`maxIterations=1000`、`maxThreads=1`；引擎单线程执行。
- 超预算、缺校准、未知模式、重复目标、尺度错配、候选错位均返回 `BUDGET_EXCEEDED` / `INSUFFICIENT` / `INVALID`，不静默修正。
- 所有研究结果 `adoptionAllowed:false`。

## 未完成

- 真实 StepMark 产品证据、Kimi 侧授权/持久化/系统验收未在本任务内运行。
- 未做 Rust 相对 TS 的性能基准；只能确认数值一致。