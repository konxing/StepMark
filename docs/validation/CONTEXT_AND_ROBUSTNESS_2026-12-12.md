# 评分研究与验收 · 题型、情境和不等间隔观察

2026-12-12。起点为 `main@45f03a0b76eff830aa105ec301b84fe9812dd1c4`。接续[公式复核](FORMULA_AUDIT_2026-12-12.md)和[模型对比](MODEL_REVIEW_2026-12-12.md)。上轮六项 GitHub 检查已完成，全部通过。

**上线范围**　能力证据冲突处理、可比范围说明、同刻习惯机会筛选和复核时机。新滤波器仅用于公开及合成数据实验。保留能力分 0–100、习惯进度权重、个人预测准入条件、线上 AI、C17 后台拟合、Rust 研究引擎与现有并发设置。

## 从问题到研究

| 用户问题 | 实证依据及局限 | 在 StepMark 的处理 |
|---|---|---|
| 今天做了，是否更自然地开始了？ | [2024 年系统综述](https://www.mdpi.com/2227-9032/12/23/2488)报告健康习惯形成时间差异很大，直接估计用时的研究有限。[2026 年情境线索元分析](https://pubmed.ncbi.nlm.nih.gov/42586550/)汇总 14 项研究、6,069 人，情境一致性与身体活动行为和习惯强度的相关分别为 0.11、0.20。关联还随线索类型而异。 | 分开处理实际执行、遇到触发、自评启动。缺少启动报告时保留未知。不能把群体相关变成个人权重，不能按某个天数宣告习惯已养成。 |
| 在另一个地方做得好，是否真的学会迁移？ | 人类学家 [Jean Lave 对超市日常计算的研究](https://www.cambridge.org/core/books/abs/cognition-in-practice/through-the-supermarket/4A31734D1C0925D45FA0FDF08036645F)重视行动者和活动环境的关系。[2025 年印度街市与学校算术研究](https://www.nature.com/articles/s41586-024-08502-w)观察到两种场景下表现的差异。该样本不能外推为所有能力都无法迁移。 | 用题型与情境的交叉覆盖来解释可比性。记录多、情境多、编号新都不能证明没有练过。不给地域、母语、文化或身份贴能力标签。 |
| 怎样尽早知道能力有变化？ | [Barnett 与 Ceci 的迁移分类](https://pubmed.ncbi.nlm.nih.gov/12081085/)区分任务与应用情境。[测量等值性综述](https://pmc.ncbi.nlm.nih.gov/articles/PMC5145197/)说明跨时间或群体比较需要核对构念与量尺。 | 优先找已有条件下的新材料。当用户要验证迁移时，AI 关注是否练过、如何独立调整原方法、实际结果。没有直接证据时只说明缺口。连续量表和五档产品自评不共用校准系数。 |
| 单日异常要不要影响判断？ | [Durán-Martín 等，ICML 2024](https://proceedings.mlr.press/v235/duran-martin24a.html)研究了抗异常观测的广义贝叶斯滤波。其目标不直接等同于个人成长。 | 同时考察对偶然尖峰的抵抗力和对真实转变的反应时间。用严格相同的后续观察与简单方法比较。 |

## 能力证据的结构

[共享核心](../../packages/core/src/ability-context-design.ts)只看当前独立完成的专项，评分版本、难度、辅助和参考范围在此前已分轨。取最近 14 个本地日，有明确题型和情境的记录。不同证据层级分别分析。展示一条建议，按客观结果、可核对作品、过程记录的顺序选首个至少有两种题型和两个情境的层级。未知、未来、旧协议未归属的材料不生成建议。

把每个题型、每个情境当成顶点。观察到的不同组合形成边。同一组合多次出现只增加重复测量，不增加结构秩。考虑仅用于检查可辨识性的加性设计，每行在题型列填 +1、情境列填 −1。参考[网络固定效应研究](https://arxiv.org/abs/1608.01532)。

```text
rank(X) = 顶点数 − 连通分量数
独立环数 = 边数 − rank(X)
```

证明很短。Xv = 0 要求每条边的两端取相同值，因此 v 在每个连通分量内为常数。零空间的维数等于分量数。当前只有短答和多源材料分析两种明确题型，用位掩码就能算出分量和环数，无需矩阵求逆。[独立测试](../../packages/core/test/ability-context-design.test.ts)枚举两种题型、四个情境的 256 种图，逐一与高斯消元核对。

| 已出现的组合 | 秩 / 独立环 | 用户能知道什么 |
|---|---|---|
| 短答在写作，多源分析在学习 | 2 / 0 | 两个分量，无法拆开题型和情境。建议在做过短答的情境独立做同难度多源分析。 |
| 再有一份学习场景短答 | 3 / 0 | 连通，但只有一个共享情境。加性假设本身无交叉对照可核查。 |
| 再有一份写作场景多源分析 | 3 / 1 | 有了完整矩形，能描述题型差随情境而变的可能。不能据此判定迁移或因果。 |

若上周只有两条对角边，本周只有另两条边，合并后虽有矩形，分周却没有同一组合。周变化仍留空。反过来，两个各自独立的组合都达到原有跨周门槛时，仍能报告同条件变化，不能笼统归因给情境。没有引入跨题型折算或推断未观测格子的分数。

从 `summarizeAbilityGrowth` 到 `readAbilityGrowthSummaries`、共享契约 `taskCoverageNote`、三端展开的依据和授权 AI 摘要共用这一结果。仅提供建议，不生成任务或回执。更新中、更新失败或缺少相应依据时不下发新建议。AI 摘要空间不足时，先舍弃说明以保留原分数信息。授权关闭时不读取摘要。[内存回放](../../apps/web/test/ability-task-coverage.test.ts)用八项独立任务、四个日期验证专项 75、综合分空、无本周涨幅、无任务原始 ID。没有发送模型请求。

## 复现和修复

| 提交 | 复现及结果 |
|---|---|
| `5ed99ba`、`1cdf3e4` | 同级、同修订对同一零分作品有不同证据层级，原先仅换评审 ID 就能使更新结果在约 37.48 和 47.98 之间变动。日期、等级或层级分歧时暂缓该作品。仅题型或情境冲突时保留一致表现，屏蔽有争议的比较。可核查引文与原 ID 一起保留。新版个人回放使用 matched-context-v4，拒用旧核验结果，保留已经见过的留出截止日。未批量重写历史，旧快照在下次正常计算时重放。 |
| `b6112ad` | 连续两个自评日为低分，曾被当成三个低分日而提前复核。恢复原有规则，三个低分日或骤降至少两级且当前低分才走该分支。同日重复只算一天。 |
| `365c777` | 较新的 11 次已知机会中完成 8 次，边界同时刻一成一漏。旧逻辑会因排序给出 8/12 或 9/12，甚至改变维持判断。现按发生时刻分组，混合结果无法唯一确定截取数时只取较新的 8/11，不从更早补位。全历史仍为 9/13。边界全同结果时可取满。详情采用评分的同一近期样本，避免 500 条未知事件挤掉已知机会。 |
| `5b00eb2`、`f8f1944` | 新增上面的交叉覆盖建议。桌面 820×560 展开长提示后，快捷按钮最初超出可见区 10.69 像素，调整短屏间距后通过。 |

边界截取用离散计数核对。若剩余 k 个位置，同刻有 n 次，完成 d 次，则可能取到的完成数介于 max(0,k−(n−d)) 与 min(k,d) 之间，其中 k 先限制在 n 以内。上下界相等才确定。枚举 1,547 种组合。混合且超额时缩小近期窗口是一项保守选择，近期样本会少于 12。累计、每周统计、未知和无触发口径均保持。Web 的 SQL 只检查查询文本和模拟返回，未在数据库执行，查询性能尚未测量。

## 习惯预测实验

在本轮首次计算这些队列的新模型误差之前，提交 `3f5e2e6` 固定了[实现](../../packages/core/src/research-robust-level.ts)与[评估](../../packages/core/scripts/compare-robust-level.mjs)。用单变量随机游走预测下一次有报告的自动性分值。以观测方差为单位，初始化均值为首个报告，后验方差为 0.3。时间只扩大下一次更新的不确定性。设 d 为相邻两条已知记录间的天数，e 为刚收到的报告减上次预测。

```text
Q = 0.3² / (1 − 0.3)
V = P + d Q
R普通 = 1
R稳健 = 1 + (e / 25)²
K = V / (V + R)
m新 = m + K e
P新 = K R
```

普通滤波在每天都有记录时与平滑系数 0.3 的指数平滑完全一致。稳健版采用 [WoLF 的逆多二次权重](https://arxiv.org/pdf/2405.05646)式 17，权重平方乘在观测精度上。25 是本实验预设的软阈值，未经产品校准。两者都不使用下一次报告日期。没有缺报插值、人口特征系数或参数搜索。

沿用[同一时间留出方法](https://otexts.com/fpp3/tscv.html)。至少 20 个观察日，每人前 70% 向下取整，后段每次先预测再更新。所有方法用相同目标。先算人内平均误差，再按人等权。RMSE 是人内均方误差按人平均后开方。表中每格为 MAE / RMSE，均为 0–100 尺度，越低越好。

| 方法 | [HabitWalk 汇总](evidence/robust-level-2026-12-12/habitwalk.json) | [Edgren 汇总](evidence/robust-level-2026-12-12/edgren.json) | [模拟汇总](evidence/robust-level-2026-12-12/simulation.json) |
|---|---:|---:|---:|
| 纳入人数与留出目标 | 31/40 人，652/652 | 184/194 人，3565/3565 | 100/100 人，1800/1800 |
| 上次报告 | 5.008 / 9.133 | 4.974 / 11.300 | 23.611 / 35.483 |
| 近三次中位数 | 4.689 / 8.806 | 4.728 / 11.128 | 20.236 / 31.153 |
| 最近 12 次时间加权外推 | 6.032 / 8.933 | 5.419 / 10.431 | 20.498 / 27.224 |
| 指数平滑 0.3 | 5.122 / 7.992 | 4.981 / 9.916 | 20.243 / 27.549 |
| 自适应组合 | 4.982 / 7.899 | 4.835 / 9.953 | 20.306 / 27.665 |
| 不等间隔普通卡尔曼 | 4.999 / 7.908 | 4.909 / 9.777 | 20.243 / 27.549 |
| 不等间隔 WoLF | 5.084 / 8.111 | 4.813 / 10.034 | 19.606 / 27.665 |

另外两种指数平滑系数 0.1、0.7，前后半段 RMSE、全部配对差和区间见各汇总。候选必须同时在绝对误差、前半和后半段 RMSE 优于对照，且纳入至少 20 人，按人配对重采样 2,000 次的 RMSE 改善 95% 描述区间下界大于零。**稳健模型在三个队列均未通过全部对照。** 对比普通卡尔曼，稳健版的 RMSE 改善区间在两组公开数据分别为 [−0.400, 0.005]、[−0.659, 0.087]。并未证明稳健版更准。

**反例**　28 日都是 25 分，随后一次报 75 再恢复，或持续报 75。首次变化后的下一次预测分别为普通卡尔曼 40、WoLF 28.95、中位数 25。若只是异常，恢复阶段 11 次预测的 MAE 分别为 4.46、1.11、0。若之后持续为 75，预测达到 50 分所需的新报告分别为 2、5、2 次。降低异常影响会拖慢真实突变的识别。此处只测响应速度，没有给用户认定转折。

### 补充观察，看到主结果后才提出

只比较普通卡尔曼和系数 0.3 的指数平滑。按已经发生的最近两条已知记录间隔大于一天分组，评价随后那次报告。每一行都是指数平滑 RMSE 减不等间隔模型 RMSE。同一人可能贡献多个目标，按人配对重采样。

| 队列 | 人 / 目标 | 改善 | 95% 描述区间 |
|---|---:|---:|---:|
| HabitWalk 全部 | 31 / 652 | 0.084 | [−0.001, 0.191] |
| HabitWalk 间断后 | 30 / 132 | 0.081 | [−0.163, 0.316] |
| Edgren 全部 | 184 / 3565 | 0.140 | [−0.048, 0.414] |
| Edgren 间断后 | 145 / 722 | 0.406 | [−0.025, 1.035] |

四个区间都包含零。这里所有队列均为以前用过的公开或合成材料，未做多重比较调整，不能看作独立外部验证。覆盖仅以符合最低记录数且实际作答的留出目标为分母。与[个人筛选后的覆盖率](FORMULA_AUDIT_2026-12-12.md)不同。本轮未改变准入门槛。未观察到的后续报告可能系统性不同，不能外推到弃用者，也不能从下一次问卷预测推出习惯形成概率或实际能力迁移。

[HabitWalk 原研究](https://doi.org/10.1111/aphw.12605)及[数据](https://osf.io/58pbr/)（[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)）使用 1–5 量表线性换算。[Edgren 原研究](https://doi.org/10.1111/aphw.12612)及[数据](https://osf.io/sngu4/)使用 0–4 量表乘 25，研究的是减少已有行为。两者都通过原始文件校验和检查。只保存汇总值。

## 复现记录

在 Windows 下使用隔离副本与合成接口。40 个代码、测试及界面文件与最终工作树逐一核对哈希。自动化测试合计 881 项，另做跨语言回放和浏览器检查。

| 实际命令 | 结果 |
|---|---|
| `npm.cmd run typecheck`、`npm.cmd run build` | 通过，Web 45/45 静态页面。另用临时 tsc 配置严格检查本轮 7 个 Web 测试文件 |
| `npm.cmd test` | 340 通过 |
| `node --import tsx --test packages/core/scripts/compare-online-forecast.test.mjs packages/core/scripts/compare-automaticity-forecasts.test.mjs packages/core/scripts/compare-habitwalk.test.mjs apps/web/test/forecast-gate.test.mjs packages/core/scripts/compare-robust-level.test.mjs` | 11 通过 |
| `node --test apps/desktop/scripts/verify-desktop.test.mjs apps/wechat-miniapp/scripts/*.test.mjs` | 45 通过 |
| apps/web 下的 `node --test test/assistant-multi-client-compat.test.mjs test/goal*.test.mjs test/module-boundaries.test.mjs test/habit-model-fit-route.test.mjs test/habit-ability-route.test.mjs` | 23 通过 |
| 下方三个 Web 命令 | 370、1、5 通过，最后一条只匹配五项内存或模拟请求测试 |
| `cargo build --locked --manifest-path apps/desktop/src-tauri/Cargo.toml --features custom-protocol` 和相同参数的 `cargo test` | Windows 构建通过，10 项通过 |
| `cargo test --locked --manifest-path packages/core/native-research/Cargo.toml` | 76 通过 |
| `node --import tsx packages/core/scripts/ai-native-research-verify.mjs` | 62 次执行，18 个契约通过 |

Web 纯回放在 apps/web 目录运行，Windows 原生执行文件的临时环境变量沿用[工作台验收](WORKBENCH_AUDIT_2026-12-12.md)。

```powershell
$tests = "ability-assessment-grounding ability-assessment-protocol ability-growth-within-user ability-performance-change ai-text-stream assistant-completion assistant-context assistant-conversation-dependency assistant-follow-up-gate assistant-goal-command assistant-goal-flow assistant-habit-replay assistant-message-state assistant-provider-context assistant-reflection-context conversation-protocol goal-contracts goal-service habit-execution-calendar habit-evidence-display habit-progress-result hypothesis-attribution model-fit-worker-config native-process prediction-record runtime-paths v366-product-evidence work-quote-boundaries forecast-integrity model-fit-queue conversational-growth habit-estimate-evidence habit-annotation-grounding habit-ai dashboard-habits-async habit-growth-panel habit-evidence-coverage habit-prediction-diagnostics quant-habit-observation-loader quant-habit-observation-source quant-habit-state online-comparison habit-model-fit habit-fit-engine c-habit-fit-adapter quant-adapters".Split(" ") | ForEach-Object { "test/$_.test.ts" }
node --import tsx --test --test-concurrency=1 @tests
node --import tsx --test test/ability-task-coverage.test.ts
node --import tsx --test --test-name-pattern='^(a long explanation|catalog repair|an explicit refusal|personal context prefers|authorized habit context uses only)' test/assistant-v371.test.ts
```

研究命令在隔离副本根目录执行。下方的 next-gap.mjs 只用于补充分析。

```powershell
node --import tsx packages/core/scripts/compare-robust-level.mjs simulation
node --use-env-proxy --import tsx packages/core/scripts/compare-robust-level.mjs edgren
@'
import urllib.request, subprocess
raw = urllib.request.urlopen("https://osf.io/download/umnq6/", timeout=45).read(1000000)
subprocess.run(["node", "--import", "tsx", "packages/core/scripts/compare-robust-level.mjs", "habitwalk", "--stdin"], input=raw, check=True)
'@ | python -B -

@'
import { loadForecastStudy } from "./packages/core/scripts/compare-online-forecast.mjs";
import { matchedErrors } from "./packages/core/scripts/compare-robust-level.mjs";
import { pairedRmseBootstrap } from "./packages/core/src/research-audit.ts";
const source = process.argv[2];
const series = await loadForecastStudy(source, source === "habitwalk");
const people = series.filter(h => h.length >= 20).map(h => {
  const {standard,kalman} = matchedErrors(h);
  const first = h.length - standard.length;
  const keep = (_, j) => h[first+j-1].day - h[first+j-2].day > 1;
  return {all:{baseline:standard,candidate:kalman},
    afterGap:{baseline:standard.filter(keep),candidate:kalman.filter(keep)}};
});
for (const part of ["all","afterGap"]) {
  const pairs = people.map(p => p[part]).filter(p => p.baseline.length);
  const targets = pairs.reduce((n,p) => n+p.baseline.length,0);
  console.log(JSON.stringify({source,part,targets,...pairedRmseBootstrap(pairs)}));
}
'@ | Set-Content next-gap.mjs -Encoding utf8
node --use-env-proxy --import tsx next-gap.mjs edgren
@'
import urllib.request, subprocess
raw = urllib.request.urlopen("https://osf.io/download/umnq6/", timeout=45).read(1000000)
subprocess.run(["node", "--import", "tsx", "next-gap.mjs", "habitwalk", "--stdin"], input=raw, check=True)
'@ | python -B -
```

## 浏览器验收

临时 Chrome 回放 `node structure-shots.cjs structure-before test`、`node structure-shots.cjs structure-after test` 对比 `45f03a0` 与本轮版本。同一组合成响应，表达能力由八件模拟作品经核心函数算出。展开后检查建议、快捷操作、输入框和发送键可到达，回放组合输入、换行、第二轮对话、失败与重试。桌面截图为 Chrome 加载桌面界面代码。

| 视口 | 改前 | 改后 |
|---|---|---|
| Windows UI 1440×900 | [原图](../screenshots/task-coverage-2026-12-12/desktop-1440-before.png) | [原图](../screenshots/task-coverage-2026-12-12/desktop-1440-after.png) |
| Windows UI 820×560 | [原图](../screenshots/task-coverage-2026-12-12/desktop-820-before.png) | [原图](../screenshots/task-coverage-2026-12-12/desktop-820-after.png) |
| Web 1440×900 | [原图](../screenshots/task-coverage-2026-12-12/web-1440-before.png) | [原图](../screenshots/task-coverage-2026-12-12/web-1440-after.png) |
| Web 390×780 | [原图](../screenshots/task-coverage-2026-12-12/web-390-before.png) | [原图](../screenshots/task-coverage-2026-12-12/web-390-after.png) |

未运行数据库专项、迁移或种子。没有访问真实账户或密钥，未做真实 AI 盲评、原生 Windows 拼音候选窗和微信真机验收。AI 的提示遵循程度及新建议是否能帮助用户在新任务上取得更好的表现，仍需独立证据。
