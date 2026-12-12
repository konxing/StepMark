# StepMark 公式、误差和可用预测覆盖率复核 · 2026-12-12

起点为 GitHub main `7ae19f4a52449a3d11f3944362ef71c9c9d864b2`。接续[模型对比和论文依据](MODEL_REVIEW_2026-12-12.md)。本轮分别回答计算是否正确、预测是否可用、预测是否经验证。没有访问用户账户、密钥或真实产品数据。

**结论**　修正输入歧义、权重、时间边界和数值误差。保留现有能力递推参数、习惯进度权重和个人预测门槛。两组公开数据共有 3,586 个可评估的预测时点，按个人过去 8 个目标的严格标准，只会发出 1 次组合预测。通过后的可靠性仍未知。产品中的预测仅作参考，未校准的研究模型不进入正式分数。

## 正式指标与已复现的问题

### 能力表现

同一专项、难度、辅助和评审协议下，符合条件的独立任务映射为 0、25、50、75、100 分。每天取中位数。初始化至少 3 个任务、2 个不同日期，且要有直接表现证据。证据不足保留空值。初始化时以每日中位数的中位数为起点，方差为 225。

在没有练习项的情况下，令上次估计为 m，方差为 P，距上次状态 d 天，新表现为 y。计算如下。

```text
V = min(625, P + 0.25 × d)
K = V / (V + R)
m' = m + K × (y − m)
P' = max(9, (1 − K) × V)
```

客观结果、可核对作品、可追溯过程的 R 依次为 100、225、400。同日混合材料取较大的 R。练习预测独立衰减，原有每日上限 0.25 分、累计待验证上限 1 分未改。没有新表现时，时间只扩大不确定性，不能直接推断退步。

[独立数值回归](../../packages/core/test/ability-growth.test.ts)用三对角方程一次求解整条路径，和逐日递推对照。固定种子 20261212，256 组不同时间间隔与三种观测噪声，每组 8 个历史前缀。共 2,048 次对照，最大绝对分差 1.27 × 10⁻¹¹，方差差 2.02 × 10⁻¹¹ 以内。覆盖无截断、无练习的路径。这能核对实现，不能证明这些工程参数已经适合所有人。

| 问题和修复 | 文件与提交 | 验证边界 |
|---|---|---|
| 情境占位值曾被当成新情境和可比情境，能产生 +25 的周变化。现在剔除占位值，同时保留有据的历史表现 | `packages/core/src/ability-weekly-comparison.ts`、`ability-growth.ts`、Web 的 `research/ability-growth-within-user.ts` · f86ef99、a9bac66 | 核心与 Web 合成反例。未回写历史 |
| 同一作品的别名和相同优先级、相同修订号却不同的等级曾按记录编号决定胜者。现在先关联任务和事件别名，冲突待明确，允许新修订或更高优先级评审解决 | `packages/core/src/ability-growth-input.ts`、`ability-growth.ts` · eb8cfa3、38f4ab7 | 同一范围内，置换顺序、修改 ID 和更高优先级复核 |
| 争议作品被排除后曾作为练习再次进入历史回放，反例把 0 组配对报成 37 组。新回放保留其已评事件身份。重复练习的相同有效剂量也不再因排序改变归一化分母 | `ability-growth-input.ts`、`apps/web/src/server/research/ability-growth-within-user.ts` 及 `ability-growth-summary.ts` · 783fd9b、ce2e61b | 旧版核验结果不再显示为当前比较，后续重新计算时使用 matched-context-v3 |

### 习惯养成

执行率沿用已知触发且有明确执行结果的机会作分母。进度继续使用以下探索性公式。

```text
重复信号 = 100 × (1 − exp(−完成次数 / 55))
自然启动 = 最近最多 12 个评分日的加权平均，等级对应 0、15、35、70、100
时间权重 = 0.5 ^ (距最新评分天数 / 35)
进度原值 = 0.45 × 重复信号 + 0.55 × 自然启动
```

对话证据另按现有规则降低权重。缺少启动证据时，启动指标留空，进度只使用重复贡献。原有样本上限、近期漏做限制与持续时间要求仍生效。进度不能解释为习惯形成概率。

- `packages/core/src/habit-dynamics.ts`、`habit-opportunity-evidence.ts`、`habit-progress.ts`（cd6b513、d29a3d0）修复高历史中位数叠加最近连续低启动仍被判维持、跨长间隔误判近期趋势、冲突时刻受顺序影响、满分加权均值超出 100 的问题。保留已记录的独立机会。
- `apps/web/src/server/quant-habit-observation-source.ts`（9ee63f6）保持直接自评和聊天编码两条独立序列。最新同一时刻矛盾的聊天等级暂缺，不复活当天较早的陈述。历史回放只使用下一次预测前已可见的等级。
- `packages/core/src/personal-parameters.ts`（61bf89f）落实[原有全局权重下限](../research/PERSONAL_MODEL_PARAMETERS_2026-11-29.md)。以全局均值 0.10、标准差 0.15，其他习惯均值 0.20、标准差 0.04、40 个样本为例，原记录权重 23.08%，精度加权后全局实际仅约 2.09%。修复后全局至少 20%，合成均值从约 0.19791 回到 0.18。每层精度按相对标准差计算。合成方差为各层方差与各层均值离差平方之和的加权平均。审计权重、主导来源与计算一致。20% 是产品策略，尚缺实证最优性验证。

