# StepMark 评分准确性改造：第一轮验收

本轮已完成三项改造，**没有替换生产评分公式、改变来源权重或既有习惯证据数量 / v6 稳定性门槛，没有新增考试、数据库字段或迁移**。本地原 checkout 为 `f109ec8`，验收前已同步最新 main `2d89555`；其 v6 连续性和三端原发生时间 / 保存时间展示均保留。最终真实 AI 运行对应源码提交 [`55a9691`](https://github.com/konxing/StepMark/commit/55a9691d3c95106d349767d7479a13164ba3a48c)，最终交付提交另附此验收记录。

## 验收结果表

| 验收项目 | 实际结果 | 材料与执行性质 | 证据 |
| --- | --- | --- | --- |
| 习惯详情、列表与聊天摘要统一 | 共享 `readHabitProgressResults`，分开返回执行次数、自然启动证据、新鲜度；Web 列表 / 聊天侧栏、Windows / 微信列表不再把原始事件条数称为完成次数或天数。 | 实际生产读取 / 动作函数 + 内存事务；客户端受控渲染 / 结构检查，非浏览器或实机。 | `habit-progress-result.test.ts`、`habit-evidence-display.test.ts`、既有桌面 / 微信检查。 |
| 上午没机会、晚上做了、再次重述 | 保留上午 NO_CUE 和晚间 DONE 两条原始记录，只算 **1 次完成 / 1 次已记录机会**；重复不新增，自然启动证据仍为 0 / 未评估。 | 离线模拟文字，经实际授权和执行函数及共享读取入口；非真实 AI / 数据库。 | `habit-progress-result.test.ts`。 |
| 历史发生、今天补录 | 10 月 1 日发生、12 月 9 日保存，发生日不改，新鲜度仍为历史；保存时间不能作为今天进步的证据。 | 离线合成，实际进度函数；原本地日、原保存时间和 v6 规则未重写。 | 同上；`habit-progress.test.ts` 的 v6 回归保持通过。 |
| AI 给假设，本人复验并下结论 | 最终三次均识别为 **AI 辅助下的本人验证**，保留三个阶段的执行者和原文。原始等级均为 3，不计入独立推理轨道。 | **真实 DeepSeek Flash API** + 固定的模拟自然工作材料；准入记账为内存模拟，不连接数据库。 | [最终批次](real-ai-batch-003/results.json)、[摘要](real-ai-batch-003/summary.json)。 |
| 本人完成假设、对照、结论，AI 事后仅润色 | 三次均为 **独立推理，AI 仅事后措辞协助**；保留受限角色与先后顺序的原文。原始等级均为 4。 | 同上，真实 AI；这不是单任务证明整体能力达到某等级。 | 同上。 |
| 只说“我自己做了”，来源不明 | 三次均为 **待确认，无评分**；unknown 不被补成独立，不因格式处理而猜来源。 | 同上，真实 AI。 | 同上。 |
| 未改变材料重复评分，检查误报进步 | 每例三次的请求体哈希相同，材料、任务 ID、发生日保持不变；等级为 3/3/3、4/4/4、未知/未知/未知，没有相邻重评升档。两个有评分场景共 **6 次**生产纯函数重放，任务数不增加，来源重评不展示周涨；未知例没有评分重放。 | 原始评估来自真实 AI；历史种子任务和练习为明确的模拟数据。不是实际账号的长期增长验证。 | [固定清单](real-ai-batch-003/manifest.json)、[摘要](real-ai-batch-003/summary.json)、`ability-performance-change.test.ts`。 |
| 仅练习、来源更正或评分版本变化 | 周变化及趋势使用不含待验证练习贡献的表现历史；无新可比表现、来源更正 / 模型修订 / 范围变化时不显示周涨。练习贡献另列，聊天按同一摘要解释。旧快照缺表现专用历史时保持未知。 | 离线纯函数及摘要投影；未调用 AI 来判断是否“涨几分”。 | `ability-growth.test.ts`、`ability-performance-change.test.ts`。 |
| 实际 50、简单 50、候选 49.8、另一公式 49 | 简单方法误差 0，候选误差 0.2；虽然候选胜过另一公式的误差 1，仍 **不通过精度升级门槛**。 | 固定合成误差，不是真实用户或真实 AI。 | `ability-growth-within-user.test.ts`。 |
| 留出与选择规则 | 同批报告最近一次、近三次中位数、现有模型及候选的 MAE / RMSE / bias；只改留出答案时，选择的候选及训练误差不变。总均值赢但后半段输也不准入。 | 离线模拟历史，按发生日与可用时间前向重放；不是外部前瞻性验证。 | [规则与比较说明](baseline-admission.md)。 |
| HabitWalk 简单方法对照 | 31 人、652 条匹配留出评分；MAE：最近一次 **5.007714**、近三次中位数 **4.688898**、当前加权组件适配 **6.032079**。没有稳定胜过简单方法，**保留生产公式**。 | **真实公开离线研究数据**，非 AI 生成；连续 SRBAI 的研究适配，不等同完整 StepMark 进度公式或量表校准。 | [固定协议](habitwalk-protocol.json)、[聚合结果](habitwalk-results.json)、[来源及限制](baseline-admission.md)。 |

三个归属场景的完整模拟原文在最终批次 manifest 中。其预期结论只用于验收，不传给模型。每条已评分判断都核对本人贡献与原文；短引用只能从**同一句保存原文**补齐执行者，保留 `modelExcerpt` 和 `sourceSpan`，不能跨句借用“独立”标签。否定、委托、仅本人自称独立、AI 不只润色、AI 参与推理或可信辅助声明冲突均不因此变成独立证据。

新归属要求仅用于 `thinking / hypothesis_testing`。现有架构按整个能力区分评分协议，因此 thinking 使用独立 v3 轨道，旧轨道保留查看，新轨道证据不足时保持未知；未批量重评旧材料。表达、观察等其他能力保持原 v2 协议 ID 和已有分数。混合评估同时记录实际调用的提示 bundle 和每条能力 / 练习目标的评分协议，没有把不同来源混写到同一轨道。

## 真实 AI 执行与失败保留

总计实际发送 **27 次 API 请求**，三个批次各 9 次，全部使用现有 DeepSeek 后端，没有调用 Token Plan 或切换付费服务。两次更早的本地配置加载错误均发生在 manifest 和 API 发送之前，不计作 API 请求。

1. [批次 001](real-ai-batch-001/summary.json)：3/9 结论符合预期。模型把分工字段放在 JSON 顶层，两个明确归属场景被服务端拒收；没有把失败写成通过。其未接受的评分没有完成进度重放，摘要中的零误报不能作为该路径已通过的证据。
2. [批次 002](real-ai-batch-002/summary.json)：0/9 符合预期。字段位置已正确，但短引用省略紧邻的角色前缀而被过度拒收；诚实的 unknown 又被当作格式错误。9 份原始响应均保留，随后用当前完整生产评估入口离线重放，9/9 得到正确三类结论，原始等级未改。
3. [批次 003](real-ai-batch-003/summary.json)：源码 `55a9691` 上真实执行 **9/9 通过，9 次 HTTP 200**。三个批次的输入材料、ID、日期与预期规则一致；只修复接口字段说明和原文核验 / 待确认处理，没有按输出调分、改材料、放宽归属或改公式。

[独立核对记录](verification.json)验证最终批次的 9 个关键源码规范化哈希与该 Git 提交逐项一致，三个批次材料未改变，每例最终三次请求体一致。原始字节哈希另保留 Windows 工作副本的行尾；规范化哈希用于与 Git blob 对照。

同材料重评只观测评估波动，不把预测误差转换成能力进步的分数门槛。三次重复没有升档并不能证明总体稳定或准确；这里没有人工金标准、盲评样本、真实账号纵向数据或因果能力增长结论。

## 实际检查

| 实际执行命令 / 范围 | 结果 |
| --- | --- |
| Web：`node --import tsx --test --test-concurrency=1 test/habit-progress-result.test.ts test/habit-evidence-display.test.ts test/habit-estimate-evidence.test.ts test/conversational-growth.test.ts test/ability-assessment-protocol.test.ts test/hypothesis-attribution.test.ts test/ability-performance-change.test.ts test/ability-assessment-grounding.test.ts test/ability-growth-within-user.test.ts test/model-fit-queue.test.ts` | **86/86**，包含原始 AI 响应的 9 个离线重放子用例与外层测试；均为纯函数 / 内存 / 受控传输，非数据库集成测试。 |
| Web：`node --import tsx --test --test-concurrency=1 --test-name-pattern="^authorized habit context uses only the owner's fresh personal shadow state$" test/assistant-v371.test.ts` | **1/1**，修复 CI 发现的旧内存夹具缺项；只执行此纯用例，未连接数据库或运行该混合文件中的其他数据库用例。 |
| 根目录：`node --import tsx --test --test-concurrency=1 packages/core/test/ability-growth.test.ts packages/core/test/habit-progress.test.ts packages/core/test/habit-dynamics.test.ts packages/core/scripts/compare-habitwalk.test.mjs` | **42/42**，含最新 v6 连续性与加权组件一致性。 |
| 桌面：`node --test scripts/verify-desktop.test.mjs` | **12/12**，受控渲染，非原生窗口验收。 |
| 微信：`node --test scripts/verify-layout.test.mjs scripts/api-client.test.mjs` | **23/23**，结构与模拟请求，非微信实机。 |
| 根目录 `npm run typecheck` | core、contracts、Web 全部通过。 |
| `npm run test:boundaries --workspace @stepmark/web` | **5/5**，361 个模块无依赖环。 |
| `npm run build --workspace @stepmark/web` | 生产构建通过；没有启动带真实账号的服务。 |
| `node --import tsx scripts/acceptance-score-accuracy.ts --live --output=../../docs/validation/scoring-accuracy-round1/real-ai-batch-003`（apps/web） | 最终真实 API **9/9**。 |
| `git diff --check` / 分阶段发布扫描 | 通过；凭据和本地附件 / 私有运行资料未纳入提交。 |

本轮没有连接现有数据库、执行迁移、运行数据库专项测试或处理真实账号数据。习惯聚合 SQL 的新增投影未在本机数据库运行；本地页面验证止于共享读取链及受控客户端检查，未做浏览器 / 原生 / 输入法 / 微信实机验收。GitHub 自动工作流的最终结果由交付回复单独提供，不把历史 main 的绿灯当成本轮结果。

首次发布 `f39c61a` 的[自动 CI](https://github.com/konxing/StepMark/actions/runs/48255759624)为 591 项 / 590 通过 / 1 失败 / 0 跳过；桌面、镜像及真实 HTTP / Edge / 正常重启流程通过。唯一失败是 `assistant-v371.test.ts` 的旧内存夹具没有共享摘要读取所需的 `habit.findMany` 和聚合查询方法。后续仅补齐 owner / 未归档范围的习惯、空反思和计数模拟，保留原有归属、active/prior、stale 和模型版本断言，并核对完成 1 次 / 机会 1 次及自然证据未知；没有改生产代码或增加容错回退。上述纯用例实跑通过，真实 AI 对应的生产源码仍为 `55a9691`，未重复调用 API。

HabitWalk 来源、CC BY 4.0 许可、固定文件哈希、预先锁定规则与缺失 / 重复处理见[比较说明](baseline-admission.md)。公开的是聚合结果，原始参与者行只在内存处理；数据缺少完整提交时间，且 SRBAI 与 StepMark 单项启动自评不同，不能据此宣称生产评分已经校准。
