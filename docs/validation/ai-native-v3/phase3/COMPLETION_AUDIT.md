# Phase 3-B 完成审计

日期：2026-12-02。基线：`main@00aa214a38b2a8ad4d77676d86585209f02fea08`。HEAD 未变；无 commit/push/远端写入。

## 任务状态

| ID | 状态 | 证据 | 未完成/限制 |
|---|---|---|---|
| B00 | IMPLEMENTED | 基线 commit 已核对；原工作树干净 | 无 |
| B01P | TESTED_OFFLINE | `ai-native-research-path.py`；`PATH_TESTS.md`；原目录 + 空格/中文副本 + 外部 override | 未测 UNC/网络盘/Linux；未改既有 habit-fit cwd 工具 |
| B03 | TESTED_OFFLINE | `models/hier.rs`（7 单测）；14 个夹具；TS 校验/测试；独立参考；合成恢复 | 真实数据 BLOCKED |
| B05 | TESTED_OFFLINE | `models/context.rs`（6 单测）；8 个夹具；TS；参考；合成恢复 + 零信号负控 | 真实数据 BLOCKED |
| B07 | TESTED_OFFLINE | `models/learning.rs`（7 单测）；9 个夹具；TS；参考；识别性负实验 | 5 参数单人识别不足；真实数据 BLOCKED |
| B09 | TESTED_OFFLINE | `models/intervention.rs`（7 单测）；9 个夹具；TS；参考；规则实验 | 真实闭环反馈/因果效果 BLOCKED |
| B06X | DEFERRED | `docs/research/ai-native-v3/phase3/MODEL_CONTRACTS.md`、`REAL_DATA_RESULTS.md` | 缺校准锚题/评分者交叉；未实现 |
| B10X | DEFERRED | `docs/research/ai-native-v3/phase3/MODEL_CONTRACTS.md`、`REAL_DATA_RESULTS.md` | 缺同人可比时序；未实现 |
| B08X | TESTED_OFFLINE（合成） | `posterior.ts` 来源 DTO/门禁 + fixtures test；`ai-native-research-phase3-b08x.py` 真实 release CLI 10 类检查；`b08x_experiments.json` | 后验服务/存储未实现；无生产接入；无真实答案似然 |
| B11 | HANDOFF_READY | `docs/research/ai-native-v3/phase3/HANDOFF.md`、`MODEL_MANIFEST.json`、`MODEL_MODULE_MAP.md`、`checksums.sha256` | 交接包完成；真实数据/平台仍未验证 |

## 硬门禁对照

| 门禁 | 结果 | 证据 |
|---|---|---|
| 真实 Rust 数值实现 | 通过 | 四个模型文件含实际 MAP/Laplace、Newton/Fisher、Nelder-Mead、规则实用函数；非 mock |
| 独立 Python 参考 | 通过 | 70/70 检查；不执行 Rust；见 `reference_comparison.json` |
| 合成/负例实验 | 通过（含负结果） | 10/10/5 种子 + B09 规则；B07 明确负识别性；B08X 已知后验增益 0.4946 nats 与拒绝门禁；见 `synthetic_experiments.json`、`b08x_experiments.json` |
| TS DTO/校验 | 通过 | 9 模型路由；结构负例拒绝；语义负例交引擎；B08X 后验来源 DTO 拒绝同主题/未来/版本/权利/证据不足；core typecheck 通过 |
| Release CLI 夹具 | 通过 | 62 请求/62 expected；16 项契约检查；63 次执行（含 hydrated） |
| 全仓 B 侧路径审计 | 通过（Windows） | 无写死盘符；空格/中文副本通过；外部引擎 override 通过 |
| 全结果 `adoptionAllowed:false` | 通过 | run envelope；TS/Rust 测试断言 |
| 不伪造真实数据 | 通过 | 所有新夹具 `dataOrigin:synthetic`；真实数据 BLOCKED |
| 不 commit/push | 通过 | 未执行 Git 写入；HEAD 保持基线 |
| 平台 | 部分 | 仅 Windows 实测；Linux/WSL/容器/macOS DEFERRED_BY_USER |
| 格式门禁 | 无法验收 | `cargo fmt --check` 因未安装 rustfmt 未执行；未声称通过 |

