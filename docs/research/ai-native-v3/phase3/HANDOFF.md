# Phase 3-B 交接说明

日期：2026-12-02。基线：`main@00aa214a38b2a8ad4d77676d86585209f02fea08`。工作树：`E:\StepMark`。

## 本轮做了什么

完成 V3.6 Phase 3 Task B 的四个 P1 研究模型，全部为真实 Rust 数值实现，并接通协议、夹具、TS 校验、独立 Python 参考、固定种子实验和交接文档：

- B03 `habit-hier-map-v1` / `hierarchical`
- B05 `ability-context-v1` / `context`
- B07 `learning-dual-v1` / `learning`
- B09 `intervention-rule-v1` / `intervention`

所有 run 结果固定 `adoptionAllowed:false`；未接生产 DB/服务，未发外部消息，未提交 Git。

## 验证结果（实际执行）

| 检查 | 命令 | 结果 |
|---|---|---|
| Rust fmt | `cargo fmt --check` | **未执行成功**：工具链未安装 `rustfmt` |
| Rust clippy | `cargo clippy --offline --all-targets -- -D warnings` | 通过 |
| Rust 测试 | `cargo test --offline` | 73 通过 / 0 失败（54 lib + 4 CLI + 10 hash + 5 boundary） |
| Release 构建 | `cargo build --release --locked` | 成功；3,198,793 bytes |
| CLI 契约 | `node --import tsx .../ai-native-research-verify.mjs --write` | 16 项检查通过；63 次执行 |
| TS 测试 | `npm test --workspace @stepmark/core` | 264 通过 / 0 失败 |
| TS 类型 | `npm run typecheck --workspace @stepmark/core` | 通过 |
| 独立参考 | `python -B .../ai-native-research-phase3-reference.py --write` | 70/70 通过 |
| 合成实验 | `python -B .../ai-native-research-phase3-experiments.py --write` | 完成；见下 |
| B08X 合成后验 | `python -B .../ai-native-research-phase3-b08x.py --write` | 10 类检查；已知增益 0.4946 nats；拒绝路径通过 |
| 路径原目录 | `python .../ai-native-research-path.py --require-engine` | ok |
| 空格/中文副本 | 参考/verify/B08X + 路径 helper | 70/70；16 checks；B08X 通过 |
| 外部 engine override | `STEPMARK_RESEARCH_ENGINE=<仓库外含空格/中文路径>` | 16 项检查通过；报告记 `external:sha256` |
| 相对 engine override | 非根 cwd + 相对 `STEPMARK_RESEARCH_ENGINE` | 以 repositoryRoot 解析通过 |
| 缺 binary | override 指向不存在文件 | helper/verify fail closed，不造结果 |

## 产物位置

- Rust：`packages/core/native-research/src/models/{hier,context,learning,intervention}.rs`，`registry.rs`、`result.rs`、`tests/library_boundary.rs`。
- TS：`packages/core/src/ai-native-research/validate.ts`、`posterior.ts`（B08X 来源 DTO/门禁）、`fixtures/`、`test/ai-native-research-{fixtures,protocol}.test.ts`。
- 脚本：`packages/core/scripts/ai-native-research-{verify.mjs,path.mjs,phase3-fixtures.py,phase3-reference.py,phase3-experiments.py,phase3-b08x.py,path.py}`；旧 `ai-native-research-experiments.py` 入口改用共享 helper。
- 契约/交接：`docs/research/ai-native-v3/phase3/`（HANDOFF、MODEL_CONTRACTS、MODEL_MANIFEST、MODEL_MODULE_MAP、PATH_AUDIT、TASK_LEDGER、checksums）。
- 验证报告：`docs/validation/ai-native-v3/phase3/`（METHODS、DATA_RIGHTS、REFERENCE_COMPARISON、SYNTHETIC_RECOVERY、REAL_DATA_RESULTS、CLI_CONTRACT_RESULTS、PERFORMANCE、PATH_TESTS、COMPLETION_AUDIT）。
- 任务账本：`docs/research/ai-native-v3/phase3/TASK_LEDGER.md`。

## 构建与依赖版本

