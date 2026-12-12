# StepMark 工作台与证据链核验 · 2026-12-12

Codex 会话模型为 `gpt-6.3-astra`（xhigh）。本地 main 在开工时为 `db651ab`，快进至 GitHub main `1af11c494c4268833824e9f1c5673da37161fe2c` 后开始复现。保留本地未跟踪文件。产品 AI 配置、评分公式与并发默认值不在调整范围内。

## 开工模块地图

下表中 Web 相对路径从 `apps/web/src` 起算。测试名称省略 .test.ts 或 .test.mjs 后缀。

| 优先级与入口 | 职责与依赖 | 现有回归 |
|---|---|---|
| P0 · apps/desktop/ui/app.js、app/dashboard/assistant-chat-panel.tsx、apps/wechat-miniapp/pages/index/assistant.js | 草稿、请求快照、断线查回执。Windows 经 src-tauri/src/ai_workspace.rs，三端汇入 app/api/v1/assistant | verify-desktop、assistant-message-state、assistant-stream、api-client |
| P0 · server/assistant-conversation.ts → assistant-conversation-jobs.ts → assistant-analysis.ts | 从历史引用找本人的已提交回执，核验候选、授权与指代后，经 assistant-execute、assistant-habit-actions 写入并发布回执 | assistant-reflection-context、assistant-conversation-dependency、assistant-v371、conversation-protocol |
| P1 · app/api/v1/habits、observations、goals | 发生日、执行分母、自然启动和更正历史依赖 habit-execution-calendar、habit-service、共享 core。目标阶段与分页依赖 server/goals | habit-execution-calendar、habit-opportunity-evidence、goal-service、goal-progress |
| P1 · server/ability-assessment、ability-growth-input、prediction-record-service | 材料归属与任务条件 → 评分协议 → packages/core/src/ability-growth、ability-weekly-comparison 等共享计算 | ability-assessment-grounding、ability-assessment-protocol、ability-performance-change、ability-weekly-comparison、prediction-record |
| P1 · apps/desktop/ui、app/dashboard | 工作台、习惯、目标与行为明细使用同一 API，详情保留独立入口 | verify-desktop、goal-panel-static、habit-evidence-display、verify-layout |
| P2 · apps/web/scripts/run-model-fit-jobs.ts、server/native、apps/desktop/src-tauri、deploy/windows、packages/contracts | Worker 启停、进程限制、C17 拟合与 Rust 研究适配、打包和三端字段边界 | model-fit-worker-config、native-process、runtime-paths、Rust 单元、module-boundaries |

## 数据流与复现结果

以“先列假设”为本轮对话中唯一明确的习惯。三端提交原始对话和历史请求引用，服务端按所有者、原话和已提交的分析回执定位事件。聊天回答先到，后台分析另行校验。记录动作受授权、归属、版本和机会标识约束。服务端返回保存结果，客户端按原请求绑定回执，通过 observations 获取同一事件的原话、感受和时间更正。前端只读取限定字段，每段最多展示 160 个字符和省略号。

