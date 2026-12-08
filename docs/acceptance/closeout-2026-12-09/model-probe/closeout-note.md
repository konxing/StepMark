# B 阶段：固定材料评分对照尚未执行

**状态：受阻，未完成。16 个评分位置已经准备并冻结，实际执行 0/16，评分 API 尝试 0 次。** 本目录不是两模型评分已经通过的证据；A 阶段的正常 DeepSeek 聊天不计入这 16 个位置。

## 材料与哈希

使用指定的原始 [v1 材料](StepMark_Model_Switch_Probe_Fixtures_v1.json)，`fixture_set_id=stepmark_model_switch_fixed_material_probe_v1`，范围为思维能力 / 逻辑推理 / 问题解决，量规为 `natural-ability-v1`。文件属于 AI 编制的模拟作品，不是真实用户证据。

| 核对项 | 实际结果 |
| --- | --- |
| 规范化 fixture SHA-256 | `7a5dc8ce75e63023941200115e1fc49fbd36cd926eadb246f90a1f9ecca62881`，与原文件声明一致 |
| 原文件字节 SHA-256 | `2370b9cc4512963ce3b72d1bb1a1df4faa837ff9a44bf1b6bd53444ca9325f1e`，与保留副本一致 |
| 4 个 `model_input` 哈希 | 全部与原文件声明一致 |
| 4 个准备载荷哈希 | 全部与原文件声明一致 |

规范化规则为 UTF-8、非 ASCII 字符不转义、递归按键排序、紧凑逗号/冒号分隔，并排除顶层 `hashes` 字段。规范化哈希与整个文件的字节哈希用途不同，不能混称。

原材料的 `reference_commit=6b16af8ee6dcd406886f0ce74754669408701e39` 仅表示编制背景，本轮没有回退产品代码。设计中的三份作品顺序尚未经独立人工标定，不作为精确等级金标准。

## 两个角色与具体阻塞

| 角色 | 本轮指定配置 | 实际上游身份 | 本轮行为 |
| --- | --- | --- | --- |
| `old_assessor` | 当前 DeepSeek Flash 基线，请求模型 `deepseek-flash`，端点身份 `https://api.deepseek.com/chat/completions` | 没有 B 阶段响应，返回模型与上游部署修订未知；配置部署标记为 `unversioned` | 未调用，不以单模型重复补足对照 |
| `new_assessor` | 用户指定 Qwen4-Max Token Plan，请求模型 `qwen4-max` | 没有响应，返回模型与上游部署修订未知 | 因用途限制未调用 |

新配置的 base URL 为 `https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1`，计划端点按 `/chat/completions` 补齐为 `https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1/chat/completions`。这里只记录非秘密端点身份，没有保存或读取密钥。

本轮已核对的[官方 Token Plan 用途说明](https://platform.qianwenai.com/docs/token-plan/token-plan-permissions-and-usage)不允许此类自定义后端、非交互批量评分用途，因此新评分器配置不适用于本次对照。阻塞代码为 `ASSESSOR_USAGE_POLICY_INCOMPATIBLE`；这不是一次密钥验证失败或上游超时。本轮没有尝试该配置，也没有替换成按量付费服务。

旧角色按操作者指定表示当前生产评分基线，不证明同名模型在历史时期使用相同权重；assistant/habit 两个产品用途本身也不是新旧评分器的依据。清单中的评分协议 ID 是准备配置的派生身份，不能替代实际上游模型和部署验证。

## 冻结了什么，实际执行了什么

[manifest.json](manifest.json) 保存了四份材料 × 两个角色 × 两次重复的 16 个唯一位置及随机顺序。每个位置仅有独立的系统包装和当前一个样本；用户载荷只包含 `evaluation_instructions`、`scope`、`rubric`、`model_input`。原文件中的预期、设计顺序、运行表、其他样本及其他轮次结果均未放入请求 body。

实际冻结的探针包装版本为 `stepmark-fixed-material-probe-prepare-v1`，系统包装 SHA-256 为 `7691a80a142d3aa02298798eb8dd6889dde53859d68685c7cc519ebbecf0de5d`。它与生产参考提示词 `natural-ability-assessment-v2` 分开记录，不能因材料中写了生产参考版本就声称本轮走了完整生产入口。

| 指标 | 本轮结果 |
| --- | --- |
| 计划位置 | 16 |
| 实际执行位置 / API 尝试 | 0 / 0 |
| 未执行位置 | 16，全部为 `not_executed` / `config_blocked` |
| 有效响应 / 已确认正确拒评 | 0 / 0 |
| 原始响应 / 解析结果 | 均无，没有把缺失响应写成空评价数组 |
| `accepted_result` | 全部为 `not_verified`，未执行生产规范化 |
| 业务写入 | 无 |

完整未执行记录见 [blocked-results.json](blocked-results.json)。本轮没有调用失败或解析失败样本，也不能据此认为调用成功；根本没有发生请求。`case_04` 尚无有效响应，不能记成成功拒评。对照等级、模型内重复差、模型均值差及排序均不计算，见[无数值对照表](comparison.md)。未知不以等级 0 替代。

## 版本与剩余边界

准备清单记录的代码基线为 `1e288cc14400c26a114f62e15f8198f8715deaa2`，准备时新增脚本尚未提交；清单另存脚本路径与完整源文件 SHA-256 `8cfbe564449fd2af7e5c2027165b08eb1d9b22704c00131d8dd9b49231778ff1`。该次记录中的已跟踪修改只有桌面 README，不是评分调用。整理本说明时仓库 `HEAD` 为 `526a5917452ea4451469793991f23fcbc3789e2a`。这些版本分别说明准备与收尾时点，不能把后续提交当作已执行评分的 SHA；冻结清单没有为追随当前 `HEAD` 而改写。

准备工具没有执行模式，不读取凭据、不发送 HTTP、不进入数据库、队列或个性化拟合，也没有抽取或执行生产规范化。计划参数不是实际网关发送值，上游兼容性尚未验证。生产归属、落库和完整评分闭环不能由这份准备清单证明。

解除 B 阶段阻塞，需要两套明确角色、用途适用且具有可用身份的评分配置；不能默认切换付费方式。条件满足并完成 A 阶段后，应另行冻结执行批次，保存每次真实尝试、原始响应、返回模型、参数与规范化结果，再计算可比较的任务级描述值。该小样本即使以后运行，也不能用于合并历史评分协议、拟合换算系数或证明总体评分准确、稳定、等价。
