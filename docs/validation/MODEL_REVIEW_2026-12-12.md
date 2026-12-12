# StepMark 预测模型与评分核验 · 2026-12-12

本轮从 `9059e690840f0ce4a4dd3a150b4ceda2aaec76bc` 起步，接续[评分复核](SCORING_REVIEW_2026-12-12.md)和[模块地图](WORKBENCH_AUDIT_2026-12-12.md)。目标是更早看出同一条件下的变化，同时防止把换题、补录、重复或一次异常当作成长。

**结论**　保留正式评分公式。自适应组合在两组公开数据上都胜过按 12 次自评加权外推，但没有稳定胜过更简单的固定平滑和近三次中位数。新增的个人预测仅在本人有足够同类记录且胜过各项对照时出现。执行次数、自然启动与任务表现继续分别记录。未修改产品的 AI 供应商、默认模型、C17 和 Rust 分工或线程配置。

## 研究依据与候选

- [Simons 等，2016](https://pubmed.ncbi.nlm.nih.gov/27697851/) 的综述区分练过的任务与远迁移。StepMark 需要看未练过的任务表现。预测下一次同类表现只能说明短期预测能力，不能推断某个习惯带来跨任务迁移。
- [Gardner 等，2012](https://pubmed.ncbi.nlm.nih.gov/22935297/) 验证了四题自动性子量表 SRBAI。[Kaushal 等，2017 的运动习惯研究](https://pubmed.ncbi.nlm.nih.gov/28374463/) 提示启动和执行需要分别考察。公开量表和产品的单项启动自评分开验证，不用打卡数代替自然启动。
- [Herbster 与 Warmuth 的 Fixed Share](https://mwarmuth.bitbucket.io/pubs/J39.pdf) 允许预测方法在不同时间段取得不同权重。共享核心 `packages/core/src/online-forecast.ts` 将上次值、近三次中位数、平滑系数 0.1、0.3、0.7 的指数平滑等权初始化。每次先核对上一次预测，按归一化平方误差更新权重，再向其他方法分配 4% 权重。学习率 8 和 4% 是本地工程设定，未经过产品数据校准。
- 也审查了[在线贝叶斯变点检测](https://arxiv.org/abs/0710.3742)和[稳健变点检测](https://proceedings.mlr.press/v202/altamirano23a.html)。个人记录中间隔不等且可能有单次异常，尚缺真实持续变化标签。本轮未实现或实测这两种方法，不据此宣告发生了转折。

## 习惯研究

采用[滚动时间留出](https://otexts.com/fpp3/tscv.html)。模型定义和评估脚本在 `affd914` 固定，沿用已有公开数据集。后续 `2ea2e13` 仅处理满分加权平均浮点越界。本轮属于对已知队列的回顾性研究，未进行外部前瞻预注册。

每人至少有 20 个有效观察日。先取前 70%（向下取整），随后每次仅使用目标日前的历史预测下一次有报告的值。所有方法使用相同目标，不为缺报填零。各人权重相同，先对人内误差平方求均值，再对人求均值并开方得到 RMSE。95% 区间按人配对重采样 2,000 次，种子 20261113，未作多重比较校正。全部误差均按 0–100，越低越好。

| 队列与结果文件 | 有效人数 / 输入人数 | 留出预测 | 上次 RMSE | 近三次中位数 | 12 次加权 | 固定平滑 0.3 | 组合 | 平滑减组合的 RMSE 差与 95% 区间 |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| [HabitWalk](evidence/fixed-share-2026-12-12/habitwalk.json) | 31 / 40 | 652 | 9.133 | 8.806 | 8.933 | 7.992 | 7.899 | +0.093 [−0.084, +0.287] |
| [Edgren](evidence/fixed-share-2026-12-12/edgren.json) | 184 / 194 | 3,565 | 11.300 | 11.128 | 10.431 | 9.916 | 9.953 | −0.037 [−0.332, +0.374] |
| [合成序数序列](evidence/fixed-share-2026-12-12/simulation.json) | 100 / 100 | 1,800 | 35.483 | 31.153 | 27.224 | 27.549 | 27.665 | 模拟单列，不合并真实队列 |

公开研究合计 215 人、4,217 次留出预测。按平均绝对误差 MAE，近三次中位数分别为 4.689、4.728，均低于组合的 4.982、4.835。组合相对 12 次加权的 RMSE 分别降低 1.034、0.477。改进能否保留取决于对照方法和误差指标。只有样本至少 20 人、对所有基线的 RMSE 改进区间下限均为正、前后半段 RMSE 和整体 MAE 均改善才判为稳定胜出。三组均未达到。

- [Baretta 等，2025 论文](https://doi.org/10.1111/aphw.12605)与[HabitWalk 数据](https://osf.io/58pbr/)（[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)）。按[既有协议](scoring-accuracy-round1/habitwalk-protocol.json)将 1–5 的 SRBAI 换算至 0–100。
- [Edgren 等，2025 论文](https://doi.org/10.1111/aphw.12612)与[原始研究](https://osf.io/sngu4/)。0–4 量表乘以 25。研究对象是减少已有行为，不能直接推广为新习惯形成。
- 合成序列使用 100 人 × 60 天、种子 20261212 的序数状态空间生成器。这里 0–4 等距换算只用于模拟。产品仍按 0、15、35、70、100 估计启动。公开数据与模拟均不检验 AI 的提取或评分。

## 能力表现与个人预测

复用 `apps/web/test/ability-growth-within-user.test.ts` 四组合成材料。每组 100 日，同一条件下最后 8 个目标逐日预测。下表为能力 MAE，覆盖每组 8/8 个合成目标。

| 场景 | 沿用上次 | 近三次中位数 | 现有公式同类回放 | 自适应组合 |
|---|---:|---:|---:|---:|
| 始终稳定 | 0 | 0 | 1.000 | 0 |
| 持续跃升 | 6.250 | 12.500 | 42.610 | 12.072 |
| 高低交替 | 50.000 | 50.000 | 25.503 | 27.413 |
| 仅一次异常低分 | 12.500 | 6.250 | 7.180 | 10.217 |

持续跃升时，组合比现有公式跟得快，沿用上次更快。出现单次异常时，组合误差反而增大。四组均未通过个人采用条件。真实独立任务的覆盖率、迁移、模型提取与评分一致性仍未知。

个人回放使用 8 个后续记录日。对照包括沿用上次、近三次中位数、三种固定平滑、现有公式的同条件回放。训练段足够时再加入只用训练段选择的练习权重。组合相对**每个**对照的整体 MAE 至少低 0.05 分，两段各 4 日均降低，RMSE 和绝对偏差也均不能更高。通过才给下次参考值。这是工程筛选规则，样本很少，多次核对仍可能偶然通过。一次通过不能证明长期有效。预测不更改当前能力分、启动水平或练习增益。

| 模块 | 本轮复现与改动 | 代码与验证 | 边界 |
|---|---|---|---|
| 能力范围 | 更正或切换评分协议后，自动选择曾停在无分专项。新协议 100 个表现日的回放从 0 个有效目标恢复至 57 个。保留用户显式选择 | `packages/core/src/ability-growth.ts` · `1bf51cf`，核心回归 | 只在后续重算生效，未批量改写已有快照 |
| 能力核验 | 短答恒 100、多源分析恒 0，交替时沿用上次同类任务的 MAE 从 100 修至 0。先处理修订与重复，再按专项、题型、情境、证据、难度、辅助和评分协议匹配 | `apps/web/src/server/research/ability-growth-within-user.ts` · `bd54c12`、`49e0c03`、`9d87546`，Web 合成回放 | 至少 24 个目标，跨度至少 56 天。上一轮已留出日期不重复当新目标。写作题型未知、最新日混合或历史可用时间不明时不出新预测。拟合练习权重另需训练段至少 8 组可比较配对 |
| 习惯证据 | 同一时刻相反自评曾因顺序不同得到 36.2 或 65。相同自评合并，并列冲突当天暂不计相应维度，保留另一维度的可用证据 | `packages/core/src/habit-rating-support.ts`、`habit-progress.ts`、`habit-dynamics.ts`、`habit-state-space.ts` · `63c4f8c`，核心回归 | 自评优先，冲突时不回退到 AI 估计 |
| 习惯预测 | 只取最新 120 条读取窗口内的本人启动自评，按本地发生日和记录可用时间逐日回放。保留最近 12 个评分日及 35 天半衰期作为现有方法的对照 | `apps/web/src/server/research/habit-initiation-comparison.ts`、`apps/web/src/app/api/v1/habits/[id]/progress/route.ts` · `f211028`，合成核验 | 至少 24 个有效日，跨度至少 56 天，末次不超过 45 天。存在无法还原历史的启动修订则不提供回放。滚动窗口会重叠，不声称每次核验都独立 |
| 次日结算与 AI | 有效分布给真实等级零概率时计入对数损失，冲突结果宽限期后判无效。候选和不同参数版本的误差不混进现用模型反馈 | `apps/web/src/server/prediction-record-service.ts`、`habit-prediction-diagnostics.ts`、`research/dual-habit-assistant.ts` · `16606df`、`37be7fd`，内存模拟 | 次日等级概率与下次自评参考值分开。未测真实数据库结算 |
| 研究计算 | 同一人训练与留出时间不得交叠。同一时刻多项结果先共同预测，再更新状态，避免提前读取结果 | `packages/core/src/research-ordinal-state-space.ts` · `a0f92ee`，状态空间回归 | 未改生产引擎 |
| 展示和契约 | 展开 Web 能力和习惯详情可核对误差。旧策略、不同快照或不匹配任务不冒充有效回放，待更新、失败和过期时不展示新的能力预测 | `packages/contracts/src/ability-growth.ts`、`apps/web/src/server/ability-growth-summary.ts`、`apps/web/src/app/dashboard/forecast-check.tsx` · `9b179bc`、`feb0039`，类型及 Chrome | 新详情位于 Web。桌面和微信保持原有概览，未增加专用预测面板 |

## 复现与验证

两组公开研究均按原始文件校验和核对。HabitWalk 的 Node 直接下载超时，改用 Python 从 OSF 获取并经内存标准输入送入同一解析器。新入口 `a13ecce` 对错误文件拒绝，正确文件的汇总与先前独立传入解析器的结果一致。只提交汇总 JSON。以下命令在隔离副本根目录运行。

```powershell
node --import tsx packages/core/scripts/compare-online-forecast.mjs simulation
node --use-env-proxy --import tsx packages/core/scripts/compare-online-forecast.mjs edgren
@'
import urllib.request, subprocess
raw = urllib.request.urlopen("https://osf.io/download/umnq6/", timeout=45).read(1000000)
subprocess.run(["node", "--import", "tsx", "packages/core/scripts/compare-online-forecast.mjs", "habitwalk", "--stdin"], input=raw, check=True)
'@ | python -B -
```

| 实际命令 | 结果 |
|---|---|
| `npm.cmd run typecheck`、`npm.cmd run build` | 核心、契约、Web 类型通过，Web 构建 45/45。另用临时配置严格检查 5 个 Web 测试文件 |
| `npm.cmd test` | 核心 305 项通过 |
| `node --import tsx --test packages/core/scripts/compare-online-forecast.test.mjs packages/core/scripts/compare-automaticity-forecasts.test.mjs packages/core/scripts/compare-habitwalk.test.mjs` | 5 项通过 |
| `node --test apps/desktop/scripts/verify-desktop.test.mjs apps/wechat-miniapp/scripts/*.test.mjs` | 44 项通过 |
| 在 apps/web 执行 `node --test test/assistant-multi-client-compat.test.mjs test/goal*.test.mjs test/module-boundaries.test.mjs test/habit-model-fit-route.test.mjs test/habit-ability-route.test.mjs` | 23 项通过 |
| 下方 Web 测试命令 | 42 个文件，314 项通过。特意构造一组能通过门槛的 24 个自评日，验证能出预测、倒序不变、过期撤回，未计入研究效果 |
| `cargo build --locked --manifest-path apps/desktop/src-tauri/Cargo.toml --features custom-protocol` 和同参数 `cargo test` | Windows 构建成功，10 项通过 |
| 临时脚本 `node shots.cjs model test`、`node model-shots.cjs before test`、`node model-shots.cjs after test` | Chrome 中桌面 UI 1440、820 和 Web 1440、390 的输入与重试回归通过。Web 详情展开、核验内容和页面无水平溢出检查通过 |

以下命令从 apps/web 运行。原生测试使用[上轮核验](WORKBENCH_AUDIT_2026-12-12.md)中的 Windows 资源宿主、C17 清单与 Rust 引擎校验方式。

```powershell
$tests = "ability-assessment-grounding ability-assessment-protocol ability-growth-within-user ability-performance-change ai-text-stream assistant-completion assistant-context assistant-conversation-dependency assistant-follow-up-gate assistant-goal-command assistant-goal-flow assistant-habit-replay assistant-message-state assistant-provider-context assistant-reflection-context conversation-protocol goal-contracts goal-service habit-execution-calendar habit-evidence-display habit-progress-result hypothesis-attribution model-fit-worker-config native-process prediction-record runtime-paths v366-product-evidence work-quote-boundaries forecast-integrity model-fit-queue conversational-growth habit-estimate-evidence habit-annotation-grounding habit-ai dashboard-habits-async habit-growth-panel habit-evidence-coverage habit-prediction-diagnostics quant-habit-observation-loader quant-habit-observation-source quant-habit-state online-comparison".Split(" ") | ForEach-Object { "test/$_.test.ts" }
node --import tsx --test --test-concurrency=1 @tests
```

共 701 项本地测试通过，重复执行不重复计数。浏览器测试使用真实前端和合成网络及桌面桥接响应。截图数字为界面样例。没有运行数据库专项测试、迁移、种子或真实 AI 请求。未触及正式库和真实用户材料。未跑 16 次盲评、Windows 原生中文输入法、微信真机、生产负载或安装包复装。本轮未做 Linux 工作。

| Web 详情 | 1440 宽屏 | 390 窄屏 |
|---|---|---|
| 本人后续表现核验 | [改前](../screenshots/forecast-2026-12-12/web-1440-before-ability.png) · [改后](../screenshots/forecast-2026-12-12/web-1440-after-ability.png) | [改前](../screenshots/forecast-2026-12-12/web-390-before-ability.png) · [改后](../screenshots/forecast-2026-12-12/web-390-after-ability.png) |
| 核对自然启动预测 | [改前](../screenshots/forecast-2026-12-12/web-1440-before-habit.png) · [改后](../screenshots/forecast-2026-12-12/web-1440-after-habit.png) | [改前](../screenshots/forecast-2026-12-12/web-390-before-habit.png) · [改后](../screenshots/forecast-2026-12-12/web-390-after-habit.png) |
