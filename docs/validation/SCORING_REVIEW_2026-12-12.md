# StepMark 评分与习惯管理复核 · 2026-12-12

接续 [工作台与证据链核验](WORKBENCH_AUDIT_2026-12-12.md) 的模块地图。会话记录的 Codex 模型为 `gpt-6.3-astra`（xhigh）。本轮起点为本地与 GitHub main 的 `ee488be1e4e647b6962332db561bc04c6997985e`。保留未跟踪文件，在没有项目本地配置和用户数据的隔离副本运行 JS 检查。未更换产品模型、评分公式、拟合引擎或线程默认值。

## 模块和已复现的边界

下表中的 server 和 dashboard 分别位于 `apps/web/src/server` 和 `apps/web/src/app/dashboard`。测试分组和完整命令见下文。

| 模块 | 结果、交叉检查与反例 | 位置和提交 | 已验 | 仍缺 |
|---|---|---|---|---|
| AI 工作台、目标 | 已有修复。合成组合输入和重复按键没有提交，Shift+Enter 换行，第二轮带上首轮引用，网络失败后保留草稿，重试沿用同一请求。目标阶段、分页、进度计算沿用既有实现 | apps/desktop/ui/app.js、dashboard/assistant-chat-panel.tsx、server/goals | 浏览器、三端交互测试和目标回归 | Windows 真实中文输入法、微信真机和线上多端同步 |
| 成长证据与行为 | 本次修复。仅改发生日期时旧逻辑把时段写成空字符串，评分读回报错。现在整日记录写 null，兼容原空值。能力复核写回后仍保留原话、日期更正和同次事件别名，拒绝过期版本 | server/assistant-habit-actions.ts、habit-dynamics.ts、habit-training-evidence.ts、ability-assessment.ts · c676848、241e917 | 内存事务、同次重述、授权、补充感受和跨日更正回放 | 真实持久化未测，已被旧版本覆盖且无原始副本的内容无法凭空还原 |
| AI 评分材料 | 本次修复。「我今天独立完成了这项任务」没有具体表现。截去“没有”再引用“使用 AI 辅助”或“借助了工具”不能成立。拒绝把计划、代做认成本人表现，保留有依据的 0 分 | server/work-evidence.ts、work-evidence-proposal.ts、ability-assessment.ts · 8eb6472、e3f79a0 | 模拟返回值、9 条已存模型响应离线回放、假设归属和事前预测反例 | 只影响新处理的材料。未联网盲评，不推断真实提取准确率 |
| 能力评分和预测 | 本次修复。显式选择材料不足的专项时不借用其他专项的分数或周趋势。默认显示某专项时，其他专项单条证据不再把任务数从 3 增至 4。不同评分协议不共享每日练习上限，旧混合快照进入已有重算队列。同一预测事件的冲突概率不能靠调整输入顺序通过校准。已有同题型比较回归保持 −25 和 +25 | packages/core/src/ability-growth*.ts、server/ability-growth-{summary,state,snapshot}.ts · b7b0f6e、1adb452 | 核心、Web、时间留出 | 持久化队列重算尚未在独立实例验收，真实预测误差未知 |
| 习惯稳定性 | 本次修复。动态状态使用最近 12 个本地评分日计算水平，另按持续证据判断跨度是否达到 14 天。连续自评可进入维持阶段，孤立旧评分不能补足近期证据。执行分母仍排除未触发与未知，执行与自然启动分别呈现 | packages/core/src/habit-{rating-support,dynamics,progress}.ts · cf6f020 | 30 天连续、长间隔、夏令时、同日去重、8/9 次实际机会 | 没有真实纵向数据验证形成概率 |
| 习惯管理与回执 | 本次修复。Windows、Web 可搜名称、触发和行动。服务端将到期、证据过旧或已有完成但没有启动反馈的习惯列为待反馈。Web 区分写入回执与刷新结果，旧响应不再覆盖新结果。复查、目标读取失败不阻止习惯列表显示 | apps/desktop/ui/account.js、server/habit-growth-summary.ts、dashboard/{dashboard-client,habit-growth-panel}.tsx · 7b26548、93c344f、e00be65 | 受控异步请求、Chrome 旧值 12 晚到不再覆盖 84、搜索和清空 | 真实跨设备并发 |
| 三端能力展示 | 本次修复。服务端返回任务条件、所用任务数和天数，按需分列任务表现与待验证练习预测。三端均标明专项。研究区布局的旧测试误读 JSX 回调并忽略折叠区，已修正测试 | packages/contracts/src/ability-growth.ts、apps/desktop/ui/ability-summary.js、dashboard/ability-summary.tsx、measurement-evidence-panel.tsx、apps/wechat-miniapp/lib/ability-display.js · 661ce12、fe8b898 | Chrome、微信逻辑与模板检查 | 微信真机及 Windows 实际字体缩放 |
| Worker 和原生进程 | 本次修复。异步准备计入超时，取消后不再启动计算。并发批次一条执行路径异常时取消并等待其他任务收尾，再释放共享资源 | server/model-fit/{attempt,scheduler}.ts · 3742b24 | 模拟队列、Windows 进程树退出、线程与内存限制、真实 C17 和 Rust 重定位运行、Tauri 构建 | 未做长期生产负载测试或安装包复装。Linux 本轮暂缓 |

