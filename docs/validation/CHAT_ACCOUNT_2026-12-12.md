# 聊天读取与写入当前账户的核验

2026-12-12 在 Windows 上接续 [工作台核验](WORKBENCH_AUDIT_2026-12-12.md) 和[评分复核](SCORING_REVIEW_2026-12-12.md)。开工时本地与远端 main 均为 `28d52593e3ea0ff1f88639a1f8898141b5ee5abd`。Codex 会话元数据为 `gpt-6.3-astra`，推理强度 `ultra`。StepMark 线上模型配置、评分公式、线程默认值保持原样。

## 一次请求经过哪些模块

| 模块 | 入口与依赖 | 核对结果 | 测试 |
| --- | --- | --- | --- |
| 三端发送 | `apps/desktop/ui`、`apps/web/src/app/dashboard`、`apps/wechat-miniapp/pages/index` → `/api/v1/assistant` | 本次修复。桌面目标在工作台内讨论，Web 和微信保护原草稿。显示所选目标，可取消。重试保持原请求 | `verify-desktop.test.mjs`、`assistant-message-state.test.ts`、`verify-layout.test.mjs` |
| 身份、授权和对话 | `apps/web/src/app/api/v1/assistant/route.ts` → `assistant-request.ts`、`assistant-conversation.ts`、`assistant-conversation-history.ts` | 已有登录身份和请求指纹核对。本次将前台与后台目标范围统一，关闭目标权限时排除历史回执中的目标事实 | `conversation-protocol.test.ts`、`assistant-multi-client-compat.test.mjs` |
| 当前账户上下文 | `apps/web/src/server/assistant-account-context.ts` → `goals/queries.ts`、`assistant-personal-context.ts` | 本次修复。先查本人可用目标再限制数量。概览包含数量、百分比、期限、阶段与下一步，具体目标可附相关困难。前台投影排除目标和证据编号。所选目标缺失、冲突或查询失败时阻止目标写入 | `assistant-account-context.test.ts` |
| 习惯与能力 | `habit-service.ts` → `habit-progress-result.ts`、`habit-growth-summary.ts`，能力复用 `ability-growth-summary.ts` | 本次修复。按发生日区分当天与累计。只有已确认完成和明确漏做进入机会分母。能力概览保留专项与总体、陈旧与未评估。长期摘要须单独开启，和练习候选合计上限 4096 UTF-8 字节 | `habit-execution-calendar.test.ts`、`habit-progress-result.test.ts`、`ability-task-coverage.test.ts` |
| 提取与执行 | `assistant-analysis.ts` → `assistant-provider.ts`、`assistant-command.ts`、`assistant-goal-command.ts`、`assistant-execute.ts` | 本次修复。当前原话授权写入，明确采纳上一轮唯一目标时只取展示过的名称。选中目标只帮助确定进展指向。变更计划保留草案确认。关闭成长证据记录时不向提取模型提供习惯事件原话 | `assistant-goal-command.test.ts`、`assistant-account-flow.test.ts`、`assistant-goal-flow.test.ts` |
| 关联、回执与重放 | `assistant-habit-actions.ts`、`assistant-conversation-jobs.ts`、`assistant-advice.ts` | 本次修复。习惯方案与独立操作要建同一目标时仅建一次，已有目标的下一步得到保留。回执区分新建、关联、进展重放、未执行及原因 | `conversational-growth.test.ts`、`ai-text-stream.test.ts` |

## 关键反例

- 普通问句“我的目标进度如何，今天先做什么？”在基线只能获得名称，修复后能区分已完成 0 页、总量 240 页和下一步“阅读第二章”。本人的第 14 个匹配目标也能查到，其他账户的目标不进入结果。单次传送最多 12 项，按名称检索先检查最近 51 项，更早的目标可用选中编号或带引号的完整标题定位。
- “帮我添加目标：读完认知科学”在模型遗漏目标动作时仍可按明确原话建档。仅讨论、拒绝、同时提出多个备选或指代不清时不自动建档。没有给出的日期和数量保持空缺。开启目标授权和关闭成长证据记录是两个独立状态。
- 模拟提供商通过真实 JSON 适配层接收本账户的目标。选中该目标后报告“我今天又读了20页”，相同请求再次进入分析仍只保留一条原话与同一进展回执。另一组带总量的内存样例核对从最近一次已提交回执定位“这个目标”，写入后从概览读回 20 页。未选中、上一轮无法核对且原话无法确定对象时不猜。
- 建习惯并关联同名目标曾触发 `GOAL_ALREADY_EXISTS`，修复后只保存一个目标和一条关联，保留明确给出的数量和期限。用户拒绝关联时不能通过独立创建动作补写。
- “晨间散步今天完成了吗？”曾只返回累计 8/9。修复后当天 1/1 和累计 8/9 分开呈现。未报告的习惯不能算漏做。概览按批次读取，超过预算标明有省略。
- 能力概览在合成样例中保留 10 类状态，表达专项 75 分仍保留总体分空缺。不同任务条件能否比较继续由原评分核心判断。
- 模型分段输出“已为你添加了目标”等已复现的误报句会被过滤。自然语言过滤无法覆盖所有说法，判断保存结果以服务端回执为准。