## 预测误差与时间边界

按照 [Gneiting 和 Raftery 的概率评分研究](https://sites.stat.washington.edu/raftery/Research/PDF/Gneiting2007jasa.pdf)，同一预测分布可以从不同方面检验。本轮保留原对数损失，新增等级概率评分 RPS 供研究反馈使用。RPS 使用与 Rust 相同的累积平方差求和形式，五级范围 0–4，越低越好。

```text
有限对数损失 = −ln(max(p[实际等级], Number.EPSILON))
RPS = Σ(k=0…3) (P(等级 ≤ k) − 1[实际等级 ≤ k])²
```

真实等级为 4，两种预测均给 4 级 10% 概率。其余 90% 集中在 3 级时 RPS 为 0.81，集中在 0 级时为 3.24。两次对数损失都约 2.303。不同日期等权。缺少旧分布或等级时不把缺值填成零误差。对数损失有有限下限保护，无法分辨低于机器精度的概率。

| 问题和修复 | 实现 |
|---|---|
| 仅有 1% 概率、其余概率缺失曾被归一化为必中。现在分布总量容差 10⁻⁶，非负、有限，允许有效分布给真实结果零概率。拒绝不同档数混评、相同候选标识和重复目标时刻。三组相同 0.2 概率不会因舍入被判改善 | `packages/core/src/ordinal.ts`、`model-validation.ts`、`model-competition.ts`、`apps/web/src/server/prediction-record-service.ts` · b5f8ddf、4034428 |
| 等级反应模型两个接近 1 的累积概率相减会丢失极小概率。普通区域保留原计算。相消超过约半数有效位时用等价式 σ(x)σ(−y)[−expm1(y−x)]。阈值差直接计算，减少舍入 | TypeScript `ordinal.ts`、C17 `native/habit_fit.c`、`native/fit_batch.c` 和 Rust `native-research/src/stats.rs` · 4034428。三端验算 ±40 镜像和间隔 10⁻¹⁸ 的阈值，既有 Rust 样例原值不变 |
| 90 × 0.7 在二进制浮点中略小于 63。改为先乘 7 再除 10 取整，训练 63 日、留出 27 日。TS 逐一验证 2–500 天，C17 复核 90 天 | `training-prefix.ts`、`model-validation.ts`、C17 `fit_batch.c`、相关研究脚本 · 0ed3208 |
| 延迟运行的后台曾纳入宽限期后才录入的自评。查询同时限制发生窗口、记录创建时间和关联事件创建时间，冲突复查也遵守同一截止时间 | `prediction-record-service.ts` · 466d85b。更正与撤销继续使用已有失效路径。仅验证内存回放，未测试数据库并发 |
| AI 的习惯研究反馈增加等级偏差核验，沿用当时在用模型和已结算记录。核对 Rust 与 TS 在重置和延续训练状态两种回放中的损失 | `habit-prediction-diagnostics.ts`、`research/dual-habit-assistant.ts`、`ai-native-research-verify.mjs` · 1ae1be6 |

## 个人筛选后的下一次表现

按[滚动时间验证](https://robjhyndman.com/hyndsight/tscv/)把近期误差和再下一次的实际误差分开。脚本 [467064f](../../apps/web/scripts/audit-forecast-gate.mjs) 在本轮计算前固定。两组公开数据上轮已使用，属于重复利用已知队列的回顾性检查。每人前 70% 作为初始记录，余下逐次检查。每次决策只能看已有历史，至少 24 个评分日、跨度 56 天。最近 8 个目标比较后再看下次结果。研究把公开连续 SRBAI 当日可用，以产品同样的 12 次权重作对照，不能推断产品单项自评的实际覆盖率。后续未答者不可观察。

| 数据及汇总 | 留出目标 | 历史足够的目标 | 会给组合预测 | 历史足够时的组合 MAE | 同批近三次中位数 MAE |
|---|---:|---:|---:|---:|---:|
| [HabitWalk](evidence/formulas-2026-12-12/gate-habitwalk.json) · [研究](https://doi.org/10.1111/aphw.12605) | 652 | 571 | 0 | 4.815 | 4.487 |
| [Edgren](evidence/formulas-2026-12-12/gate-edgren.json) · [研究](https://doi.org/10.1111/aphw.12612) | 3,565 | 3,015 | 1 | 4.617 | 4.474 |
| [合成数据](evidence/formulas-2026-12-12/gate-simulation.json) | 1,800 | 300 | 0 | 21.448 | 21.333 |

**公开数据覆盖率为 1 / 3,586，约 0.028%**。唯一一次发出预测的绝对误差为 10.83 分，沿用上次为 6.25 分。不能据此估计总体准确率。表中 MAE 是所有历史足够时点的人均误差，按人等权，非仅限发出的预测。未为了提高覆盖率放宽规则。两个公开队列和模拟的未筛选对照重跑，结果与[上次汇总](evidence/fixed-share-2026-12-12/)一致。

[合成状态空间实验](evidence/formulas-2026-12-12/form-state.json)另用 70 人校准，30 名不同模拟对象各用前 42 天训练、后 18 天检验，共 540 个目标。对数损失为状态空间 1.253、中位数 1.285、固定平滑 1.307、上次值 1.466。生成过程与候选模型同类，对真实独立能力任务没有直接证明力。未据此替换正式评分。

## 验证记录

在 Windows 隔离副本中使用同版代码与依赖。回归按最终结果计数，合计 848 项，不含 C17 自检、跨语言契约或浏览器。

| 实际命令 | 结果 |
|---|---|
| `npm.cmd run typecheck`、`npm.cmd run build` | 核心、契约、Web 通过，45/45 静态页面。另以临时配置严格检查 6 个 Web 测试文件 |
| `npm.cmd test` | 326 项通过 |
| `node --import tsx --test packages/core/scripts/compare-online-forecast.test.mjs packages/core/scripts/compare-automaticity-forecasts.test.mjs packages/core/scripts/compare-habitwalk.test.mjs apps/web/test/forecast-gate.test.mjs` | 8 项通过 |
| `node --test apps/desktop/scripts/verify-desktop.test.mjs apps/wechat-miniapp/scripts/*.test.mjs` | 44 项通过 |
| apps/web 中的 `node --test test/assistant-multi-client-compat.test.mjs test/goal*.test.mjs test/module-boundaries.test.mjs test/habit-model-fit-route.test.mjs test/habit-ability-route.test.mjs` | 23 项通过 |
| 下方 Web 命令 | 45 个文件，361 项通过，0 跳过 |
| `node packages/core/scripts/build-habit-fit-c.mjs --test --output=<隔离输出>` | 2 次通过，另有 1 次等待失败注入，使用新二进制与清单完成拟合回归 |
| `cargo test --locked --manifest-path packages/core/native-research/Cargo.toml` 和同路径 `cargo build --release --locked` | 76 项通过，研究引擎构建成功 |
| `node --import tsx packages/core/scripts/ai-native-research-verify.mjs` | 62 次执行，18 项契约通过 |
| `cargo build --locked --manifest-path apps/desktop/src-tauri/Cargo.toml --features custom-protocol` 及同参数 `cargo test` | Windows 构建成功，10 项通过 |
| 临时 Chrome 脚本 `node shots.cjs formulas test` | 桌面 UI 1440、820 及 Web 1440、390 合成输入、跟进和重试回放通过 |

以下 Web 命令在 apps/web 执行，Windows 资源宿主和两种引擎沿用[工作台验收](WORKBENCH_AUDIT_2026-12-12.md)的环境变量和校验方式。

```powershell
$tests = "ability-assessment-grounding ability-assessment-protocol ability-growth-within-user ability-performance-change ai-text-stream assistant-completion assistant-context assistant-conversation-dependency assistant-follow-up-gate assistant-goal-command assistant-goal-flow assistant-habit-replay assistant-message-state assistant-provider-context assistant-reflection-context conversation-protocol goal-contracts goal-service habit-execution-calendar habit-evidence-display habit-progress-result hypothesis-attribution model-fit-worker-config native-process prediction-record runtime-paths v366-product-evidence work-quote-boundaries forecast-integrity model-fit-queue conversational-growth habit-estimate-evidence habit-annotation-grounding habit-ai dashboard-habits-async habit-growth-panel habit-evidence-coverage habit-prediction-diagnostics quant-habit-observation-loader quant-habit-observation-source quant-habit-state online-comparison habit-model-fit habit-fit-engine c-habit-fit-adapter".Split(" ") | ForEach-Object { "test/$_.test.ts" }
node --import tsx --test --test-concurrency=1 @tests
```

研究命令在仓库根目录运行。公开数据只在内存处理，输入沿用已有文件校验和。HabitWalk 数据来自 [Baretta 等](https://osf.io/58pbr/)（[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)），Edgren 数据来自[原研究](https://osf.io/sngu4/)，量表变换见[上轮报告](MODEL_REVIEW_2026-12-12.md)。

```powershell
node --import tsx packages/core/scripts/run-state-space-benchmark.mjs --output=form-state.json
node --import tsx apps/web/scripts/audit-forecast-gate.mjs simulation
node --use-env-proxy --import tsx apps/web/scripts/audit-forecast-gate.mjs edgren
@'
import urllib.request, subprocess
raw = urllib.request.urlopen("https://osf.io/download/umnq6/", timeout=45).read(1000000)
subprocess.run(["node", "--import", "tsx", "apps/web/scripts/audit-forecast-gate.mjs", "habitwalk", "--stdin"], input=raw, check=True)
'@ | python -B -
```

未运行数据库专项测试、迁移、种子、真实 AI 盲评或真实用户校准。历史数据库测试夹具只固定了模拟记录的创建时间，未执行。没有批量重写旧分数或激活新参数。真实 Windows 中文输入法、微信真机和生产负载仍需另验。未变更产品默认 AI、线程数或 Linux 配置。
