# Phase 3-B 方法说明

日期：2026-12-02。对象：StepMark `packages/core/native-research` 的四个研究模型（B03/B05/B07/B09）。所有结论仅限 Windows 上的工程/算法离线验证；不是产品有效性或真实用户科学结论。

## 1. 协议与工程边界

- 入口：`target/release/stepmark-research-engine.exe`，stdin 一行 JSON 请求，stdout 一行 JSON 响应。
- `protocolVersion:1`、`schemaVersion:2`、最大帧 `8 MiB`、`requestId` 1–128 字符。
- 每个请求只产生一个响应；`op:describe` 或 `op:run`。未知模型/模式在路由层拒绝。
- 所有 run 结果固定 `adoptionAllowed:false`；不使用生产数据库、不写入用户数据、不发外部消息。
- 研究输出与产品注册解耦：A 侧若未来接入，必须另行实现 DB/Provider/权限；本轮不触碰。

## 2. B03 分层习惯速率

数据：同一人的多个习惯主题（如阅读/运动），每个评级带一个“下一步动作”标签：强化、下降、恢复或 none。配对为相邻评级 `(previous_level, transition, next_level)`。

公式：

```
rate(z) = 0.02 + 0.33 * sigmoid(z)
h(level) = hMin + (hMax-hMin) * min(level,4)/4
mean = h + rate*(hMax-h)      # reinforcement / recovery
mean = h - rate*(h-hMin)      # decline
P(next | mean) = GRM(next | mean - (hMin+hMax)/2, discrimination, thresholds)
```

似然与先验：

```
loglik(z) = sum_pair log P(next_pair | mean(previous_pair, transition, rate(z))) 
logpost(z) = loglik(z) - 0.5*((z - priorMean)/priorSd)^2
```

- 其他主题的速率用弱组先验 `N(0, tauGroupSd^2)` 拟合（MAP + Laplace）。
- 目标主题的留一主题先验：单主题时均值为该主题 MAP z，`sd=sqrt(tauUserDefaultSd^2+tauTopicSd^2)`；多主题时使用逆方差加权均值与 DerSimonian-Laird 型组间方差。组先验均值始终不包含目标主题自身。
- `map_z` 用 200 次黄金分割在 `[-8,8]`；Laplace SD 用 `h=1e-3` 中心二阶差分；门禁为每速率 ≥2 事件、≥2 个不同日期、`|z|` 不饱和、`sd≤3`、Hessian 负定。
- 迁移只在时间后 30% 配对的 holdout 上比较“迁移速率”和“incumbent 速率”的 NLL 差；只有 bootstrap 95% 区间下界 >0 才采用迁移，否则回退 incumbent。
- 失败速率固定为 incumbent，不填充缺失值。

## 3. B05 情境条件能力

长期 θ 来自校准基线并固定；情境只产生增量：

```
eta = theta + x^T beta
P(level | eta) = cumulative_logit(level, eta, discrimination, thresholds)
```

- 特征：sleep 使用完整训练行的总体均值/总体标准差；fatigue/stress/energy 使用量程中点与半宽标准化；timeOfDay 使用 sin/cos；exercise 使用总体标准化。
- 缺失情境不填零；`select` 默认只使用完整行，`predict` 可在训练分布的经验分位数上对缺失特征边际化，并显式输出缺失清单。
- 目标函数为负对数似然 + `0.5*lambda*||beta||^2`；梯度/Hessian 使用观测信息，Cholesky 求解；条件数写入诊断。
- 训练/验证按时间切分；只有 holdout 改善区间下界 >0 才启用 `effectiveModel:context`，否则保持基线。无论是否启用，长期 θ 都不被修改。
- 预测输出候选与基线两套概率，便于审计。

## 4. B07 双时间尺度学习

状态：

```
f_t = f_{t-1} * exp(-lambdaFast * dt) + kFast * dose * (1 - f_{t-1} * exp(-lambdaFast*dt))
s_t = s_{t-1} * exp(-lambdaSlow * dt) + kSlow * dose * (1 - s_{t-1} * exp(-lambdaSlow*dt))
P(recall) = guess + (1 - guess - lapse) * (w*f + (1-w)*s)
```

- `f`/`s` 夹在 [0,1]；`guess/lapse` 固定或从输入给出，必须满足 `guess,lapse∈[0,0.5]` 且和 ≤0.95。
- 5 个自由参数在无约束空间（sigmoid/log 变换）用 Nelder-Mead 多起点拟合；单状态与半衰期基线作为对照。
- 识别门禁：≥8 个非迁移测试、≥4 个测试日期、≥3 次练习、测试间隔比足够、Hessian 条件数/协方差可用；否则 `INSUFFICIENT / DUAL_SCALE_NOT_IDENTIFIABLE`，仍锁定单状态或半衰期候选。
- `predict` 只用 `atMs < predictAtMs` 的练习事件重放，不使用测试结果泄漏；迁移目标无独立未训练任务时固定 `INSUFFICIENT`。
- 参数不确定性用协方差 Monte Carlo 传播（200 次，固定 seed）；不可用则区间为 null。
- **限制**：单人少量二元测试不能可靠识别 5 个参数（见 `SYNTHETIC_RECOVERY.md`）。研究状态不得解释为已验证学习律。