## 实际执行

使用同版本隔离副本和锁定依赖。提交前逐文件比对 47 个代码与测试文件的哈希。下列测试按最终一次执行去重共 619 项。

| 位置 | 命令 | 结果 |
| --- | --- | --- |
| 根目录 | `npm.cmd run typecheck` 和 `npm.cmd run build` | Core、Contracts、Web 通过，生产构建 45/45 |
| 根目录 | `npm.cmd test` | 共享核心 340 项通过 |
| 根目录 | `node --test apps/desktop/scripts/verify-desktop.test.mjs apps/wechat-miniapp/scripts/*.test.mjs` | 桌面与微信共 46 项通过 |
| 根目录 | `cargo build --locked --manifest-path apps/desktop/src-tauri/Cargo.toml --features custom-protocol` 和同参数 `cargo test` | Windows 开发构建成功，Rust 10 项通过 |
| `apps/web` | 下列 28 个文件的定向测试 | 195 项通过 |
| `apps/web` | `node --import tsx --test --test-name-pattern='^(a long explanation\|catalog repair\|an explicit refusal\|personal context prefers\|authorized habit context uses only)' test/assistant-v371.test.ts` | 限内存用例，5 项通过 |
| `apps/web` | `node --test test/assistant-multi-client-compat.test.mjs test/goal*.test.mjs test/module-boundaries.test.mjs test/habit-model-fit-route.test.mjs test/habit-ability-route.test.mjs` | 23 项通过 |
| `apps/web` | `../../node_modules/.bin/tsc.cmd -p tsconfig.ai-tests.json` | 额外检查 11 个变更过的 TS 测试文件，临时配置继承 Web 配置并关闭增量编译，已通过 |

```powershell
$tests="ability-task-coverage assistant-account-context assistant-completion assistant-context assistant-conversation-dependency assistant-follow-up-gate assistant-goal-command assistant-goal-flow assistant-habit-replay assistant-message-state assistant-provider-context assistant-reflection-context conversation-protocol goal-contracts goal-service habit-execution-calendar habit-evidence-display habit-progress-result ai-text-stream conversational-growth work-quote-boundaries habit-estimate-evidence assistant-async-research assistant-decision habit-prediction-diagnostics habit-growth-panel habit-source-policy assistant-account-flow".Split(" ") | ForEach-Object {"test/$_.test.ts"}
node --import tsx --test --test-concurrency=1 @tests
```

## 同一组合成数据的界面对照

在隔离目录用临时脚本 `node ai-shots.cjs` 和 Chrome 158.0.8127.109 验证。共 8 个版本与窗口组合，包含入口、输入、取消、未发草稿保护、模拟断网、原请求重试及成功后清除本次目标。没有自动发出消息，按钮可达，未见横向溢出。Web 另核对带目标链接进入时有无旧草稿两种情况。

| 视口 | 入口改前 | 入口改后 | 输入改前 | 输入改后 |
| --- | --- | --- | --- | --- |
| 桌面 1440×900 | [目标页](chat-account-2026-12-12/ai-desktop-1440-before-entry.png) | [目标页](chat-account-2026-12-12/ai-desktop-1440-after-entry.png) | [对话](chat-account-2026-12-12/ai-desktop-1440-before-chat.png) | [对话](chat-account-2026-12-12/ai-desktop-1440-after-chat.png) |
| 桌面 820×560 | [目标页](chat-account-2026-12-12/ai-desktop-820-before-entry.png) | [目标页](chat-account-2026-12-12/ai-desktop-820-after-entry.png) | [对话](chat-account-2026-12-12/ai-desktop-820-before-chat.png) | [对话](chat-account-2026-12-12/ai-desktop-820-after-chat.png) |
| Web 1440×900 | [目标页](chat-account-2026-12-12/ai-web-1440-before-entry.png) | [目标页](chat-account-2026-12-12/ai-web-1440-after-entry.png) | [对话](chat-account-2026-12-12/ai-web-1440-before-chat.png) | [对话](chat-account-2026-12-12/ai-web-1440-after-chat.png) |
| Web 390×780 | [目标页](chat-account-2026-12-12/ai-web-390-before-entry.png) | [目标页](chat-account-2026-12-12/ai-web-390-after-entry.png) | [对话](chat-account-2026-12-12/ai-web-390-before-chat.png) | [对话](chat-account-2026-12-12/ai-web-390-after-chat.png) |

旧桌面“在网页与 AI 讨论”只能请求打开外页，改前对话图为返回原工作台后输入相同文字。桌面使用静态界面与模拟 Tauri 接口，Web 使用实际 React 组件及模拟响应。微信用页面逻辑测试。真实 Windows 中文输入法、微信真机、真实 AI 提供商、安装包运行和数据库持久化未在本轮验证。没有使用真实用户数据和凭证，没有执行数据库专项测试、迁移或种子。没有运行 16 次真实模型盲评，不推断真实模型准确率。
