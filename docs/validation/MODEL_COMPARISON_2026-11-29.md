# StepMark 新旧模型对照报告

本报告只汇总本地实际生成的 benchmark 证据；合成实验不等于真实用户验证。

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
