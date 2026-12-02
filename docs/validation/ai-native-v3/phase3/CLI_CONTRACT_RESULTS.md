# CLI 契约验证结果

日期：2026-12-02。二进制：`packages/core/native-research/target/release/stepmark-research-engine.exe`。

## 命令与结果

```bash
node --import tsx packages/core/scripts/ai-native-research-verify.mjs --write
```

```
PASS describe lists all nine implemented research models
PASS volatility select matches the TypeScript studyAbilityVolatility reference exactly
PASS volatility predict distribution matches the TypeScript state-space replay
PASS volatility score ordinal log loss matches direct arithmetic
PASS missing calibration is INSUFFICIENT and observation budget is enforced
PASS future label perturbation keeps the locked q but changes outer loss
PASS measurement reports four independent behavior levels and leaves theta null
PASS lagged analysis is paired per person (targets=38, people=5)
PASS dual habit keeps a missing dimension missing
PASS fusion learns non-negative simplex weights and beats the uniform incumbent
PASS utility picks a positive-gain question, returns no_action, and scores extraction quality
PASS hierarchical habit transfers only when the holdout interval clears zero and falls back otherwise
PASS context shifts the ordinal prediction without changing the frozen long-term theta
PASS dual learning beats the single-state baseline, freezes predictions and never claims transfer
PASS intervention rules honor refusal, consent, history shrinkage and closed feedback only
PASS duplicate targets, scale mismatches, candidate misalignment and unknown modes are rejected
16 contract checks passed across 63 executions
```

说明：`--write` 会执行全部 62 个请求夹具并额外记录 hydrated lagged 请求，所以执行数为 63；不写盘时为 62。

## 夹具规模

- 请求夹具：62 个（`packages/core/src/ai-native-research/fixtures/*.json`）。
- 已记录响应：62 个（`fixtures/expected/*.response.json`）。
- 其中 B03/B05/B07/B09 请求 40 个，覆盖正常 select/predict/score/decide、结构负例和语义负例。
- `describe` 显示 9 个模型、`implementedModelCount:9`、`pendingModelCount:0`、`pendingModels:[]`、`adoptionAllowed:false`。

## B03/B05/B07/B09 关键状态

| 夹具 | 状态 | 关键断言 |
|---|---|---|
| hier-select | OK | 迁移 holdout 区间下界 >0，`ratesSource:transfer`，40 观测 |
| hier-negative-transfer | OK | `incumbent_fallback`，不声称迁移 |
| hier-future-rating | OK | `trainingCutoffMs=20d`，仅 20 条可见 |
| hier-low-sample | INSUFFICIENT | `INSUFFICIENT_TARGET_EVIDENCE` |
| hier-bad-hash / missing-hash | INVALID | 哈希缺失/篡改拒绝 |
| hier-over-budget | BUDGET_EXCEEDED | `OBSERVATION_BUDGET_EXCEEDED` |
| context-select | OK | `effectiveModel:context`，holdout 区间下界 >0 |
| context-predict | OK | `selectedModel:context`，长期 θ 未修改，概率与 baseline 不同 |
| context-low-sample | INSUFFICIENT | `INSUFFICIENT_COMPLETE_CONTEXT_EVIDENCE` |
| context-missing-calibration | INVALID | `INVALID_BASELINE` |
| learning-select | OK | `chosenModel:dual`，`dualIdentifiable:true`，dual NLL < single |
| learning-single-scale | INSUFFICIENT | `DUAL_SCALE_NOT_IDENTIFIABLE` |
| learning-transfer | INSUFFICIENT | `transfer:unknown` |
| learning-over-budget | BUDGET_EXCEEDED | `OBSERVATION_BUDGET_EXCEEDED` |
| intervention-decide | OK | 规则选择 task_decomposition，`rule_only` |
| intervention-history | OK | 历史收缩，`POSITIVE_SHRUNK_UTILITY` |
| intervention-refused / sensitive | OK(no_action) | `USER_REFUSED` / `SENSITIVE_NOT_CONSENTED` |
| intervention-score | OK | 2 条 progress、1 次拒绝、realizedUtility=30、`causalClaim:false` |
| intervention-tampered-decision | INVALID | `DECISION_HASH_MISMATCH` |
| intervention-future-feedback | INVALID | `FUTURE_FEEDBACK` |

## TS 校验器

- 结构负例（7 个）由 TS 校验器拒绝：context 超量程、两个错误 scale、概率不合 1、缺 hash、缺 decisionId、非法 dose。
- 语义负例（哈希篡改、重复 revision、重复目标、预算、未来信息等）由 TS 接受，交给引擎返回 `INVALID`/`INSUFFICIENT`/`BUDGET_EXCEEDED`；这是有意的分层。
- `npm test --workspace @stepmark/core`：264 个测试全部通过（包含 26 个 research fixture/protocol/posterior 测试）。

## B08X 真实引擎合成检查

`python -B packages/core/scripts/ai-native-research-phase3-b08x.py --write` 不走夹具回放，而是直接向 release 引擎发送已知后验请求：

- 已知后验 `[0.5,0.5]` + `0.95/0.05` 答案似然 → `ask`，信息增益 0.494632 nats。
- 无信息、隐私净效用 ≤0、冷却、未同意、`posteriorSupported:false` → `no_action`。
- 后验和≠1、答案分布和≠1、重复 state、未知字段 → 声明错误码。
- 结果写入 `docs/validation/ai-native-v3/phase3/b08x_experiments.json`。

## Rust 内置验证

- `cargo test --offline`：54 lib + 4 CLI + 10 config_hash + 5 library_boundary = 73 通过，0 失败。
- `cargo clippy --offline --all-targets -- -D warnings`：通过。
- `cargo fmt --check`：未执行成功，工具链未安装 `rustfmt`；见 `COMPLETION_AUDIT.md`。

## 复现

```bash
node --import tsx packages/core/scripts/ai-native-research-verify.mjs --write
```

外部 engine override 与空格/中文路径测试见 `PATH_TESTS.md`。