| 组件 | 版本 |
|---|---|
| 基线 commit | `00aa214a38b2a8ad4d77676d86585209f02fea08`（HEAD 未变） |
| rustc / cargo | 1.100.1 |
| Node / npm | v24.14.1 / 11.11.0 |
| Python | 3.12.10 |
| NumPy / SciPy | 2.5.5 / 1.18.1 |
| OS | Windows 10.0.26300 x64 |
| release 引擎 SHA-256 | `9463d535b7886ff306a3000fc0b1166c007d954c7522f8b4834bb407a9de654f` |
| release 引擎大小 | 3,198,793 bytes |

Python 依赖使用系统解释器实测；未把 venv 或依赖包加入仓库。完整文件哈希见 `docs/research/ai-native-v3/phase3/checksums.sha256`。

## 状态

| 项 | 状态 |
|---|---|
| B03/B05/B07/B09 工程/算法 | TESTED_OFFLINE |
| B03/B05/B07/B09 科学效度 | BLOCKED（无真实授权数据） |
| B07 参数识别性 | 负结果；单人 10 测试不足以稳定识别 5 参数 |
| B06X / B10X | DEFERRED（缺校准锚题/评分者交叉、同人可比时序） |
| B08X | TESTED_OFFLINE（合成）；后验来源 DTO/门禁与 release CLI 检查通过；生产后验服务未实现 |
| B11 | HANDOFF_READY |
| Linux/WSL/容器/macOS | DEFERRED_BY_USER |
| Rust fmt | 未执行（rustfmt 缺失） |

## 需要用户/A 侧决定的事

1. **真实数据**：如果要解除科学效度 BLOCKED，需要用户批准并给出有许可的数据；本轮未获批准。
2. **B07 数据设计**：单用户 10 个二元测试无法稳定识别 5 参数；需要更多独立测试、跨任务迁移证据或改设计。不能靠调参把负结果变成正结果。
3. **B06X/B10X**：需要校准锚题/评分者交叉与同人可比时序；否则保持 DEFERRED。
4. **产品接入**：A 侧负责应用注册、数据库、Provider、权限；本轮引擎只返回研究结果，`adoptionAllowed:false`。
5. **rustfmt**：若要强制格式门禁，需要安装 `rustfmt` 组件；当前未安装，未声称通过。

## 运行方式

```bash
# 构建
cargo build --release --locked --manifest-path packages/core/native-research/Cargo.toml

# 一次性重录夹具（会调用 release 引擎）
python -B packages/core/scripts/ai-native-research-phase3-fixtures.py
node --import tsx packages/core/scripts/ai-native-research-verify.mjs --write

# 独立验证
python -B packages/core/scripts/ai-native-research-phase3-reference.py --write
python -B packages/core/scripts/ai-native-research-phase3-experiments.py --write
python -B packages/core/scripts/ai-native-research-phase3-b08x.py --write

# 回归
cargo test --offline --manifest-path packages/core/native-research/Cargo.toml
npm test --workspace @stepmark/core
npm run typecheck --workspace @stepmark/core
```

外部引擎覆盖：

```bash
STEPMARK_RESEARCH_ENGINE="/path with spaces/stepmark-research-engine.exe" \
  node --import tsx packages/core/scripts/ai-native-research-verify.mjs
```

## 运维/边界

- 未启动开发服务器、数据库或生产服务；服务生命周期由用户控制。
- 未执行 `git commit`/`push`/远端写入；工作树改动保持未提交。HEAD 仍为基线。
- 未在 Linux/WSL/容器/macOS 运行；这些平台未验证。
- 路径含空格/中文已实测；Git Bash 控制台中文显示可能乱码，但路径解析/读写成功。
- 性能数字是冷进程单请求，不是吞吐或容量结论。
- 所有合成/夹具结果不能替代真实用户科学验证。

## 建议下一步

1. 评审 `MODEL_CONTRACTS.md` 与 `MODEL_MANIFEST.json`，确认 A 侧接入边界。
2. 若继续 B07，先做数据设计评审，明确需要多少独立测试/迁移任务；不要在没有新证据时调参。
3. 若继续 B06X/B10X，先解决数据授权与设计，而不是写模型。
4. 安装 `rustfmt` 后补一次格式门禁；再跑全量回归。
5. 真实数据接入前，保持 `adoptionAllowed:false` 和研究状态。