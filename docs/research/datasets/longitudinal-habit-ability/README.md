# 真实纵向习惯、练习与能力数据：AI 测试交接（2026-11-29）

## 已入库真实数据
[learning-brain-nback.csv](learning-brain-nback.csv) 来自 Olszewska 等人的 [LEARNING BRAIN](https://doi.org/10.18112/openneuro.ds007022.v1.1.0)，官方 dataset_description.json 明确 CC0。原队列 60 人，Braille、Music、Control 三组。实际读取每组来源顺序中前三位具有完整三个时点数据的参与者，9 人、27 个原始 TSV、4050 个刺激试次，转换为 81 行逐人×时点×难度计数。没有人口学字段、脑影像、真实日期或刺激序列。公开研究编号保留用于同人连接。不是随机样本，不用于总体推断。见 [来源清单](learning-brain-manifest.json)。

session 0/4/5 分别为训练开始、结束、约2–3个月后随访；n_back=1/2/3。只统计 TARGET/DISTRACTOR，排除 RESPONSE/ISI，每条件 10 个目标和 40 个非目标。hit/miss/correct_rejection/false_alarm/unknown 为真实计数；同时报告命中率、误报率和平衡准确率，不被大量非目标造成的高准确率误导。未知不计为错误。训练分组不是习惯自动化或逐日训练剂量。只能作为真实认知任务重复测量与保持的接口/数学回归样本；不能证明习惯引起能力变化，也不能直接拟合习惯速率。后续从锁定 revision 获取全部60人的 N-back、Stroop 行为数据，不下载影像；核对分组、缺失和练习效应。不同任务独立处理。

运行（不连接数据库）：
```bash
python packages/core/scripts/check-learning-brain-fixture.py
python packages/core/scripts/check-learning-brain-fixture.py --verify-source
```
前者检查 CSV 结构；后者独立下载27个固定源文件、校验 Git blob SHA-1 并复算。当前实际读取与计数检查已完成，新增 Python 脚本尚未运行。

## 后续 AI 获取数据优先级

| 优先级 | 原始研究与数据 | 获取和授权现状 | 用途 |
|---|---|---|---|
| P0 | [Van de Vijver 2023](https://doi.org/10.3389/fpsyg.2023.1140366) / [Figshare v4](https://doi.org/10.6084/m9.figshare.23309678.v4) | 131人28天，SRBAI、行为、工作记忆及任务切换；[大学数据目录](https://www.dare.uva.nl/id/c141bf7b-5447-4090-a88f-70725f4c5297)标 CC BY 4.0；直接 API/文件未成功读取，复用已有 fetch-routine-formation.py，核实文件级许可 | 同人习惯与认知能力关系；不能认定认知变化或因果 |
| P0 | [Fiorella](https://osf.io/zty5s/)、[Edgren](https://osf.io/sngu4/)、[HabitWalk](https://osf.io/58pbr/) | 前两项已有锁定来源及执行记录；HabitWalk 于 2026-12-09 按 CC BY 4.0 与固定 SHA-256 执行离线匹配比较，原始行未提交 | 真实习惯形成、衰退、情境、缺失；个体参数；不据此替换生产公式 |
| P0 | [情境—反应关联实验](https://doi.org/10.1002/jeab.893)、[OSF](https://osf.io/jpbf7/) | 两项实际练习实验，自动化、联结、意图、操作错误；论文确认数据与代码，访问失败，待核许可 | 习惯与实际熟练表现、间接效应 |
| P0 | [Comparing models of learning and relearning](https://doi.org/10.1038/s41539-022-00142-x)、[预处理数据与代码](https://osf.io/zkyr8/?view_only=cb500b45c76f448ea486dd0ec2e6ea4a) | 原队列194,695用户、41,006,715游戏事件；分析约1.95万人/任务；未下载，许可待核 | Flanker和任务切换练习、遗忘、恢复、双时间尺度、个体差异 |
| P0 | [Upadhyay 等2021 RCT](https://doi.org/10.1038/s41539-021-00105-8)、[作者仓库](https://github.com/Human-Centric-Machine-Learning/spaced-selection) | 约50,700成人；实际试验数据，固定 revision fb197043c287a3d4f76787a19c023b964e823c7d 的 data/README.md 和单日示例路径已核实；未下载原始文件，数据许可待核 | 具体知识记忆、学习间隔、个体化算法真实干预 |
| P1 | [自主间隔学习](https://doi.org/10.1038/s41539-020-0061-1)、[DataShop](https://pslcdatashop.web.cmu.edu/) dataset 863 | 原文确认数据可用，访问和再分发条款待核，未下载 | 学习规律和实际学习成果；间隔不是自动化 |
| P1 | [Rachaveti & Varadhan v2](https://doi.org/10.17632/jhwz4gzcsb.2)、[Mendeley](https://data.mendeley.com/datasets/jhwz4gzcsb/2) | 数据页明确 CC BY 4.0，15天每日12 block；原始文件尚未下载 | 真实按键技能练习/速度/准确率 |
| P1 | [Lumosity近迁移](https://github.com/baobei347/Gamified-Cognitive-Training-Learning-Curves) | 论文报告22,252人；固定 revision 740955a64981f3330603664ba5256255ad71fad4 仅README，无原始数据 | 等待真实发布并核实许可 |
| P2 | [ACHILLES 数据 DOI](https://doi.org/10.7477/1242-435-0)、[数据论文](https://doi.org/10.5334/jopd.182) | 最多365名医学生，日常学习、重复工作记忆、学习表现；需注册、说明用途、签署协议，非开放下载 | 仅获准后用于同人纵向研究，不擅自上传或交给外部AI |

仓库既有 [习惯—能力数据](../habit-ability/README.md)、[公开数据指南](../../OPEN_DATASET_TEST_GUIDE_2026-11-28.md) 含 ICAR、H-ARC、GJP、ASAP、Webis 等独立能力资料。未找到完整、可自由再分发的“自然习惯自动化＋同人反复独立综合能力测量＋因果识别”数据，禁止拼接不同研究的人员、虚构标签或把日志等同自动化。

## 给开发 AI 的执行计划
1. 优先取得真实 Fiorella、Edgren、Van de Vijver、情境—反应实验、15天技能及 Lumosity 预处理数据。逐项核实原始许可/字段/文件哈希；区分已取、许可待核、受控访问、不能取得。未确认再分发许可的原始数据仅在合法隔离研究目录处理，不放 GitHub 或外部 AI；敏感信息不入库。
2. 统一研究格式：study_id, participant_id, time_index, opportunity, action, automaticity_item/rating, independent_task, difficulty, assistance, result, interruption, group, missing_reason。没有真实值留空，不填造。按研究独立处理。
3. 对习惯比较原生产基线、最近值、中位数、固定 shadow、个人 alpha/beta/rho、动态有序模型。训练期及未来留出分开，不能使用正在预测的评分生成转移标签；分形成、衰退、恢复和低样本量报告。
4. 对能力比较最近观测、固定参数、个体保持/遗忘、双时间尺度模型。使用真实练习时间、任务结果、独立测量；控制难度和练习效应，报告训练组与对照组，不把游戏表现当通用能力。
5. 对习惯—能力仅同人配对。比较“基线能力+时间”与“加上此前习惯/实践”的后续独立效标预测；控制已测混杂，报告个体差异、误差与区间。无因果识别设计仅报告相关/预测。不要把习惯分直接转换能力分。
6. 对个体化用按人留出验证共享先验、按时间滚动验证个人参数，报告 MAE/RMSE、有序 log loss、区间覆盖率、衰退误报、参数稳定性和数据量敏感性。新参数不优于旧参数和简单基线则不替换。单独验证自然聊天提取和独立人工/本人配对，合成对话不作为真实心理数据。
7. 不改生产量化，不自动晋级 research/shadow；不连接数据库、不执行迁移或数据库测试。仅离线文件、数学和纯函数回归测试。更新 README 和实际验证结果，明确失败与未完成，禁止反向优化。