## 5. B09 干预规则层

固定候选目录（进步先验/负担/风险/所需障碍）：

| 候选 | 进步 | 负担 | 风险 | 所需障碍 |
|---|---:|---:|---:|---|
| task_decomposition | 0.55 | 25 | 5 | task_size |
| difficulty_adjustment | 0.50 | 15 | 8 | difficulty + energy |
| cue | 0.45 | 10 | 3 | cue + time |
| feedback | 0.40 | 8 | 4 | feedback |
| rest | 0.35 | 3 | 2 | energy + sensitive |
| replanning | 0.50 | 20 | 10 | schedule |
| no_action | 0 | 0 | 0 | — |

授权门禁：目标批准/未撤销、范围含 habit、`state.phase` 允许、冷却未激活、证据状态充分、敏感障碍已同意、负担不超过偏好。任一失败返回 `no_action`，不生成候选推荐。

历史收缩：

```
expected = (n0*prior + sum(values)) / (n0 + n)
net = progressWeight*expected - burdenWeight*burden - riskWeight*risk
```

无历史时按目录顺序选第一个合格候选（规则先验），效用字段为 null；有历史时只选 `net > minimumNetUtility` 的最大者，否则 no_action。

决策身份：

```
policy = {model, catalog, utility, windowDays, policyVersion}
policyHash = SHA256(canonical_json(policy))
decisionId = SHA256(canonical_json({ownerKey, goalRef, goalVersion,
              selectedCandidateId, windowStartMs, windowEndMs,
              policyHash, policyVersion}))
```

`score` 只接受冻结窗口内、关闭、独立、同决策/所有者/候选的反馈；拒绝单独计数，不进入进步/负担均值；输出 `causalClaim:false`。

## 5.1 B08X 主动学习后验门禁

仅在存在来源合格、版本匹配、非未来、带独立证据数与使用权利的后验时，才计算问题信息增益。来源 DTO 由 `packages/core/src/ai-native-research/posterior.ts` 校验；不通过则不得把 `posteriorSupported` 置真。

```
H(p) = -sum_s p_s log p_s
P(a) = sum_s p_s P(a|s)
H(post|a) = H(normalize(p_s P(a|s)))
IG = H(prior) - sum_a P(a) H(post|a)
net = w_info * IG - w_burden * burden - w_privacy * privacy
ask 当且仅当 supported、consent、非冷却、IG>0、net>minimum
```

合成已知例：`[0.5,0.5]` 先验、`0.95/0.05` 答案似然，IG=0.494632 nats。真实 release CLI 同时验证无信息、隐私成本、冷却、拒绝、unsupported、错误尺度、重复状态与未知字段。该门禁不实现生产后验服务，也不证明真实用户答案似然已校准。

## 6. 规范哈希

Rust 的 canonical JSON：对象键排序；字符串用 JSON 转义；整数按十进制；浮点按 `f` + 64 位 IEEE-754 十六进制位模式；数组保序。SHA-256 后小写十六进制。Python 独立参考用同一规则，已验证 `{"n":1.0}` 与 `{"n":1}` 的已知哈希区分。

## 7. 夹具与验证层次

1. Rust 单元/集成测试：数值路径、门禁、哈希篡改、未来信息、预算。
2. release CLI 夹具：`fixtures/*.json` → `fixtures/expected/*.response.json`（62 个请求/响应）。
3. TS 校验器：结构 DTO + 拒绝明显坏请求；语义拒绝由引擎完成。
4. 独立 Python 参考：不执行 Rust，重算 B03/B05/B07/B09 核心数值并比对夹具（70 项）。
5. 固定种子合成实验：恢复/负控/识别性（B03/B05 恢复，B07 识别性负结果，B09 规则）。

## 8. 复现命令

```bash
# 在仓库根目录
cargo test --offline --manifest-path packages/core/native-research/Cargo.toml
cargo clippy --offline --all-targets --manifest-path packages/core/native-research/Cargo.toml -- -D warnings
cargo build --release --locked --manifest-path packages/core/native-research/Cargo.toml

python -B packages/core/scripts/ai-native-research-phase3-fixtures.py
node --import tsx packages/core/scripts/ai-native-research-verify.mjs --write
python -B packages/core/scripts/ai-native-research-phase3-reference.py --write
python -B packages/core/scripts/ai-native-research-phase3-experiments.py --write

npm test --workspace @stepmark/core
npm run typecheck --workspace @stepmark/core
```

`cargo fmt --check` 未执行：当前 Windows 工具链未安装 `rustfmt` 组件；不得把未执行写成通过。代码保持现有格式，clippy `-D warnings` 通过。