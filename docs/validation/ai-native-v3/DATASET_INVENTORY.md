# B01 数据清单与复跑（StepMark V3.1）

本文件由 `python -B packages/core/scripts/ai-native-research-dataset-inventory.py` 生成。
原始数据不进入仓库；脚本只读取既有复跑聚合，并与记录的历史聚合逐字段比较。

## 历史报告 / 实际复跑 / 无法获取

| 数据 | 历史报告 | 实际复跑 | 结论 |
|---|---|---|---|
| Edgren SRBAI | `docs/validation/evidence/automaticity-adaptive-holdout.json`（136 人训练 / 55 人留出） | `reruns/adaptive-automaticity.json`，SHA-256 输入一致 | 聚合 JSON 完全相等；复跑成功 |
| Fiorella 自动性日记 | 同上（175 人，三组分列） | 同上，内层 ZIP SHA-256 `4eb4b87f…` 一致 | 聚合 JSON 完全相等；复跑成功 |
| HABIRUPT 2026 | `docs/validation/evidence/habirupt-2026-forecast.json` | `reruns/habirupt.json`，文件 SHA-256 `622c0f67…` 一致 | 聚合 JSON 完全相等；复跑成功 |
| LEARNING BRAIN N-back | 数据集 README（9 人、81 行） | `reruns/learning-brain.json`：81 行、4050 试次 | 结构与计数复现 |
| 文件级许可 | — | — | **无法核实**：三个公开档案均未写明再分发许可，原文件不复制入库 |
| 覆盖率/缺失 | Edgren 观测量 11767 / 缺失 4723（覆盖 71.4%）；HABIRUPT 13922 / 26605 个可能研究日（52.3%） | 复跑 JSON 保留这些字段 | Fiorella 的固定聚合没有原始缺失计数；LEARNING BRAIN 只有三个时点 |
| 同人逐日习惯/练习剂量 | — | — | **无法获取**：Fiorella、LEARNING BRAIN、HABIRUPT 均无此字段；B10 只能使用 StepMark 自有的带日期习惯证据 |
| HabitWalk、Van de Vijver v4 原始文件 | — | — | **本次未取得**，未做哈希与许可核查 |

## Edgren 留出比较（固定平滑减候选，0–100 尺度，参与者配对重采样）

| 比较 | 改进 | 95% 区间 |
|---|---:|---:|
| fixed | -0.176903 | [-0.366393, 0.007279] |
| tuned | -0.174137 | [-0.309816, -0.024094] |
| shared | 0.012998 | [-0.043069, 0.056209] |
| personalized | 0.055788 | [-0.253825, 0.417282] |
| last | 1.341859 | [0.264013, 2.422622] |
| median | 2.563729 | [0.565365, 4.844286] |
| mean | 5.588444 | [3.369950, 8.195264] |

## Fiorella 三组（固定平滑减候选）

| 测量 | 人数 | 留出评分 | 固定 RMSE | 候选 RMSE | 改进 | 95% 区间 |
|---|---:|---:|---:|---:|---:|---:|
| four_item_mean | 76 | 1384 | 6.348473 | 6.236309 | 0.112164 | [0.051132, 0.189909] |
| decide_perform_mean | 52 | 765 | 8.565297 | 8.510139 | 0.055158 | [0.007379, 0.110365] |
| decide_single_item | 47 | 759 | 10.535912 | 10.628389 | -0.092477 | [-0.367869, 0.088344] |

## HABIRUPT（SRBAI 与 SRB_4 分开评分）

| 量表 | 观测量 | 人数 | 留出评分 | 改进 | 95% 区间 |
|---|---:|---:|---:|---:|---:|
| SRBAI | 13922 | 249 | 4213 | 0.007454 | [-0.027226, 0.042474] |
| SRB_4 | 13922 | 249 | 4213 | -0.000854 | [-0.041615, 0.038693] |

## 复跑命令

```bash
node --import tsx packages/core/scripts/validate-adaptive-automaticity.mjs <Edgren CSV> <Fiorella ZIP>
python -B packages/core/scripts/evaluate-habirupt-forecasts.py
python -B packages/core/scripts/check-learning-brain-fixture.py
python -B packages/core/scripts/ai-native-research-dataset-inventory.py
```

复跑环境：Windows（win32 x64）、Node.js v24.22.1、Python 3.12、NumPy 2.5.5、SciPy 1.18.1。
Edgren 与 Fiorella 只使用本地固定哈希文件；HABIRUPT 脚本按既有方式从 OSF 读取固定哈希文件。
