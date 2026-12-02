# StepMark V3.1 研究引擎交接（B 侧，2026-12-01）

基线：`main@dc67852b13fcb9525bbb67a0915c1d4d9e156ec1`。本交接包未提交、未推送 GitHub；工作树位于 `E:\StepMark`。

## 1. 交付范围

| 批次 | 项目 | 状态 |
|---|---|---|
| 首批 | B00 协议与夹具、B01 验证方法/数据清单、B06 q 波动与四项能力、B10 滞后关联 | 已交付 |
| 第二批 | B02 双维习惯、B04 融合、B08 信息增益 | 已交付 |
| 后续 | B03 分层习惯、B05 情境、B07 学习遗忘、B09 干预 | 未实现；`describe` 标为 pending，调用返回 `UNSUPPORTED` |

五种已实现模型均 `researchStatus:"RESEARCH"`，每次结果都返回 `adoptionAllowed:false`。

## 2. 文件与校验和

新增文件（全部未跟踪，未修改既有生产文件）：

- Rust 独立 crate：`packages/core/native-research/`（`Cargo.toml`、`Cargo.lock`、`src/main.rs`、`protocol.rs`、`stats.rs`、`rng.rs`、`result.rs`、`registry.rs`、`mode_tests.rs`、`models/{mod,common,volatility,measurement,lagged,dual,fusion,utility}.rs`）。
- TS DTO 与验证器：`packages/core/src/ai-native-research/{types.ts,validate.ts,index.ts}`，22 个请求夹具及其 `expected/` 响应。
- 契约测试：`packages/core/test/ai-native-research-protocol.test.ts`、`ai-native-research-fixtures.test.ts`。
- 脚本：`packages/core/scripts/ai-native-research-{fixtures.py,verify.mjs,reference.py,experiments.py,dataset-inventory.py}`。
- 验证文档：`docs/validation/ai-native-v3/`（方法、数据清单、独立参考、合成实验、模型结果、构建验证、日志、复跑聚合）。
- 本交接：`docs/research/ai-native-v3/HANDOFF.md`。

完整 SHA-256 清单：`docs/research/ai-native-v3/checksums.sha256`（对 `packages/core/native-research/src`、`Cargo.toml`、`Cargo.lock`、TS 模块、夹具、测试、脚本和本目录文档逐文件计算；不含 `target/` 构建产物）。release 二进制单独：

```
35e4ffd09560292d073384bc538fdae1a9b1300d9e655ee2c09fcfee94509d0d  packages/core/native-research/target/release/stepmark-research-engine.exe
```

## 3. 构建与验证命令

从仓库根运行；Rust 需在 PATH（本机为 `C:\Users\kkxin\.cargo\bin`）：

```text
cargo build --release --locked --manifest-path packages/core/native-research/Cargo.toml
cargo test --locked --manifest-path packages/core/native-research/Cargo.toml
cargo clippy --locked --manifest-path packages/core/native-research/Cargo.toml --all-targets -- -D warnings
npm test
npm run typecheck
```

实测（详见 `docs/validation/ai-native-v3/ENGINE_BUILD_VERIFICATION_2026-12-01.md`）：

- 构建、测试、clippy 退出码均为 0；Rust 26 项测试全部通过。
- `npm test` 256 项通过；`npm run typecheck` 的 core / contracts / web 均通过。
- 夹具：`node --import tsx packages/core/scripts/ai-native-research-verify.mjs` → 12/12 合同检查，22 次执行。
- 独立参考：`python -B packages/core/scripts/ai-native-research-reference.py` → 67/67。
- 合成实验：`python -B packages/core/scripts/ai-native-research-experiments.py`。
- 数据复跑：`node --import tsx packages/core/scripts/validate-adaptive-automaticity.mjs <Edgren CSV> <Fiorella ZIP>`、`python -B packages/core/scripts/evaluate-habirupt-forecasts.py`、随后运行 `python -B packages/core/scripts/ai-native-research-dataset-inventory.py`。

## 4. 可执行样例

`describe`：

```bash
printf '%s\n' '{"protocolVersion":1,"requestId":"cap-1","op":"describe"}' \
  | packages/core/native-research/target/release/stepmark-research-engine.exe
```

任一完整 `run` 夹具（文件本身是单行信封）：

```bash
packages/core/native-research/target/release/stepmark-research-engine.exe \
  < packages/core/src/ai-native-research/fixtures/utility-no-action.json
```

实际响应（节选）：

```json
{"ok":true,"op":"run","protocolVersion":1,"requestId":"run-utility-no-action","result":{"adoptionAllowed":false,"engineLanguage":"rust","engineVersion":"0.1.0","status":"OK","output":{"adoptionAllowed":false,"decision":"no_action","priorEntropyNats":0.6108643020548935,"questions":[{"questionKey":"blocked","status":"REJECTED","reason":"NO_CONSENT"},{"questionKey":"flat","status":"ELIGIBLE","reason":"UNINFORMATIVE","informationGainNats":0.0,"netUtility":0.0}],"reasonCode":"NO_POSITIVE_NET_UTILITY"}}}
```

q 的 select / predict / score、缺校准、未来标签扰动、未知模式、超预算、双维、融合、滞后、提取评分等样例在 `packages/core/src/ai-native-research/fixtures/`，对应预期在 `expected/`。

## 5. 模型适用范围