| 模块 | 核验与变更 | 文件与回归 | 尚未覆盖 |
|---|---|---|---|
| 三端工作台 | 本次修复。Windows 和微信带上上一轮请求引用，长按 Enter 不再重复提交。网络中断保留草稿和请求快照。历史恢复只显示一次习惯保存结果，同时保留查看记录入口和其他通知 | `apps/desktop/ui/app.js`、`src-tauri/src/ai_workspace.rs`、微信 `assistant-send-state.js`。桌面与微信 43 项通过 | Windows 系统输入法真实候选窗、微信真机和真实后端断网恢复 |
| 保存和回执 | 本次修复。关闭记录、明确要求先别记、指代不清或目标日冲突时不写入。普通前台文本拦截常见提前报成功的句式，重复材料明确告知零新增 | `assistant-advice.ts`、`assistant-habit-event-context.ts`、`assistant-habit-actions.ts`、`assistant-conversation-jobs.ts`。内存回放覆盖写入异常、过期版本与身份冲突 | 真实事务及并发竞争。文本保护按句缓冲，可能延后首段显示，未证明能识别所有自然语言表述 |
| 习惯与行为 | 已验计算，本次修复读回。10 次计划中 1 次未触发、1 次明确漏做、8 次完成，分母为 9。未知保留未知，可更正为明确漏做。执行与自然启动分别展示 | `packages/core/test/habit-opportunity-evidence.test.ts`、`habit-service.ts`、`habit-opportunity-history.tsx`、`apps/desktop/ui/account.js`、微信 `habits.js` | 独立回放验证服务端和界面，未连接数据库读回 |
| 目标 | 已有修复保留有证据的已完成阶段。本次补充按当前用户、本页目标和计划版本匹配阶段名，显示当前阶段与下一步。50 条一页，读取第 51 条判断后续页 | `goals/queries.ts`、`goal-panel.tsx`、`apps/desktop/ui/goals.js`。旧版本、串目标、分页和调整计划回归通过 | 真正多人同时编辑的冲突处理 |
| 能力与预测 | 本次修复提示来源和事后补写。已有修复处理题型比例反转，原 20 题不显示 +11.80，可比材料充分时同类变化为 −25。保持 0–100，证据不足留空 | `hypothesis-attribution.ts`、`ability-assessment.ts`、`forecast-integrity.test.ts`、`packages/core/test/ability-weekly-comparison.test.ts` | 无真实模型重复盲评，无总体准确率或新拟合优势结论 |
| 前端与独立页面 | 本次修复。收起能力依据后保留估计与专项数量，输入区及发送键在四种尺寸均可见。习惯页可直达原话与更正，目标页保留独立操作 | `apps/desktop/ui`、`apps/web/src/app/dashboard`、`apps/web/src/app/styles`。四组 Chrome 交互检查通过，见截图 | 浏览器加载真实前端代码和合成接口。未完成登录后真实账户联调 |
| Worker、引擎、安装和契约 | 已验所列范围。后台拟合与前台展示、聊天等待分别检查，保留单任务、单计算线程默认值。真实 C17 和 Rust 可在重定位目录运行，进程取消、资源限制、退出回收通过 | `apps/web/scripts/run-model-fit-jobs.ts`、`server/native`、`apps/desktop/src-tauri`、`packages/contracts`。Windows 构建通过 | 未启用连接数据库的 Worker，未实装 NSIS、未测升级卸载 |

### 同一次事件与跨日对照

1. “今天做了”在内存事务替身中执行真实习惯写入逻辑，重复提交没有新增。
2. “补一句感受，这次开始得很自然。”带回同一事件 ID。补充保留原话，有明确回执时即使两天的完成原话一样也能定位。
3. “刚才说的是同一次”只核对身份，未新增执行或感受。
4. “其实是昨天”在原事件上更正发生日，同步感受日期，保留一条更正和一条审计记录。若目标日已有重叠时段、别名冲突或上轮同时写了其他事项，则先澄清。明确不同的早晚时段可区分。
5. 再说“今天做了”生成另一个事件 ID。写入抛错没有成功结果。页面用同一场景的合成响应核对显示，截图数据与内存写入回放分开运行。

### 评分层次

- 提取与归属由原文约束。自主想到第二个解释可按独立材料评审。AI 提示后才想到的解释留在辅助范围，若模型只引述事后润色来声明独立则拒绝。只说做完了没有足够材料。
- 单次评审以固定模型提案回放。同一条 80% 事前预测在命中和未命中时过程档位均为 3。命中、未命中、未知的 Brier 分别为 0.04、0.64、空值。结果字段和明确事后补写不能单独支撑事前概率估计。文本校验无法证明陈述实际写下的时间。
- 趋势沿用共享核心，保持任务类型、难度、辅助条件和协议的可比性约束。此次未更换公式、拟合器或线上模型。两套配置各评四份中文材料两轮的 16 次真实调用未执行，凭证、用途和预算未经本轮确认。

## 实际验证

