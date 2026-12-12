# 聊天里的成长画像与鼓励贴纸

2026-12-12，Windows。起点为 StepMark main 的 `148485a80f42297d3cc2f1442375220c9c049fce`。本次 Codex 会话记录为 `gpt-6.3-astra`，推理强度 `ultra`。产品的模型、评分公式、并发配置和数据库结构均保持原样。

## 怎么用

1. 打开 AI 对话的「管理授权」，开启「长期成长摘要」。在指导方式中选择默认、先说结论、分步建议或提问引导。选项保存在本机当前账号下，当轮的明确要求优先。
2. 点「看看我的成长画像」，可以编辑问题再发送。也可以直接问「你对我了解多少？」。单独查询会保留对话，不发起成长记录分析。消息同时报告进展时，仍走正常的核对流程。
3. 允许记录并明确报告完成后，等待保存回执。习惯完成默认击掌，明确表达开心用星星眼，提到坚持或克服困难用加油，目标从其他状态转为完成时用奖杯。贴纸默认显示。关闭「鼓励贴纸」会在本机同时隐藏新旧贴纸，文字回执和原记录保留。

## 从 AI Web Chat 借鉴了什么

核对了 [ai-chat-web 的 main 快照](https://github.com/konxing/ai-chat-web/tree/47980b71d3d1c72461955fca74de26285b9cd25e)。

- [画像候选](https://github.com/konxing/ai-chat-web/blob/47980b71d3d1c72461955fca74de26285b9cd25e/src/lib/cognitive/profile-candidates.ts)与[相关信息选择](https://github.com/konxing/ai-chat-web/blob/47980b71d3d1c72461955fca74de26285b9cd25e/src/lib/cognitive/profile-selection.ts)分开处理。StepMark 只采用用户明确选择的指导偏好，按需从当前账号记录整理成长画像。不会把聊天中的猜测存成人格档案，也不会复制另一个项目的用户资料。
- [贴纸回复](https://github.com/konxing/ai-chat-web/blob/47980b71d3d1c72461955fca74de26285b9cd25e/src/lib/sticker-reply.ts)和正文分开。StepMark 由写入端生成回执中的贴纸标识，三端只显示对应的四张本地 WebP。图片和许可见[素材说明](../../../apps/web/public/stickers/ATTRIBUTION.txt)。模型回复中的图片链接或文字不能触发这条路径。

## 数据与边界

| 链路 | 核对结果 |
| --- | --- |
| 聊天请求 → 目标 → 个人摘要 | 授权后，当前阶段和下一步沿用目标上下文。个人摘要沿用 4096 字节上限，交替纳入习惯和有有效分数的能力。超限会标记省略。画像查询不额外检索自主实践原文。 |
| 执行与启动 | 合成样本为 8 次完成、9 次已知机会、0 天直接启动自评。执行率不能说明已经自然启动。 |
| 能力 | 专项 75 分且整体无分时保留专项范围。修复更新失败后画像仍可能采用旧分数的问题。正在重算、更新失败或过期的分数不进入本次画像。缺证据不会补零。 |
| 完成 → 回执 → 历史 | 新完成可以与感受同次保存。补感受、重述、更正、未遇到触发条件、明确漏做或重复变更目标状态均不新增贴纸。历史读回使用保存的标识。后续更正不会重写原对话。 |
| 开关与重试 | 贴纸开关不发给模型，指导方式不进入后台证据提取。授权撤回或原请求携带的偏好已变化时，只核对原回执。修复从另一个标签页关闭贴纸会同时清掉待确认计划的问题。 |

画像按本轮问题和权限整理。它无法证明用户的性格、心理状态或能力迁移。贴纸按有限的原话线索选择，显式拒绝及常见难过表述会抑制贴纸，无法理解所有语境。用户可直接关闭。此功能不增加一次独立的模型调用。

## 界面对照

Edge 158.0.4370.61 使用合成账号与固定回执，Web 走异步轮询，桌面页面使用模拟的 Tauri 接口回放历史。真实前端代码分别取自基线及本次改动。核对了图片可加载、单次展示、开关、预填不自动发送、指导偏好随授权发送及横向溢出。另测了桌面深色与减少动态效果。

| 布局 | 聊天原版 | 聊天新版 | 授权原版 | 授权新版 |
| --- | --- | --- | --- | --- |
| Web 1440 × 900 | [改前](before-1440-chat.png) | [改后](after-1440-chat.png) | [改前](before-1440-settings.png) | [改后](after-1440-settings.png) |
| Web 390 × 844 | [改前](before-390-chat.png) | [改后](after-390-chat.png) | [改前](before-390-settings.png) | [改后](after-390-settings.png) |
| 桌面 1440 × 900 | [改前](desktop-1440-light-before-chat.png) | [改后](desktop-1440-light-after-chat.png) | [改前](desktop-1440-light-before-settings.png) | [改后](desktop-1440-light-after-settings.png) |
| 桌面 820 × 560 | [改前](desktop-820-light-before-chat.png) | [改后](desktop-820-light-after-chat.png) | [改前](desktop-820-light-before-settings.png) | [改后](desktop-820-light-after-settings.png) |

## 实际验证

隔离副本使用 Node 24.14.1。无真实账号、数据库专项测试、迁移、种子或付费 AI 请求。未实测原生 Windows 输入法、原生安装包启动、微信真机或真实模型回答质量。

| 项目 | 结果 |
| --- | --- |
| `npm.cmd test` | 核心 344 项通过 |
| `npm.cmd run typecheck` 和 `npm.cmd run build` | 共享核心、契约和 Web 类型检查通过，生产构建 45/45。另用临时 tsconfig 对七个改动的 TS 测试文件执行了 `tsc --noEmit` |
| Web 合成回归 | TypeScript 331 项、模块和接口 24 项通过 |
| `node --test apps/wechat-miniapp/scripts/*.test.mjs apps/desktop/scripts/verify-desktop.test.mjs` | 52 项通过 |
| `cargo build --locked --offline --manifest-path apps/desktop/src-tauri/Cargo.toml --features custom-protocol` | Windows 构建通过 |
| `cargo test --locked --offline --manifest-path apps/desktop/src-tauri/Cargo.toml` | 11 项通过 |

在 `apps/web` 下使用以下 PowerShell 命令复跑 Web 范围。

```powershell
$tests="landing-motion dashboard-habits-async ability-task-coverage assistant-account-context assistant-completion assistant-context assistant-conversation-dependency assistant-follow-up-gate assistant-goal-command assistant-goal-flow assistant-habit-replay assistant-message-state assistant-provider-context assistant-reflection-context conversation-protocol goal-contracts goal-service habit-execution-calendar habit-evidence-display habit-progress-result ai-text-stream conversational-growth work-quote-boundaries habit-estimate-evidence assistant-async-research assistant-decision habit-prediction-diagnostics habit-growth-panel habit-source-policy assistant-account-flow assistant-goal-correction ability-performance-change model-fit-queue model-fit-worker-config ability-assessment-grounding ability-assessment-protocol ability-growth-within-user habit-evidence-coverage habit-com-b habit-annotation-grounding quant-contracts com-b-contracts".Split(" ") | ForEach-Object { "test/$_.test.ts" }
node --import tsx --test --test-concurrency=2 @tests
node --test test/assistant-multi-client-compat.test.mjs test/goal*.test.mjs test/module-boundaries.test.mjs test/habit-model-fit-route.test.mjs test/habit-ability-route.test.mjs
```