## 同一时间窗口的预测对照

`6e84205` 在 `apps/web/test/ability-growth-within-user.test.ts` 中增加四组可复现的合成序列。每组 100 天，最后 8 天逐日留出（2026-04-03 至 04-10）。每天只能利用此前已可用的历史。能力模型按现有可用时间与协议筛选，保留 57 个目标日，候选练习增益仅由训练段选择。习惯预测沿用核心测试参数，按前一日末预测次日等级。两项输入分别构造，习惯等级未进入能力得分。每种方法每组覆盖 8/8 天，各任务合计 32/32 个合成目标。

表中为平均绝对误差，越小越好。能力按 0–100 分，习惯按 0–4 级。习惯列衡量次日预测，不可据此解读养成百分比。

| 合成等级序列 | 能力上次 | 能力近三次中位数 | 能力现有模型 | 能力候选 | 习惯上次 | 习惯近三次中位数 | 习惯状态空间 |
|---|---:|---:|---:|---:|---:|---:|---:|
| 始终为 2 | 0 | 0 | 1.000 | 0 | 0 | 0 | 0.000 |
| 留出段从 2 跳到 4 | 6.250 | 12.500 | 42.610 | 43.609 | 0.250 | 0.500 | 1.508 |
| 1 和 3 交替 | 50.000 | 50.000 | 25.503 | 25.503 | 2.000 | 2.000 | 1.047 |
| 仅第 96 天从 2 降到 0 | 12.500 | 6.250 | 7.180 | 7.180 | 0.500 | 0.250 | 0.314 |

突然持续变化时两种现有模型都跟得慢，高低交替时平滑估计的误差更小。四组能力候选均未通过既有采用标准。没有更换公式、调整默认权重或把预测误差当作成长阈值。这些极端序列用于发现边界，不能估计真实用户群的准确率。

另跑两套离线材料。常规集含作品 20、习惯 14、指令 15 例，简单规则均与标注一致。挑战集三类各 10 例，简单规则分别完全匹配 6、4、5 例。作品固定提取结果经服务端校验后两套均符合预期。简单规则仅供比较，两套真实 AI 调用共 0 次。未做两套配置各两次的 16 次盲评，重复波动、拒评分支比例和真实模型档位差异均未验证。

## 实际验证

Windows 下运行，TypeScript、Next 和 Node 测试使用同版本隔离副本与锁定依赖。汇总按最终用例去重。未执行数据库专项测试、迁移或种子，未读取生产配置、密钥和真实用户材料。GitHub push 触发的既有工作流另计。

| 命令 | 结果 |
|---|---|
| `npm.cmd run typecheck`、`npm.cmd run build` | 核心、契约、Web 类型检查通过。Next 生产构建生成 45/45 个静态页面 |
| `npm.cmd test` | 293 项通过 |
| `node --test apps/desktop/scripts/verify-desktop.test.mjs apps/wechat-miniapp/scripts/*.test.mjs` | 44 项通过 |
| 在 apps/web 执行 `node --test test/assistant-multi-client-compat.test.mjs test/goal*.test.mjs test/module-boundaries.test.mjs test/habit-model-fit-route.test.mjs test/habit-ability-route.test.mjs` | 23 项通过 |
| 下方 38 个 Web 测试文件 | 288 项通过，0 跳过。额外对 5 个测试文件单独做严格类型检查，修正测试夹具类型后重跑相关 20 项通过 |
| `cargo build --locked --manifest-path apps/desktop/src-tauri/Cargo.toml --features custom-protocol` 及同参数 `cargo test` | Windows 构建成功，10 项通过 |
| `npm.cmd run evaluate:measurement --workspace @stepmark/web` 以及追加 `-- --suite challenge` | 均以 offline_fixtures 完成 |
| 临时 Chrome 回放 `node score-shots.cjs before test`、`node score-shots.cjs after test`、`node shots.cjs scoring test` | 各 4 种视口通过。脚本仅用于隔离验收。真实 React 和桌面静态文件，网络和 Tauri 桥接为合成响应 |

