# AI 读取习惯和能力评分时的账号隔离

2026-12-12，Windows。从 `35b3bd21f4ae24be9bf0b13716fafac621027817` 开始。沿用[成长画像与授权](../coaching-2026-12-12/README.md)的设置。Codex 会话为 `gpt-6.3-astra`，StepMark 线上模型与评分公式保持原样。

## 使用

在「AI 对话 → 管理授权」中打开长期成长摘要，可以直接问“我正在养成什么习惯？”“我的习惯执行情况和已有能力评分呢？”“我的元认知现在多少分？”或“根据我最近的表现，推荐今天练什么”。不必另外授权写成长证据。关闭摘要时，基础对话授权仍涵盖习惯名称和已授权的目标、对话上下文，不附加这份习惯统计和能力分数摘要。历史消息本身可能包含用户之前讨论过的成绩。

## 账号与读取范围

- [聊天入口](../../../apps/web/src/app/api/v1/assistant/route.ts)用已认证的会话确定本人。请求中的账号只能核对授权。前台、回执重放、后台任务与分析入口遇到账号不一致时停止。历史引用有缺失时，只保留在该账号下查到的原文。
- [上下文组装](../../../apps/web/src/server/assistant-personal-context.ts)按当轮问题和最近话题，调用习惯与能力页面使用的同一套服务端计算。提供活跃习惯的触发条件、阶段、进度、执行次数、已知机会与启动证据，并区分专项和整体分。明确点名的项目优先，联合概览在 4096 字节限制内交替放入两类数据，超限标记省略。可以再点名追问。
- 读取由服务端在对话前完成。模型没有任意查询数据库的工具，无法凭聊天里的姓名或账号改换数据来源。不会给每次查询增加一轮模型调用。自然语言识别仍可能漏掉少见说法。
- Web 的聊天状态、研究回执与页面所属账号核对。工作台的习惯列表、执行与更正、关联内容和能力分数请求带页面账号供登录会话校验。桌面「检查连接」发现账号不一致时保存原账号的草稿、清空对话和授权，等待工作台确认新账号。

## 双账号合成回放

[对话入口测试](../../../apps/web/test/assistant-owner-conversation.test.ts)调用生产代码 `conversationResponse`，用内存数据代替数据库，在本机拦截模型请求并返回固定的流式响应。两个账号使用相同的习惯名和请求编号。下表数值取自组装后送往模拟模型的消息，专项分通过真实评分代码生成。

| 账号 | 习惯 | 触发 | 执行 / 已知机会 | 表达准确性专项 | 表达整体 |
| --- | --- | --- | --- | --- | --- |
| 甲 | 每日阅读 | 晨跑后 | 8 / 9 | 75 | 未评估 |
| 乙 | 每日阅读 | 晚餐后 | 2 / 9 | 25 | 未评估 |

每次只见本人记录。重复请求复用原回执，未重复调用模型。关闭长期摘要后不带上述触发条件、执行统计、专项分。错配授权在个人数据读取前被拒绝。另测十项能力名称、追问、30 个习惯与专项分同时存在、无效的历史引用和后台授权错配。

## 界面对照

Edge 158.0.4370.61 使用模拟会话。Web 首屏属于甲，随后接口会话变为乙。改前读取乙的历史并显示乙的草稿，改后历史读取为 0，页面提示刷新。桌面通过模拟 Tauri 接口在检查连接时切换账号，改前保留甲的草稿且允许发送，改后清空输入并禁用发送。以下均为合成数据。

| 界面 | 改前 | 改后 |
| --- | --- | --- |
| Web 1440 × 900 | [原版](before-1440-session.png) | [新版](after-1440-session.png) |
| Web 390 × 844 | [原版](before-390-session.png) | [新版](after-390-session.png) |
| 桌面 1440 × 900 | [原版](desk-1440-light-before-session.png) | [新版](desk-1440-light-after-session.png) |
| 桌面 820 × 560 | [原版](desk-820-light-before-session.png) | [新版](desk-820-light-after-session.png) |

## 验证记录

在隔离副本运行，不连接真实用户数据、外部 AI 或正式库。未做数据库专项、迁移、种子、微信真机、原生窗口登录切换和输入法测试。模拟回放验证了读数与隔离路径，未验证真实模型的回答准确率。

| 验证命令 | 结果 |
| --- | --- |
| `npm.cmd test` | 344 项通过 |
| `npm.cmd run typecheck` 与 `npm.cmd run build` | 类型检查通过，Web 生产构建 45/45。另对 9 个改动测试文件执行 `tsc --noEmit` 通过 |
| 以下 Web 测试 | 341 + 24 + 2 项通过 |
| `node --test apps/wechat-miniapp/scripts/*.test.mjs apps/desktop/scripts/verify-desktop.test.mjs` | 52 项通过 |
| `cargo build --locked --offline --manifest-path apps/desktop/src-tauri/Cargo.toml --features custom-protocol` | Windows 桌面构建通过 |
| `cargo test --locked --offline --manifest-path apps/desktop/src-tauri/Cargo.toml` | 11 项通过 |

在 `apps/web` 下复跑 Web 测试，最后一条限定为两项内存测试。

```powershell
$tests="assistant-owner-conversation assistant-worker-account landing-motion dashboard-habits-async ability-task-coverage assistant-account-context assistant-completion assistant-context assistant-conversation-dependency assistant-follow-up-gate assistant-goal-command assistant-goal-flow assistant-habit-replay assistant-message-state assistant-provider-context assistant-reflection-context conversation-protocol goal-contracts goal-service habit-execution-calendar habit-evidence-display habit-progress-result ai-text-stream conversational-growth work-quote-boundaries habit-estimate-evidence assistant-async-research assistant-decision habit-prediction-diagnostics habit-growth-panel habit-source-policy assistant-account-flow assistant-goal-correction ability-performance-change model-fit-queue model-fit-worker-config ability-assessment-grounding ability-assessment-protocol ability-growth-within-user habit-evidence-coverage habit-com-b habit-annotation-grounding quant-contracts com-b-contracts".Split(" ") | ForEach-Object { "test/$_.test.ts" }
node --import tsx --test --test-concurrency=2 @tests
node --test test/assistant-multi-client-compat.test.mjs test/goal*.test.mjs test/module-boundaries.test.mjs test/habit-model-fit-route.test.mjs test/habit-ability-route.test.mjs
node --import tsx --test --test-name-pattern="^(personal context prefers|authorized habit context)" test/assistant-v371.test.ts
```