## 实际命令与结果

| 命令 | 结果 |
|---|---|
| `cargo test --offline` | 73 passed, 0 failed |
| `cargo clippy --offline --all-targets -- -D warnings` | passed |
| `cargo build --release --locked` | passed；3,198,793 bytes |
| `cargo fmt --check` | not run / rustfmt missing |
| `node --import tsx packages/core/scripts/ai-native-research-verify.mjs --write` | 16 checks, 63 executions |
| `python -B packages/core/scripts/ai-native-research-phase3-reference.py --write` | 70/70 |
| `python -B packages/core/scripts/ai-native-research-phase3-experiments.py --write` | completed；见下 |
| `python -B packages/core/scripts/ai-native-research-phase3-b08x.py --write` | completed；已知增益 0.4946 nats；拒绝路径全部通过 |
| `npm test --workspace @stepmark/core` | 264 passed, 0 failed |
| `npm run typecheck --workspace @stepmark/core` | passed |
| 空格/中文副本 reference | 70/70 |
| 外部引擎 override | 16 checks |

## 不利结果与未验收项（必须保留）

1. **B07 识别性负结果**：5 个种子中 dual 训练 NLL 均未优于 single（delta 平均 +0.2719），参数平均绝对误差 0.2361。单人 10 次二元测试不能稳定识别 5 参数；不得把参数当已验证学习律。
2. **B05 恢复误差**：平均系数绝对误差 0.1343，最大 0.2326；不是精确恢复。
3. **B03 alpha 偏差**：平均 signed −0.0617（轻微低估），虽平均绝对误差 0.0617。
4. **真实数据**：完全没有；科学效度 BLOCKED。无校准锚题、无评分者交叉、无同人可比时序。
5. **Rust fmt**：未执行成功；工具链缺 rustfmt。不能写成“格式通过”。
6. **expected JSON 数值类型损失**：Node `JSON.stringify` 把整数值浮点写成整数；锁定哈希必须用请求夹具中的 lock 校验。参考脚本已按此处理。
7. **Linux/WSL/容器/macOS**：DEFERRED_BY_USER，未运行。
8. **性能**：只有冷进程单请求中位数；无吞吐/内存/并发/长稳结论。

## 结论

工程/算法层面：四个模型已真实实现、接入协议、夹具、TS 校验、独立参考和离线测试，交接包齐全。
科学层面：B03/B05 有有限合成恢复；B07 明确识别性不足；B09 仅规则层。四者均未在真实授权数据上验证，全部保持 `adoptionAllowed:false` 与 RESEARCH；真实数据效度 BLOCKED。

不以完成百分比替代以上状态。
## M01–M06 模块化门禁

| 门禁 | 状态 | B 侧证据 | 限制 |
|---|---|---|---|
| M01 职责与边界 | PASS | 四个模型文件分别负责解析、纯数值、predict/score；`registry.rs` 只路由；模型文件无 DB/HTTP/app 导入（grep 已执行，无命中） | A 的应用用例/仓储不在本轮 |
| M02 依赖方向 | PASS（B 范围） | 模型依赖 `models::common`、`protocol`、`stats`、`result`；无循环导入；`cargo test`/clippy 通过 | 未运行独立依赖图工具；A 组合根未审计 |
| M03 代码可读性 | PASS | 每个模型拆为 parse/fit/predict/score/hash；函数命名表达业务；关键公式有简短说明 | 未做外部代码风格评审 |
| M04 可替换与独立升级 | PASS | 9 个注册项、独立 modelVersion、独立夹具、独立测试；未修改旧五模型数学；只改 registry/result 清单 | 新模型应用注册由 A 完成 |
| M05 独立测试与故障隔离 | TESTED_OFFLINE | 数值模块不依赖 DB/Provider；`unknown_model_failure_does_not_corrupt_other_models` 验证未知模型失败后 describe 与 hier-select 仍成功；全夹具回放 | 没有运营级“禁用某模型”开关；未做真实服务故障注入 |
| M06 人与 AI 可维护 | PASS | `docs/research/ai-native-v3/phase3/MODEL_MODULE_MAP.md`、`MODEL_MANIFEST.json`、`HANDOFF.md`；源码位置/入口/命令/替换说明齐全 | A 需汇总到 `docs/architecture/` |

