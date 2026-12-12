# 聊天目标续报和更正核验

2026-12-12，Windows。开工时本地和远端 main 均为 `7a13712a735c18c37ebccc6ec5b7565a8bd4364b`。Codex 会话为 `gpt-6.3-astra`，推理强度 `ultra`。沿用[上轮的模块地图和前端宽窄屏对照](CHAT_ACCOUNT_2026-12-12.md)。本次调整三端共用的服务端和 Edge 验收步骤，保留界面布局、线上模型、评分公式和线程设置。

## 一个目标的四轮对话

| 用户原话 | 实际核验的行为 |
| --- | --- |
| 帮我添加目标：读完认知科学 | 关闭目标授权时不写入。开启后按原话建立一个目标，后台返回保存结果。 |
| 今天又读了20页。 | 无需手选目标。结合本人上一轮的原话与已提交回执核对活动和单位。重放相同请求，仍只有一条进展。 |
| 更正上一条，其实是12页。 | 上一轮尚未完成时，后台先等对应任务。确认后，保留旧值、原话和发生日，替代记录指向原记录，只有 12 页有效。 |
| 进度呢？ | 前台可读取最近一次新增 12 页。这个目标没有设置总页数，累计量和百分比为空。后台不能借此写入，也不能再返回无关习惯的进度。 |

回放运行了实际的分析、服务端授权、写入和回执代码。外部模型响应由本地桩提供，数据保存在内存中。最后一轮核对了前台数据投影和后台处理，没有测真实模型如何措辞。

## 复现、改动与边界

| 模块 | 原因和改动 | 回归 |
| --- | --- | --- |
| Edge 工作台 | [上次失败的任务](https://github.com/konxing/StepMark/actions/runs/48938045637/job/150516040477) 在保留听写草稿时切换目标，发送了旧草稿，导致后续研究等待超时。`85a1a77` 先断言草稿受到保护，再清空和重新选择目标。 | 本地 Edge 158.0.4370.61、实际 React 组件、模拟网络。重现旧请求缺失目标，修正后只发一次，消息、本人、目标和授权匹配。保留原有超时与结果断言。 |
| 数量和原话 | `6e38e24` 在 `goals/grounding.ts` 与 `assistant-goal-command.ts` 核对更正前后数值、原单位、累计或新增、否定词及分句前的发生日。`738d3d8` 在 `goals/actions.ts` 和 `assistant-execute.ts` 从已保存记录生成回执。 | `assistant-goal-correction.test.ts` 覆盖截短“累计读了”、分与分钟、否定、跨日重复及更正后重算。 |
| 上一轮归属与并发 | `95c6ea1` 在 `assistant-account-context.ts`、`assistant-analysis.ts` 和对话任务中核对用户、原话、请求、目标和有效证据。上一轮的助手提问不能单独授权更正。 | `assistant-account-flow.test.ts`、`assistant-account-context.test.ts` 和 `assistant-conversation-dependency.test.ts` 覆盖多动作、错误引用、旧证据、未完成任务以及终态。 |
| 省略目标的续报 | `486b684` 只为紧接已核对回执、带“又”或“继续”的明确数量句补全对象。此前去掉“这个目标”就失去目标范围。 | 两个可能的阅读目标、单位变化、候选范围不完整时不自动选择。跨账号、未来计划、第三人和拒绝记录均不自动接续。 |

## 本地检查

在隔离的源码副本中运行，逐一核对本次 16 个代码和测试文件的 SHA-256。以下各组共 628 项测试通过。定向回放已包含在内。

| 命令 | 结果 |
| --- | --- |
| `npm.cmd run typecheck`、`npm.cmd run build` | 通过，Next 生成 45/45 个静态页面。另用临时 TypeScript 配置核对四个新增或变动的测试文件。 |
| `npm.cmd test` | 共享核心 340 项 |
| `node --test apps/desktop/scripts/verify-desktop.test.mjs apps/wechat-miniapp/scripts/*.test.mjs` | 桌面和微信脚本 46 项 |
| `cargo build --locked --manifest-path apps/desktop/src-tauri/Cargo.toml --features custom-protocol`、同参数 `cargo test` | Windows 桌面开发构建通过，10 项测试通过 |
| `node --check deploy/windows/test-fixtures/edge-assistant-journey.mjs` | 通过。临时本地脚本 `node replay-edge-goals.cjs after` 另行回放了从听写到发出目标请求的步骤。 |
| 以下 Web 三组，工作目录为 `apps/web` | 204、5、23 项通过 |

```powershell
$tests="ability-task-coverage assistant-account-context assistant-completion assistant-context assistant-conversation-dependency assistant-follow-up-gate assistant-goal-command assistant-goal-flow assistant-habit-replay assistant-message-state assistant-provider-context assistant-reflection-context conversation-protocol goal-contracts goal-service habit-execution-calendar habit-evidence-display habit-progress-result ai-text-stream conversational-growth work-quote-boundaries habit-estimate-evidence assistant-async-research assistant-decision habit-prediction-diagnostics habit-growth-panel habit-source-policy assistant-account-flow assistant-goal-correction".Split(" ") |ForEach-Object {"test/$_.test.ts"}
node --import tsx --test --test-concurrency=1 @tests
node --import tsx --test --test-name-pattern='^(a long explanation|catalog repair|an explicit refusal|personal context prefers|authorized habit context uses only)' test/assistant-v371.test.ts
node --test test/assistant-multi-client-compat.test.mjs test/goal*.test.mjs test/module-boundaries.test.mjs test/habit-model-fit-route.test.mjs test/habit-ability-route.test.mjs
```

本地未运行数据库专项、迁移、种子、真实 AI 调用或 16 次盲评。未验证真实账户持久化、原生中文输入法、微信真机和安装后运行。合成反例只验证服务端规则，无法据此估计真实对话的识别准确率。