| 模型 | 模式与阶段 | 适用范围 | 不适用范围 |
|---|---|---|---|
| `ability-irt-research-v1` | `volatility` select/predict/score；`measurement` select | 单序列 ordinal_0_4、已校准、独立作答；行为等级描述 | 潜在能力值、人口百分位、动态 GRM/MIRT、评分者效应 |
| `habit-dual-v1` | `dual` select/predict/score | 启动/执行分开的 0–4 自评；同日去重、迟到排除 | 缺失维度的推断；跨维度借信息 |
| `stacking-time-v1` | `fusion` select/predict/score | 若干候选对同一目标的分布，训练窗学单纯形权重 | 跨尺度/错位目标；无标签训练 |
| `evidence-utility-v1` | `utility` decide/score | 后验已知的问题选择、净效用、拒绝 | 未校准后验；真实标注质量断言 |
| `habit-ability-lag-v1` | `lagged` select/score | 同人配对、带时间习惯与能力；预测关联 | 因果结论；缺同人配对；公开数据替代 |

结果状态：`OK / INSUFFICIENT / INVALID / BUDGET_EXCEEDED / UNSUPPORTED`；效果不优于基线仍可为 `OK`，科学结论另写。
`volatility` 的 score 直接消费冻结的预测分布与标签。`fusion` / `lagged` 的 score 用锁定权重或系数对“预测时已生成”的候选/目标重算确定性结果；标签只进入损失计算，不进入参数、权重、特征或滞后选择。

## 6. 结果入口

- 方法（预先登记）：`docs/validation/ai-native-v3/B01_VALIDATION_METHOD.md`
- 数据清单与复跑：`DATASET_INVENTORY.md`
- 独立数值参考：`REFERENCE_COMPARISON.md`（67/67）
- 合成回收与失败案例：`SYNTHETIC_RECOVERY.md`
- 模型结果：`RESULTS_B06_2026-12-01.md`、`RESULTS_B10_2026-12-01.md`、`RESULTS_B02_B04_B08_2026-12-01.md`
- 夹具执行明细：`fixture-run.json`；构建日志：`logs/`

## 7. 阻塞项

1. **真实产品证据**：B02/B04/B08/B10 的产品效度需要 A 方授权的真实用户证据与独立标注；本包只有合成夹具与公开自评数据复跑。
2. **真实同人习惯—能力配对**：公开数据无逐日习惯/练习剂量与独立能力结局，B10 只能用 StepMark 自有数据；当前没有该数据。
3. **锚题/交叉评分**：缺少多锚题和评分者交叉设计，B06 的潜在能力值与百分位保持 `null`。
4. **后续模型**：B03/B05/B07/B09 未实现，按 `describe` 的 pending 列表返回 `UNSUPPORTED`。
5. **产品接入**：研究模式全部 `adoptionAllowed:false`，由 A 按已交付模式决定接入；本包不包含鉴权、持久化、超时/资源限制和数据库映射。
6. **未提交**：按要求未 commit、未 push，文件保持工作树状态。

---

## 8. V3.2 A 侧接口复核（2026-12-01 追加）

本节不修改上述 V3.1 科研结论，只记录本地 `E:\StepMark` 的独立工程复核。

- `checksums.sha256` 的 94 个交接条目已重新执行 `sha256sum -c`，全部匹配。
- crate 已提取 `src/lib.rs` 公共边界，`main.rs` 仅保留有界 UTF-8 JSON Lines CLI。独立复跑为 Rust 45/45、Clippy 零告警、release 构建成功、12 项契约检查/22 次真实执行、Python 67/67。当前 release SHA-256 为 `ddea94a3022dbd53e88474d2ddc470220004b7bab5b5115fb828d1789fcf8042`。新增一项仅调整 B10 score 的可配置参与者下限：显式 `minimumParticipants:1` 可计算本人误差，但跨参与者区间仍为 `null`；原多人公式及默认门槛未改。
- 当前环境未安装 `rustfmt`，所以未执行 `cargo fmt --check`；这不是格式检查通过。
- volatility、dual、fusion、lagged 的 locked config 保留算法边界并增加严格 SHA-256 一致性校验。键序、Unicode、整数/浮点身份、跨语言 JSON 往返、篡改配置和只篡改摘要均有定向测试；没有删除一致性检查来通过测试。
- TS 侧使用固定路径、无 shell、真实二进制 hash、DTO 身份、预算、输入修订及精确 request/response 文本 hash。AI 只能从统一注册表与真实 `describe` 的交集提出有界选择；应用层重新验证，Provider 不写数据库或晋级状态。
- B02/B04/B06/B08/B10 的真实 owner 输入 → 统一 Worker → Rust → fenced PostgreSQL → owner 读取均已接线并复跑；B02/B04/B06/B10 有实际研究 UI 投影，B08 复用 assistant 的现有追问门禁。B06 volatility 与 measurement 均有 owner GET/UI，读取层重算精确哈希并绑定 response.result，合法非 OK 与篡改结果不会显示为等待或 ready，聚焦 14/14；B02 canonical 修订包含 asOfMs，B02/B04 的非空 locked 缺 SHA-256 时在 select 后停止；B04 覆盖生产同 modelCode 双角色候选及 select-only INSUFFICIENT；B10 区分过程失败与证据不足。完整 Web 集成 **394/394**，生产构建通过；证据细节以 `docs/engineering/AI_NATIVE_INTEGRATION_REPORT.md` 与完成审计为准。
- B03/B05/B07/B09 仍未实现并保留 pending/`UNSUPPORTED`；B02/B04/B06/B08/B10 全部继续 `adoptionAllowed:false`。合成夹具、真实 Provider 调用和真实原生计算分别记录，均不等于独立真实用户数据效度。