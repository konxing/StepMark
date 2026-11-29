# StepMark 新旧模型对照报告

本报告只汇总本地实际生成的 benchmark 证据；合成实验不等于真实用户验证。

## 抗异常的个体化自动化预测

先前的个体化比较在四个平滑速率中为每人硬选一个。短记录里几个偏高或偏低的评分就能改变选中的速率。拟合历史所用的参数也可能不适合下一阶段。

新候选结合局部水平状态空间模型和稳健更新。缺失会留下观测间隔，间隔只增加状态不确定性。收到真实评分后，以 Huber 权重减小单个异常值的影响。每人的滤波速率使用三个相近设定的加权组合，训练记录较少时向共同配置收缩。个人权重在前 70% 的记录拟合，后 30% 先预测再读取评分、只更新状态。 [状态空间与指数平滑](https://doi.org/10.1016/S0169-2070(01)00110-8)

共同配置和调参后的固定平滑基线均在 Edgren 的 136 名开发集参与者上选定。Edgren 剩余 55 人及 Fiorella 的 175 人用于评估，Fiorella 参与者不参与共同配置选择。不同量表各自评估。表中分数采用 0–100 换算尺度，先对每人计算平均平方误差，再按参与者等权取平方根。改进值为固定平滑减候选，95% 描述区间以参与者作配对重采样，未作多重比较调整。 [Edgren 原始研究](https://doi.org/10.1111/aphw.12612) · [Fiorella 原始研究](https://doi.org/10.1007/s10648-026-10235-3)

| 评估人群与量表 | 人数 / 留出评分 | 固定平滑 0.35 | 抗异常个体模型 | 改进 95% 区间 |
| --- | ---: | ---: | ---: | ---: |
| Fiorella 四题平均 | 76 / 1,384 | 6.348 | **6.236** | [0.051, 0.190] |
| Fiorella 决定与执行两题平均 | 52 / 765 | 8.565 | **8.510** | [0.007, 0.110] |
| Fiorella 决定单题 | 47 / 759 | **10.536** | 10.628 | [−0.368, 0.088] |
| Edgren 独立参与者，减少既有习惯 | 55 / 1,026 | **10.954** | 11.131 | [−0.366, 0.007] |

拟合期，新候选在两组 Fiorella 多题数据的误差分别从 7.767 降到 7.547、10.986 降到 10.928，单题与 Edgren 留出参与者的拟合期误差则上升。留出结果支持它作为多题日记的进一步研究候选。当前 StepMark 的启动与执行分别是单题有序等级，实验结果未支持把该连续模型切入正式评分。实际有序影子拟合器已改为只估计有证据的速率，使用按天等权的评分，并要求候选在同一批后续记录上优于在用参数和基线。 [有序模型参数与验证](../research/PERSONAL_MODEL_PARAMETERS_2026-11-29.md)

只比较个体加权本身时，Fiorella 四题组从共享稳健配置的 6.353 降到 6.236，改进区间为 [0.073, 0.168]。两题组从 8.534 降到 8.510，区间跨零。单题组的个体加权比共享稳健配置稍好，仍落后于固定平滑。四题组上一版硬选速率的点估计为 6.194，与当前候选的配对差异区间跨零。

完整汇总包括上一版硬选速率、开发集调参平滑、共享稳健配置和其他简单基线。对照脚本校验 Edgren CSV 和 Fiorella 第 3 版 ZIP 的 SHA-256，运行时只输出聚合结果。复现命令为 `node --import tsx packages/core/scripts/validate-adaptive-automaticity.mjs <Edgren CSV> <Fiorella ZIP>`。 [汇总 JSON](evidence/automaticity-adaptive-holdout.json) · [Edgren 源数据](https://osf.io/sngu4/) · [Fiorella 源数据](https://osf.io/zty5s/)

## 真实纵向数据上的自动化预测

使用 Edgren 等人公开的 SRBAI 纵向数据。脚本校验源文件 SHA-256，只保存汇总表。11,767 条报告中，191 名参与者满足至少 10 个有效观测的门槛，最后 30% 的 3,601 条评分用于比较。4,723 个缺失值保留为未知。预测发生在读取下一次评分前，此后允许更新状态。个人模型只用前 70% 的历史，在四种平滑速率中选一个。置信区间按参与者重采样，误差在原量表的 0–100 换算尺度上计算。 [原始研究](https://doi.org/10.1111/aphw.12612) · [数据](https://osf.io/sngu4/) · [汇总结果](evidence/edgren-prequential.json)

| 模型 | 按参与者等权的留出 RMSE |
| --- | ---: |
| 固定平滑速率 0.35 | 10.001 |
| 按人选择平滑速率 | 10.078 |
| 使用最近一次观测 | 11.360 |
| 最近五次观测的中位数 | 11.564 |
| 历史均值 | 14.371 |

固定模型相对个体选参的点估计好 0.078 分。以固定模型为基准，个体选参的改进为 −0.078 分，95% 区间为 [−0.337, 0.273]。这组数据支持继续把个体选参留在研究用途。研究场景是参与者尝试减少原有健康风险行为，效标是多题 SRBAI 总合分。StepMark 继续以本人启动和执行感受的有序范围、执行机会和变化趋势为正式反馈。状态空间模型继续并行评估，能力等级继续使用可比较行为证据。

复现命令为 `node --import tsx packages/core/scripts/compare-automaticity-forecasts.mjs`。校验通过的源字节也可从标准输入传给同一命令，附加 `--stdin`。

## 其他候选模型

| 模型/实验                     | 数据类型    | 状态      | 基线                           | 决策          | 说明                                                                                                                                                                                                                                                                                                                                                                                                         |
| ----------------------------- | ----------- | --------- | ------------------------------ | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| GRM parameter recovery        | synthetic   | completed | true simulated item parameters | research_only | 140 participants fitted; 60 unseen participants evaluated；Synthetic parameter recovery only; not a validation of StepMark items or users.；Grid fit is item-wise and does not estimate joint person ability uncertainty.；Holdout weighted Kappa is near zero; parameter recovery and log loss do not establish useful individual category discrimination.；No population norms or clinical interpretation. |
| Ordinal state-space forecast  | synthetic   | completed | last / median / EWMA           | research_only | 70 participants selected q; 30 unseen participants evaluated with forward-in-time holdout；Synthetic ordinal state-space benchmark only; not real StepMark user validation.；Candidate is not promoted unless it beats simple baselines on independent holdout data.；No causal, clinical or population-norm interpretation.                                                                                 |
| Half-life forgetting          | real/public | not_run   | -                              | -             | no licensed individual retrieval dataset supplied                                                                                                                                                                                                                                                                                                                                                            |
| Habit-ability lag association | real/public | not_run   | -                              | -             | no licensed paired longitudinal habit-ability dataset supplied                                                                                                                                                                                                                                                                                                                                               |

## 实际指标

越低越好的指标仅在相同留出目标和相同评分规则下比较；Kappa 等其他指标需单独解释。

| 实验                         | 指标                            |       值 |
| ---------------------------- | ------------------------------- | -------: |
| GRM parameter recovery       | discriminationMae               | 0.200000 |
| GRM parameter recovery       | thresholdMae                    | 0.245833 |
| GRM parameter recovery       | holdout.ordinalLogLoss          | 1.214736 |
| GRM parameter recovery       | holdout.mae                     | 0.819444 |
| GRM parameter recovery       | holdout.rmse                    | 1.332291 |
| GRM parameter recovery       | holdout.weightedKappa           | 0.004673 |
| Ordinal state-space forecast | candidate.ordinalLogLoss        | 1.252632 |
| Ordinal state-space forecast | candidate.mae                   | 0.866667 |
| Ordinal state-space forecast | candidate.rmse                  | 1.362188 |
| Ordinal state-space forecast | candidate.weightedKappa         | 0.644205 |
| Ordinal state-space forecast | baselines.last.ordinalLogLoss   | 1.466130 |
| Ordinal state-space forecast | baselines.last.mae              | 1.120370 |
| Ordinal state-space forecast | baselines.last.rmse             | 1.732585 |
| Ordinal state-space forecast | baselines.last.weightedKappa    | 0.486487 |
| Ordinal state-space forecast | baselines.median.ordinalLogLoss | 1.284690 |
| Ordinal state-space forecast | baselines.median.mae            | 0.894444 |
| Ordinal state-space forecast | baselines.median.rmse           | 1.445939 |
| Ordinal state-space forecast | baselines.median.weightedKappa  | 0.626060 |
| Ordinal state-space forecast | baselines.ewma.ordinalLogLoss   | 1.306943 |
| Ordinal state-space forecast | baselines.ewma.mae              | 0.909259 |
| Ordinal state-space forecast | baselines.ewma.rmse             | 1.409623 |
| Ordinal state-space forecast | baselines.ewma.weightedKappa    | 0.606200 |

## 汇总

- 已完成：2
- 未运行：2
- 失败：0
- 合成实验：2
