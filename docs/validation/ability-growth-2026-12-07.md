# StepMark 能力成长核心升级验收

实现基线为 `main@563554b`。模型为 `ability-growth-index-v1`，依据为 `engineering_prior`，校准状态为 `false`。

## 正常使用

用户在授权记录成长证据的对话中提供自己的分析、作品、改稿、反馈或真实结果时，系统保留原行动，并在材料满足对应量规时保存带来源版本的独立评价。评价暂不可用时，聊天仍可保存原始事实。习惯可以直接关联到现有任务中的练习目标，首次出分无需答题。

一个可比范围至少需要三项独立任务、两个表现日，以及一项可直接复查的材料才公开分数。辅助方式、难度、量规和任务范围分别保留。部分覆盖时显示具体子项，全部必需子项满足条件后才显示综合分。90 天没有可用新表现时保留上次估计，标记过时并停止向该范围新增练习预测。

代码按发生日消化表现证据，再为相关练习分配预测。每项能力每天合计最多 0.25 分，所有范围的待验证余额合计最多 1.00 分。真实表现可以上调或下调估计，并会重新加权待验证余额。来源更正、删除、关联变动都由现有 worker 回放并提交版本隔离的快照。三个客户端通过同一接口读取；保留首页隐藏选项并可选择展示项。

## 关键改动位置

| 模块 | 文件 |
| --- | --- |
| 十项量规与计分 | `packages/core/src/ability-catalog.ts`、`ability-growth-input.ts`、`ability-growth.ts`、`ability-evidence.ts`、`registry.ts` |
| 自然材料与练习 | `apps/web/src/server/ability-assessment.ts`、`work-evidence-{proposal,store,context}.ts`、`assistant-{growth-application,provider,execute,personal-context}.ts`、`habit-training-evidence.ts`、`ability-coaching*.ts`，以及聊天、证据、习惯训练、观察更正和账户导出接口 |
| 数据与后台 | `apps/web/prisma/schema.prisma`、迁移 `20261207120000_ability_growth_core`、`apps/web/src/server/ability-growth-{date,input,enqueue,snapshot,state,summary}.ts`、`quant-models.ts`、`model-engines.ts`、`model-fit-queue.ts`、`apps/web/scripts/run-model-fit-jobs.ts` |
| 调用与界面 | `/api/v1/measurement-evidence`、Web `apps/web/src/app/dashboard` 能力和习惯面板、Windows `apps/desktop/ui` 及本地偏好存储、小程序 `apps/wechat-miniapp/lib/ability-display.js`、`pages/abilities` 和首页 |
| 核验与研究 | `apps/web/src/server/research/ability-growth-within-user.ts`、现有研究证据协议与 Rust 消费端、`packages/core/test/ability-growth.test.ts` 和现有队列、注册、客户端显示检查 |

## 软件核对

- Core、Contracts、Web 类型检查、Web 生产构建和模块边界检查通过。新旧能力核心检查共 14 项通过，覆盖去重、能力级上限、断续使用、连续估计、真实表现修正和不同范围隔离。现有 worker 和模型注册检查共 38 项通过。同人比较的补记泄漏与留后窗口检查通过。
- Windows 上对隔离的 PostgreSQL 应用了全量迁移和种子。使用合成中文材料走通派生保存、实际队列 worker 和查询投影，核对冷启动、两项材料仍无分、部分覆盖、完整综合分、过时保留、练习增量 `0.025`、删源重放和另一账户隔离。演练脚本只用于本地核对。
- Web 组件在 390 px 浏览器视口核对了空值、子项、综合分、过时和更正状态。桌面工作台通过模拟 Tauri 响应核对分数及隐藏开关，并通过 Windows Rust 编译检查。小程序通过 WXML、格式化和账户状态检查。仍需正式客户端同账号联调和微信真机验证。

## 模型资料与适用限制

同人比较复用正式指数的 TypeScript 回放函数和现有验证记录。它使用单一可比范围的日级表现标签，与旧日中位数和禁用练习预测的连续模型比较。输入必须早于预测截点，候选参数选择只能使用当时已经得到的训练标签。比较要求至少 24 个合格目标、56 天跨度，保留末尾至少 8 个日级目标，并记录误差、偏向和候选决策。已经用于留后的日期不会进入下一轮的留后选择。当前比较基于仍有效的来源版本，属于回顾性计算。若发现改善，个人系数保存为候选。生产版本使用工程初值，直到有正式采用记录。

本轮实证资料中没有可用于外部核验的中文作品样本、独立人工参照、评级分歧或成组后续表现。软件演练中的材料均为合成数据，无法用来判断评分准确性或习惯预测是否有益。预测准确性和校准程度需要可核验的事前预测与成组独立结算。现有习惯档案里的预测结算为自报，继续保留其概率及误差指标，两项统计量规仍为空。旧 GRM 的校准限制与研究模型的采用限制保持原有语义。

## 运行与回退

Windows 部署使用现有流程应用 Prisma 迁移并运行现有 `fit:jobs` worker。迁移将已有可用旧量规的账户放入待处理队列，遵循已有容量限制。旧等级和模型快照与新版本分开保留。若需要切回旧版结果，回退到上一个 Web 和客户端发行包，保留已应用的增量迁移和证据行。修复后由新版本按来源重放。