## AI01–AI10 证据

| 门禁 | 状态 | B 侧交付 | A/集成状态 |
|---|---|---|---|
| AI01 能力发现 | PASS（B） | `docs/research/ai-native-v3/phase3/MODEL_MANIFEST.json` 每个模型含 `capability`：capabilityRef、goals、targetTypes、evidence/calibration/source/time 要求、scales、budget、拒绝原因、可解释字段、closedFeedback、forbiddenActions、`adoptionAllowed:false` | A 尚未由 describe+注册表交集生成运行时能力目录 |
| AI02 主动决策与执行 | TESTED_OFFLINE（B 接口） | 四模型 stages、输入输出、fixtures、decisionId/configHash；B09 no_action | A 的对话→提案→权限→队列→原生→持久化链未在本轮实现/验证 |
| AI03 个体化反馈闭环 | TESTED_OFFLINE（B 接口） | 输出 modelVersion、不确定性（B03 Laplace、B05 SE、B07 covariance/MC）、证据缺口、拒绝原因、独立 score 指标；B09 只消费闭合反馈 | A 的真实反馈回送与策略变化链未验证 |
| AI04 自主性与安全 | PASS（B） | 未授权/证据不足/拒绝/预算 → INSUFFICIENT/BUDGET_EXCEEDED/no_action；所有结果 `adoptionAllowed:false`；哈希/未来/跨 owner 拒绝 | A 的撤权/失败降级/正式基线保护未验证 |
| AI05 独立升级 | PASS（B 范围） | 新模型仅扩展模型实现、registry/result 清单、能力描述、fixtures；未改聊天核心/调度器 | A 的动态能力发现未接入 |
| AI06 两类目标/缺口选择不同模型 | BLOCKED（A） | B 提供可区分的 capability/夹具 | 需要受控 Provider 重现分支；本轮未运行真实 API |
| AI07 闭合反馈改变下一步 | BLOCKED（A） | B09 历史收缩/反馈夹具提供接口 | 需要 A 的同一初始状态对照与回送链 |
| AI08 正常助手入口自动研究任务 | BLOCKED（A） | 四模型 executable + describe | 需要 A 的自动任务产生、入队、原生执行、回执、no_action/错误/越权覆盖 |
| AI09/AI10（由 A 定义） | BLOCKED（A） | 模型契约与科学限制已提供 | 未在 B 范围实现/验证；需按 `AI_CORE.md` 最终契约执行 |

## P2 状态

| 项 | 状态 | 说明 |
|---|---|---|
| B06X 动态 GRM/MIRT、评分者偏差 | DEFERRED | 无校准锚题/评分者交叉；未写代码，未造效标 |
| B10X 稀疏动态关系/DSEM | DEFERRED | 无同人可比时序；未声称因果，未写代码 |
| B08X 主动学习效标/后验可用性 | TESTED_OFFLINE（合成契约/门禁） / BLOCKED（真实产品后验） | `posterior.ts` 定义并测试来源门禁；release CLI 在已知合成后验上计算真实信息增益并遵守隐私/冷却/拒绝；生产后验服务与已校准真实答案似然仍缺，应用默认保留 no_action |