在不含用户本地环境文件的临时工作副本中安装锁定依赖并生成 Prisma 客户端。未手动运行数据库专项、迁移、种子或正式库操作。仓库已有的 GitHub 推送工作流由托管环境自行执行，结果另行核对。

| 命令或入口 | 本次结果 |
|---|---|
| `npm.cmd run typecheck`、`npm.cmd test`、`npm.cmd run build` | core、contracts、Web 类型通过。核心 286/286。Next 构建成功，静态页 45/45 |
| `node --test apps/desktop/scripts/verify-desktop.test.mjs apps/wechat-miniapp/scripts/*.test.mjs`，逐文件 `node --check` | 43/43，修改的 8 个 JS 语法通过 |
| 在 apps/web 运行 `node --test test/assistant-multi-client-compat.test.mjs test/goal*.test.mjs test/module-boundaries.test.mjs` | 19/19 |
| 在 apps/web 运行下方 29 个定向测试文件 | 193/193，0 跳过，含 Windows 原生资源宿主及重定位测试 |
| `node --import tsx --test apps/web/scripts/evaluate-measurement.test.ts apps/web/test/habit-ai.test.ts apps/web/test/habit-annotation-grounding.test.ts` | 13/13 |
| `npm.cmd run evaluate:measurement --workspace @stepmark/web`，再加 `-- --suite challenge` | 离线样本 49 条及 30 条均运行完成。两个报告真实调用数均为 0 |
| `cargo build --locked --manifest-path apps/desktop/src-tauri/Cargo.toml`，`cargo test --locked --manifest-path apps/desktop/src-tauri/Cargo.toml --features custom-protocol` | Windows 本地构建成功，10/10 |
| `npm.cmd run build:habit-fit-c --workspace @stepmark/core`、`./deploy/windows/build-manager.ps1 -OutputDirectory "$d/manager"` | C17 构建与 Windows 资源宿主编译成功。另用 `build-habit-fit-c.mjs --output=…` 验证外部目录 |
| `cargo build --release --locked --manifest-path packages/core/native-research/Cargo.toml` 和同选项 `cargo test` | release 构建通过，75/75 |
| 隔离运行 `next start` 和 `node --require ./guard.cjs --import tsx scripts/run-model-fit-jobs.ts` | 本地 /login 返回 200，进程内触发 SIGTERM 后退出 143，端口已关闭。临时守卫禁止 TCP，Worker 禁用分支返回 skipped 并退出 0 |

以下 PowerShell 命令在 apps/web 下执行。原生用例先通过 `STEPMARK_NATIVE_RESOURCE_HOST` 及其 SHA256、`STEPMARK_PHASE3_TEST_C17_MANIFEST`、`STEPMARK_PHASE3_TEST_RUST_BINARY` 和 `STEPMARK_PHASE3_TEST_RUST_SHA256` 指定此次构建产物。上表的 `$d` 是临时验证目录。

```powershell
$tests = "ability-assessment-grounding ability-assessment-protocol ability-growth-within-user ability-performance-change ai-text-stream assistant-completion assistant-context assistant-conversation-dependency assistant-follow-up-gate assistant-goal-command assistant-goal-flow assistant-habit-replay assistant-message-state assistant-provider-context assistant-reflection-context conversation-protocol goal-contracts goal-service habit-execution-calendar habit-evidence-display habit-progress-result hypothesis-attribution model-fit-worker-config native-process prediction-record runtime-paths v366-product-evidence work-quote-boundaries forecast-integrity".Split(" ") | ForEach-Object { "test/$_.test.ts" }
node --import tsx --test --test-concurrency=1 @tests
```

## 改前改后截图

基线为 `1af11c4`。Chrome 加载 Windows 桌面 UI 静态文件和实际 Web Dashboard 组件，接口均返回合成数据。四种尺寸检查了页面宽度、输入区、长按与组合输入保护、换行、按键发送、第二轮按钮发送、断线草稿、原请求重试及页面切换。Web 另外展开更正历史，Windows 展开最近记录。以下链接均为原始截图。

