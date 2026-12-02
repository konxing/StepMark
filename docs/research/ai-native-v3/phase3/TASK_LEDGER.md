# StepMark V3.6 Phase 3-B 任务账本

基线：`main@00aa214a38b2a8ad4d77676d86585209f02fea08`（2026-12-02 09:11 +0800）。
工作树：`E:\StepMark`。本轮禁止本地 commit/push/远端写入；全部改动保持未跟踪/未提交。
状态枚举：NOT_STARTED / IMPLEMENTED / TESTED_OFFLINE / TESTED_REAL_DATA / HANDOFF_READY / BLOCKED / DEFERRED_BY_USER。
算法完成、产品接入、科学效度分别记录；不用完成百分比。

| ID | 依赖 | 计划修改文件 | 验收命令 | 产物 | 状态 |
|---|---|---|---|---|---|
| B00 | 无 | 只读 | `git log -1`；`cargo test --offline --manifest-path packages/core/native-research/Cargo.toml` | 基线 00aa214a；Rust 73/73 通过 | IMPLEMENTED |
| B01P | B00 | Python/Node 路径 helper、旧科研脚本入口、`PATH_AUDIT.md`、`PATH_TESTS.md` | 原目录/非根 cwd + 相对 override + 空格/中文副本 + 外部 engine override + 缺 binary | 逐行路径清单、两个 helper、脱敏实测日志 | TESTED_OFFLINE |
| B03 | B00 | `native-research/src/models/hier.rs`、`registry.rs`、`result.rs`、TS validator/fixtures | `cargo test --offline`；release CLI 16 项检查；独立参考 70/70 | Rust 实现、14 夹具、独立 Python 参考、合成恢复 | TESTED_OFFLINE |
| B05 | B00 | `native-research/src/models/context.rs`、同上 | 同上 | Rust 实现、8 夹具、参考、恢复 + 零信号负控 | TESTED_OFFLINE |
| B07 | B00 | `native-research/src/models/learning.rs`、同上 | 同上 | Rust 实现、9 夹具、参考、识别性负实验 | TESTED_OFFLINE |
| B09 | B00 | `native-research/src/models/intervention.rs`、同上 | 同上 | Rust 实现、9 夹具、参考、规则/门禁实验 | TESTED_OFFLINE |
| B06X | B03/B05 | 仅研究门槛 | 阅读锚题/交叉评分资料 | `MODEL_CONTRACTS.md`、`REAL_DATA_RESULTS.md` 中的门槛与未实现说明 | DEFERRED（无校准锚题/评分者交叉数据） |
| B10X | B07 | 仅研究门槛 | 阅读同人可比时序资料 | `MODEL_CONTRACTS.md`、`REAL_DATA_RESULTS.md` 中的数据需求与未实现说明 | DEFERRED（无同人可比时序） |
| B08X | B03/B05 | `src/ai-native-research/posterior.ts`、fixtures test、`ai-native-research-phase3-b08x.py`、`MODEL_CONTRACTS.md` | release CLI 合成后验：已知信息增益/无信息/隐私/冷却/拒绝/错误尺度/未知字段 | 后验来源 DTO/门禁、10 类真实引擎检查、`b08x_experiments.json` | TESTED_OFFLINE（合成；后验服务未实现） |
| B11 | 全部 | `docs/research/ai-native-v3/phase3/*`、`docs/validation/ai-native-v3/phase3/*` | 全量 Rust/CLI/TS/Python | 交接包、manifest、checksums | HANDOFF_READY |

## 全量验证记录

- Rust：`cargo test --offline` → 54 lib + 4 CLI + 10 hash + 5 boundary = 73 通过，0 失败。
- Clippy：`cargo clippy --offline --all-targets -- -D warnings` → 通过。
- Release：`cargo build --release --locked` → 成功；二进制 3,198,793 bytes。
- fmt：`cargo fmt --check` → 未执行成功；工具链未安装 rustfmt（不得记为通过）。
- CLI：`node --import tsx packages/core/scripts/ai-native-research-verify.mjs --write` → 16 项检查，63 次执行；62 请求/62 expected。
- TS：`npm test --workspace @stepmark/core` → 264 通过；`npm run typecheck --workspace @stepmark/core` → 通过。
- 独立参考：70/70；合成实验完成（B03/B05 恢复，B07 负识别性，B09 规则）。
- B08X：release CLI 已知后验信息增益 0.4946 nats > 0；无信息、隐私成本、冷却、拒绝、unsupported、错误尺度、重复/未知字段均按声明拒绝。
- 路径：原目录、空格/中文副本、外部引擎 override 均通过。

## 本轮硬门禁对照

- 真实 Rust 数值实现：B03/B05/B07/B09 各含纯数值函数、输入解析、预测/评分、拒绝路径；非 mock。
- 独立 Python 参考：`packages/core/scripts/ai-native-research-phase3-reference.py`，不执行 Rust、不读 Rust 输出作真值；70/70。
- 合成机制/失败实验：`ai-native-research-phase3-experiments.py`，固定种子；B07 明确负结果；不粉饰。
- 真实数据：无授权数据；科学效度 BLOCKED，不造值。
- 平台：Windows 实测；Linux/WSL/容器/macOS DEFERRED_BY_USER。
- 产品接入：四个模型 `adoptionAllowed:false`；A 负责应用注册、DB、Provider、权限。
- Git：无本地 commit/push/远端写入；HEAD 保持基线。

## 无法验收/阻塞（必须保留）

- B03/B05/B07/B09 真实数据效度：BLOCKED（无授权数据）。
- B07 单人 5 参数识别：合成实验负结果；需要更多独立测试/迁移证据或设计变更。
- Rust 格式门禁：rustfmt 未安装，无法验收。
- Linux/WSL/容器/macOS：DEFERRED_BY_USER。
- expected JSON 数值类型：Node `JSON.stringify` 会把 0.0 写成 0；哈希比较应使用请求夹具 lock。