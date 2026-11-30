# 独立数值参考结果（NumPy/SciPy）

由 `python -B packages/core/scripts/ai-native-research-reference.py` 生成，不导入 StepMark 代码。

- 通过：67/67
- 容差：标量相对误差 1e-9；融合对数损失 1e-6；回归系数 1e-7；B10 最大习惯-基线相关 0.935，条件数 686303334852508928.0。

| 检查 | 结果 | 参考值 | 引擎值 |
|---|---|---|---|
| volatility.selectedQ | 通过 | 0.0005 | 0.0005 |
| volatility.holdoutDays | 通过 | 9 | 9 |
| volatility.candidateLoss | 通过 | 1.6894943128164503 | 1.6894943128164503 |
| volatility.baselineLoss | 通过 | 1.6930367270536122 | 1.693036727053612 |
| volatility.innerValidationDays | 通过 | 11 | 11 |
| volatility.improvementLow | 通过 | -0.004143849662928775 | -0.004143849662928783 |
| volatility.improvementHigh | 通过 | 0.014800015603483378 | 0.014800015603482831 |
| volatility.usable | 通过 | false | false |
| volatility.inner[0.0005] | 通过 | 1.7145534656767962 | 1.7145534656767962 |
| volatility.inner[0.001] | 通过 | 1.7155169862944661 | 1.7155169862944661 |
| volatility.inner[0.01] | 通过 | 1.7316611262349502 | 1.7316611262349502 |
| volatility.inner[0.02] | 通过 | 1.747431865156135 | 1.747431865156135 |
| volatility.inner[0.04] | 通过 | 1.7741772344952957 | 1.7741772344952957 |
| volatility.inner[0.08] | 通过 | 1.8158220938307743 | 1.8158220938307743 |
| volatility.inner[0.16] | 通过 | 1.8749763125999392 | 1.8749763125999392 |
| dual.initiation.selectedRate | 通过 | 0.02 | 0.02 |
| dual.initiation.candidateLoss | 通过 | 1.6930367270536122 | 1.693036727053612 |
| dual.initiation.baselineLoss | 通过 | 1.6981645962438263 | 1.6981645962438259 |
| dual.execution.status | 通过 | "INSUFFICIENT" | "INSUFFICIENT" |
| lagged.selectedLagDays | 通过 | 3 | 3 |
| lagged.trainingTargets | 通过 | 58 | 58 |
| lagged.baselineRmse | 通过 | 1.2115411526737567 | 1.2115411526737567 |
| lagged.enhancedRmse | 通过 | 0.24000191681074343 | 0.2400019168107426 |
| lagged.inner[0] | 通过 | {"lagDays": 0, "innerValidationMse": 0.5463955351643921, "targets": 17} | {"innerValidationMse": 0.5463955351643922, "lagDays": 0, "targets": 17} |
| lagged.inner[1] | 通过 | {"lagDays": 1, "innerValidationMse": 0.34273922234583815, "targets": 17} | {"innerValidationMse": 0.34273922234583853, "lagDays": 1, "targets": 17} |
| lagged.inner[2] | 通过 | {"lagDays": 2, "innerValidationMse": 0.6107082535799908, "targets": 17} | {"innerValidationMse": 0.610708253579991, "lagDays": 2, "targets": 17} |
| lagged.inner[3] | 通过 | {"lagDays": 3, "innerValidationMse": 0.0659879187899628, "targets": 16} | {"innerValidationMse": 0.06598791878996355, "lagDays": 3, "targets": 16} |
| lagged.inner[5] | 通过 | {"lagDays": 5, "innerValidationMse": 0.17666527507252253, "targets": 13} | {"innerValidationMse": 0.17666527507252264, "lagDays": 5, "targets": 13} |
| lagged.inner[7] | 通过 | {"lagDays": 7, "innerValidationMse": 0.21172230944519327, "targets": 10} | {"innerValidationMse": 0.21172230944519294, "lagDays": 7, "targets": 10} |
| lagged.coefficient[0] | 通过 | 2.086206896515748 | 2.0862068965157476 |
| lagged.coefficient[1] | 通过 | -0.9349864334670145 | -0.9349864334670186 |
| lagged.coefficient[2] | 通过 | -0.3581268759801276 | -0.3581268759801195 |
| lagged.coefficient[3] | 通过 | 0.001959582690985956 | 0.0019595826909851732 |
| lagged.coefficient[4] | 通过 | 0.0 | 0 |
| lagged.coefficient[5] | 通过 | 0.14222523440133408 | 0.14222523440133328 |
| lagged.coefficient[6] | 通过 | -2.2258187833352685 | -2.2258187833352743 |
| lagged.coefficient[7] | 通过 | 2.027691930657846 | 2.0276919306578454 |
| laggedScore.pairedTargets | 通过 | 38 | 38 |
| laggedScore.pairedParticipants | 通过 | 5 | 5 |
| laggedScore.baselineRmse | 通过 | 1.084832070075931 | 1.0848320700759313 |
| laggedScore.enhancedRmse | 通过 | 0.21934488417787879 | 0.21934488417787876 |
| laggedScore.improvement | 通过 | 1.1287484420502227 | 1.1287484420502232 |
| fusion.learnedLogLoss | 通过 | 0.0 | 5.67320879324373e-10 |
| fusion.equalWeightLogLoss | 通过 | 0.5108256237659906 | 0.5108256237659906 |
| fusion.weightsOneHot | 通过 | [1.0, 5.551115123125783e-17] | [0.9999999992908488, 7.091511598167897e-10] |
| utility.priorEntropyNats | 通过 | 0.6931471805599453 | 0.6931471805599453 |
| utility.diagnostic.gain | 通过 | 0.4946319372140727 | 0.4946319372140727 |
| utility.diagnostic.net | 通过 | 0.4546319372140727 | 0.4546319372140727 |
| utility.irrelevant.gain | 通过 | 0.0 | 0 |
| utility.irrelevant.net | 通过 | 0.0 | 0 |
| utility.decision | 通过 | "ask" | "ask" |
| measurement.thinking.level | 通过 | 3.0 | 3 |
| measurement.thinking.evidenceCount | 通过 | 4 | 4 |
| measurement.thinking.independentTaskCount | 通过 | 4 | 4 |
| measurement.thinking.mixedVersionCount | 通过 | 0 | 0 |
| measurement.expression.level | 通过 | 2.5 | 2.5 |
| measurement.expression.evidenceCount | 通过 | 2 | 2 |
| measurement.expression.independentTaskCount | 通过 | 2 | 2 |
| measurement.expression.mixedVersionCount | 通过 | 0 | 0 |
| measurement.observation.level | 通过 | 2.5 | 2.5 |
| measurement.observation.evidenceCount | 通过 | 2 | 2 |
| measurement.observation.independentTaskCount | 通过 | 2 | 2 |
| measurement.observation.mixedVersionCount | 通过 | 1 | 1 |
| measurement.prediction.level | 通过 | 1.5 | 1.5 |
| measurement.prediction.evidenceCount | 通过 | 2 | 2 |
| measurement.prediction.independentTaskCount | 通过 | 2 | 2 |
| measurement.prediction.mixedVersionCount | 通过 | 0 | 0 |

覆盖：q 波动选择（B06 接口打通）、双维习惯（B02）、滞后关联（B10，含前向评分）、融合权重（B04）、信息增益（B08）、四项能力量化（B06）。

B10 诊断：训练窗习惯特征与基线特征最大绝对相关 0.935，设计矩阵条件数 686303334852508928.0，两半系数符号一致率 1.0。