| 视口 | 聊天 | 习惯 | 目标 | 行为记录 | 另验交互 |
|---|---|---|---|---|---|
| Windows UI 1440×900 | [前](../screenshots/workbench-2026-12-12/desktop-1440-before.png) · [后](../screenshots/workbench-2026-12-12/desktop-1440-after.png) | [前](../screenshots/workbench-2026-12-12/desktop-1440-before-habits.png) · [后](../screenshots/workbench-2026-12-12/desktop-1440-after-habits.png) | [前](../screenshots/workbench-2026-12-12/desktop-1440-before-goals.png) · [后](../screenshots/workbench-2026-12-12/desktop-1440-after-goals.png) | [前](../screenshots/workbench-2026-12-12/desktop-1440-before-history.png) · [后](../screenshots/workbench-2026-12-12/desktop-1440-after-history.png) | [展开依据](../screenshots/workbench-2026-12-12/desktop-1440-after-expanded.png) · [第二轮](../screenshots/workbench-2026-12-12/desktop-1440-after-followup.png) |
| Windows UI 820×560 | [前](../screenshots/workbench-2026-12-12/desktop-820-before.png) · [后](../screenshots/workbench-2026-12-12/desktop-820-after.png) | [前](../screenshots/workbench-2026-12-12/desktop-820-before-habits.png) · [后](../screenshots/workbench-2026-12-12/desktop-820-after-habits.png) | [前](../screenshots/workbench-2026-12-12/desktop-820-before-goals.png) · [后](../screenshots/workbench-2026-12-12/desktop-820-after-goals.png) | [前](../screenshots/workbench-2026-12-12/desktop-820-before-history.png) · [后](../screenshots/workbench-2026-12-12/desktop-820-after-history.png) | [展开依据](../screenshots/workbench-2026-12-12/desktop-820-after-expanded.png) · [第二轮](../screenshots/workbench-2026-12-12/desktop-820-after-followup.png) |
| Web 1440×900 | [前](../screenshots/workbench-2026-12-12/web-1440-before.png) · [后](../screenshots/workbench-2026-12-12/web-1440-after.png) | [前](../screenshots/workbench-2026-12-12/web-1440-before-habits.png) · [后](../screenshots/workbench-2026-12-12/web-1440-after-habits.png) | [前](../screenshots/workbench-2026-12-12/web-1440-before-goals.png) · [后](../screenshots/workbench-2026-12-12/web-1440-after-goals.png) | [前](../screenshots/workbench-2026-12-12/web-1440-before-history.png) · [后](../screenshots/workbench-2026-12-12/web-1440-after-history.png) | [展开依据](../screenshots/workbench-2026-12-12/web-1440-after-expanded.png) · [第二轮](../screenshots/workbench-2026-12-12/web-1440-after-followup.png) |
| Web 390×780 | [前](../screenshots/workbench-2026-12-12/web-390-before.png) · [后](../screenshots/workbench-2026-12-12/web-390-after.png) | [前](../screenshots/workbench-2026-12-12/web-390-before-habits.png) · [后](../screenshots/workbench-2026-12-12/web-390-after-habits.png) | [前](../screenshots/workbench-2026-12-12/web-390-before-goals.png) · [后](../screenshots/workbench-2026-12-12/web-390-after-goals.png) | [前](../screenshots/workbench-2026-12-12/web-390-before-history.png) · [后](../screenshots/workbench-2026-12-12/web-390-after-history.png) | [展开依据](../screenshots/workbench-2026-12-12/web-390-after-expanded.png) · [第二轮](../screenshots/workbench-2026-12-12/web-390-after-followup.png) |

另有[Windows Tauri / WebView2 实际窗口截图](../screenshots/workbench-2026-12-12/desktop-native.png)。隔离实例替换网络桥接，通过 WebView2 协议注入组合输入，组合期间 Enter 未提交也未换行，提交“你”之后 Shift+Enter 换行，Windows 按键消息 Enter 只提交一次，第二轮使用按钮并带回首轮请求。模拟失败后重试沿用同一请求 ID，四次传输共显示三轮。当前桌面没有成功唤起系统拼音候选窗，真实中文输入法选字仍未验证。
