# 固定种子合成实验与识别性

日期：2026-12-02。脚本：`packages/core/scripts/ai-native-research-phase3-experiments.py`。结果：`docs/validation/ai-native-v3/phase3/synthetic_experiments.json`。

B03/B05/B07/B09 实验只使用独立 Python 参考和固定随机种子，不调用 Rust 引擎；B08X 单独真实调用 release 引擎做已知后验门禁。所有结果都不代表真实用户有效性。

## B03 速率恢复

真值：alpha=0.30、beta=0.15、rho=0.20；每个种子 120 个配对，10 个种子，弱先验 `N(0,1)`。

| 速率 | 平均绝对误差 | 最大绝对误差 | RMSE |
|---|---:|---:|---:|
| alpha | 0.0617 | 0.1124 | 0.0663 |
| beta | 0.0354 | 0.0735 | 0.0426 |
| rho | 0.0325 | 0.0562 | 0.0367 |

结论：在这个合成规模下，三个速率可被弱先验 MAP 恢复到约 0.03–0.06 的平均误差；alpha 有轻微低估（平均 signed −0.0617）。这是机制恢复，不是真实习惯数据验证。

## B05 情境系数恢复与零信号负控

真值：sleep=0.9、fatigue=−0.5；每个种子 200 行，10 个种子，岭 λ=0.1，四阈值 1.2 区分度。

| 指标 | 值 |
|---|---:|
| 平均绝对系数误差 | 0.1343 |
| 最大绝对系数误差 | 0.2326 |
| RMSE | 0.1520 |

零信号负控（打乱结局与情境的对应）：拟合系数 `[0.0675, −0.1177]`，最大绝对值 0.1177，远小于真实效应；未恢复出虚假强关联。

结论：信号存在时可在约 0.13 平均误差内恢复；信号被打乱时不会稳定制造强系数。样本量、阈值和噪声会影响误差，不能外推为真实数据保证。

## B07 识别性（负结果，重要）

真值：`lambdaFast=0.3`、`lambdaSlow=0.002`、`kFast=0.8`、`kSlow=0.5`、`w=0.7`、guess=lapse=0.1；每个种子 5 次练习 + 10 次二元测试，5 个种子，有界 Nelder-Mead。

| 指标 | 值 |
|---|---:|
| 成功拟合 | 5/5 |
| 平均绝对参数误差 | 0.2361 |
| 最大绝对参数误差 | 0.6361 |
| 训练 NLL：dual − single 的平均差 | +0.2719 |
| dual 优于 single 的种子比例 | 0/5 |

结论：**单人 10 个二元测试不能稳定识别 5 个自由参数；在这些种子上，拟合后的双尺度模型甚至没有超过单状态基线。** 因此：

- 不应把 B07 的参数解释为“已恢复的真实学习参数”。
- `select` 的间隔比/Hessian/协方差门禁与 holdout 比较是必要的工程保护，但不是科学证明。
- 冻结夹具使用的种子确实出现了 dual < single（训练 6.2385 < 6.5687；holdout 2.6414 < 2.8959），但这是一个夹具，不是一般识别性证据。
- B07 科学效度保持 BLOCKED；需要更多独立测试、跨任务迁移证据和真实数据授权。

## B09 规则与历史收缩

- 强候选历史 `[0.8,0.85,0.75,0.9]`，n0=2，收缩期望 0.7333，净效用 43.33。
- 弱候选历史 `[0.05,0.1,0,0.15]`，收缩期望 0.20，净效用 7.0。
- 规则选中强候选；无历史时使用规则先验；拒绝/暂停/敏感未同意/证据不足均返回 `no_action`。
- 拒绝不计入进步/负担均值；`causalClaim:false`。

这是规则一致性检查，不是干预效果试验。

## B08X 已知后验信息增益与门禁（真实 release CLI）

脚本：`packages/core/scripts/ai-native-research-phase3-b08x.py`；结果：`docs/validation/ai-native-v3/phase3/b08x_experiments.json`。与前述 Python 参考实验不同，这一组真实调用 release 引擎。

已知先验 `[0.5,0.5]`、答案似然 `0.95/0.05` 与 `0.05/0.95`：

| 量 | 值 |
|---|---:|
| 先验熵 | 0.693147 nats |
| 期望后验熵 | 0.198515 nats |
| 信息增益 | 0.494632 nats |
| 引擎决定 | `ask` / `diagnostic` / `INFORMATIVE` |

负例/门禁：

- 无信息问题（答案 0.5/0.5）：信息增益 0，`no_action`。
- 隐私成本 100：信息增益 >0 但净效用 ≤0，`no_action`。
- 冷却 `cooldownActive:true`：`COOLDOWN_ACTIVE`，`no_action`。
- 未同意 `consent:false`：`NO_CONSENT`，`no_action`。
- `posteriorSupported:false`：`POSTERIOR_UNSUPPORTED`，`no_action`。
- 后验和≠1、答案分布和≠1、重复 state、未知字段：分别 `INVALID_POSTERIOR`、`INVALID_QUESTION`、`DUPLICATE_STATE`、`UNKNOWN_FIELD`。

来源 DTO 门禁另由 `packages/core/test/ai-native-research-fixtures.test.ts` 覆盖：同主题复用、版本不一致、未来后验、非法 revision、sd 越界、证据不足、缺权利均拒绝。该检查不启用生产 `posteriorSupported`，也不代表真实用户答案似然已经校准。

## 结论边界

- 工程/算法：四个模型均有真实数值实现、门禁、哈希、CLI 夹具和离线测试。
- 科学效度：B03/B05 有合成机制恢复；B07 有明确负识别性结果；B09 仅为规则层。四者均未在真实授权数据上验证，`adoptionAllowed:false`。
- 不把“合成恢复”写成“产品有效”；不把“规则一致”写成“干预有效”。