以下 PowerShell 命令从 apps/web 运行。原生测试使用已验证的 Windows 资源宿主和 SHA256、C17 清单及 Rust 二进制和 SHA256，变量名称见[上轮验收](WORKBENCH_AUDIT_2026-12-12.md)。

```powershell
$tests = "ability-assessment-grounding ability-assessment-protocol ability-growth-within-user ability-performance-change ai-text-stream assistant-completion assistant-context assistant-conversation-dependency assistant-follow-up-gate assistant-goal-command assistant-goal-flow assistant-habit-replay assistant-message-state assistant-provider-context assistant-reflection-context conversation-protocol goal-contracts goal-service habit-execution-calendar habit-evidence-display habit-progress-result hypothesis-attribution model-fit-worker-config native-process prediction-record runtime-paths v366-product-evidence work-quote-boundaries forecast-integrity model-fit-queue conversational-growth habit-estimate-evidence habit-annotation-grounding habit-ai dashboard-habits-async habit-growth-panel habit-evidence-coverage habit-prediction-diagnostics".Split(" ") | ForEach-Object { "test/$_.test.ts" }
node --import tsx --test --test-concurrency=1 @tests
```

## 前后对照

合成账户、固定返回值，同一组数据对照 `ee488be`。检查了页面横向溢出、展开态四张能力卡、三个快捷操作、发送按钮、详情跳转、触发词与最小行动搜索、空结果和清除筛选。桌面截图为 Chrome 载入桌面界面，不能代替原生输入法验收。上次 WebView2 的组合输入注入记录见上轮核验。

| 视口 | 能力概览 | 习惯列表 | 待反馈 | 能力详情 |
|---|---|---|---|---|
| 桌面 1440 × 900 | [改前](../screenshots/scoring-2026-12-12/desktop-1440-before-ability.png) / [改后](../screenshots/scoring-2026-12-12/desktop-1440-after-ability.png) | [改前](../screenshots/scoring-2026-12-12/desktop-1440-before-habits.png) / [改后](../screenshots/scoring-2026-12-12/desktop-1440-after-habits.png) | [待反馈筛选](../screenshots/scoring-2026-12-12/desktop-1440-after-feedback.png) | 从桌面打开网页版 |
| 桌面 820 × 560 | [改前](../screenshots/scoring-2026-12-12/desktop-820-before-ability.png) / [改后](../screenshots/scoring-2026-12-12/desktop-820-after-ability.png) | [改前](../screenshots/scoring-2026-12-12/desktop-820-before-habits.png) / [改后](../screenshots/scoring-2026-12-12/desktop-820-after-habits.png) | [待反馈筛选](../screenshots/scoring-2026-12-12/desktop-820-after-feedback.png) | 从桌面打开网页版 |
| Web 1440 × 900 | [改前](../screenshots/scoring-2026-12-12/web-1440-before-ability.png) / [改后](../screenshots/scoring-2026-12-12/web-1440-after-ability.png) | [改前](../screenshots/scoring-2026-12-12/web-1440-before-habits.png) / [改后](../screenshots/scoring-2026-12-12/web-1440-after-habits.png) | [待反馈筛选](../screenshots/scoring-2026-12-12/web-1440-after-feedback.png) | [改前](../screenshots/scoring-2026-12-12/web-1440-before-detail.png) / [改后](../screenshots/scoring-2026-12-12/web-1440-after-detail.png) |
| Web 390 × 780 | [改前](../screenshots/scoring-2026-12-12/web-390-before-ability.png) / [改后](../screenshots/scoring-2026-12-12/web-390-after-ability.png) | [改前](../screenshots/scoring-2026-12-12/web-390-before-habits.png) / [改后](../screenshots/scoring-2026-12-12/web-390-after-habits.png) | [待反馈筛选](../screenshots/scoring-2026-12-12/web-390-after-feedback.png) | [改前](../screenshots/scoring-2026-12-12/web-390-before-detail.png) / [改后](../screenshots/scoring-2026-12-12/web-390-after-detail.png) |
