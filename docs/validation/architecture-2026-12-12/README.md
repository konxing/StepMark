# 架构与能力周变化复核

2026-12-12 在 Windows 核对 `konxing/StepMark`。基线为 `5a81a0b`，代码截至 `e335bd4`。本次开发使用 GPT-6.3 Astra，推理档位 ultra。StepMark 的线上模型、评分公式、线程默认值及数据库结构均保持原设定。

[模块地图与依赖方向](../../architecture/ARCHITECTURE.md)列出三端、应用用例、数据与计算进程的入口。此处区分源码审查、内存回放、浏览器实测和原生构建。下表是本地结果，远端 CI 另见对应提交的 GitHub Actions。

## 关键反例

同一书面表达任务类型与评分条件，前 7 天的三个不同作答各为 50 分，近 7 天各为 75 分。两期各分布在三个本地日。合成提案经过原话核对、作品写入函数、入队、来源版本核对、共享核心回放和详情投影。事务和队列使用内存替身，模型评估以固定等级 2 和 3 代替。每组保存 6 份作品并提出 6 个评估请求。

| 本周实际材料 | 旧版同类变化 | 当前同类变化 | 详情中的材料说明 |
| --- | ---: | ---: | --- |
| 上周的三道题，各重新独立作答一次 | +25 | +25 | 同材料复练 3 次 |
| 三道可核对、记录中未见过的新题，均独立完成 | +25 | +25 | 新材料独立表现 3 次 |
| 未提供可核对题干 | +25 | +25 | 省略 |

三组专项估计均为 68.79 / 100。周变化比较两期同类作答，专项估计按原模型累积。复练得分照常保留。同一作品的修订先按版本去重，一次作答即使覆盖五个维度也只计一次。此前在辅助条件下用过的题干，即使早于两周窗口，仍能识别复练。原先的题型占比反转样例仍不报 +11.80。

材料识别仅覆盖有明确原题或原文引用的书面表达记录。原话中有明确标记且紧随动作的题干可以单独留下摘要，不作为本人答案送评。也核对历史作品中保存的带标签引文。材料比较按文字进行，无法识别全部改写或站外练习。首日多次作答无法排序时不判为首次独立表现，前一周匹配组的原材料不全时也不出新题标签。旧快照在下一次正常重算前不补造标记。

[JMIR Aging 的重复测验研究](https://aging.jmir.org/2026/1/e87208/)提示需要区分熟悉材料与新材料上的表现。这里没有采用该研究的数字扣分，也没有从单次新题表现推断稳定迁移。

## 审查与落地

| 模块 | 结果 | 文件与提交 | 仍缺的验证 |
| --- | --- | --- | --- |
| 聊天授权、目标、行为 | 已有回执去重、已更正事件追溯和阶段版本检查。本轮保留这些规则 | `assistant-execute.ts`、`assistant-receipt.ts`、`goals/queries.ts`、`goals/progress.ts` | 真实账号和持久事务 |
| 习惯和感受 | 本次修复缺少日期也找不到事件时被写为今天。明确日期和经核对的事件日仍保留 | [71ea01c](https://github.com/konxing/StepMark/commit/71ea01c) · `assistant-habit-actions.ts` | 跨设备持久读回 |
| 作品、能力与预测 | 本次区分复练和新材料。更正题干会清掉旧标识，回答措辞或作答编号不能证明使用了新题。预测时间、归因及趋势继续走既有测试 | [bf336af](https://github.com/konxing/StepMark/commit/bf336af) · `work-material.ts`、`ability-growth-input.ts`、`ability-weekly-comparison.ts` | 真实模型对口语重做、更正和改写题目的归类，外部效度 |
| Web 和微信能力详情 | 本次把同类表现变化与材料依据放在一起。微信详情回归纳入 CI。首页与聊天摘要未增加材料标签 | [e335bd4](https://github.com/konxing/StepMark/commit/e335bd4) · `measurement-evidence-panel.tsx`、`ability-display.js`、`pages/abilities/index.wxml` | 微信真机 |
| Web 退出 | 本次修复退出失败仍跳登录页的问题，未确认时留在原页允许重试 | [c43e409](https://github.com/konxing/StepMark/commit/c43e409) · `dashboard-client.tsx` | 真实会话撤销 |
| 微信会话 | 本次修复旧习惯列表、到期提醒和过期响应覆盖新会话。初始化中再次过期会提示重新连接 | [8318371](https://github.com/konxing/StepMark/commit/8318371) · `pages/index/{habits,session,index}.js` | 真机切换账号 |
| 后台队列 | 本次修复旧版本末次失败、延期和取消覆盖后续状态，跨 UTC 午夜按当次领取重新计算当日额度 | [a4728d4](https://github.com/konxing/StepMark/commit/a4728d4) · `model-fit/{scheduler,job-store}.ts` | 真实数据库多 Worker 并发 |
| 桌面、原生引擎与部署 | 已验桌面构建、C17 自测、Rust 单测、移位适配器与 Windows 服务进程退出。没有调整引擎分工 | `apps/desktop`、`packages/core/native*`、`deploy/windows` | 系统中文输入法、完整安装及迁移后的启动 |
| 公共契约与依赖 | 已验 380 个模块、1,326 条内部依赖和 1,139 条运行时依赖。本次更新失效的入口文档 | `packages/contracts`、`module-boundaries.test.mjs`、`docs/architecture` | 生产环境兼容性 |

## 本地命令与结果

在不含业务数据和私有配置的隔离源码目录构建。已核对 31 个改动的应用和共享包文件与提交内容一致。除特别注明外命令从仓库根执行。

| 命令 | 结果 |
| --- | --- |
| `npm.cmd test` | 共享核心 344/344，包括周比较 12 项 |
| `npm.cmd run typecheck` | core、contracts、Web 全部通过 |
| `npm.cmd run build` | Web 构建通过，45/45 静态页面生成 |
| 下方 Web 定向命令 | 42 个 TypeScript 测试文件 324/324，含队列与配置 47 项。另有 23/23 项入口和模块边界检查 |
| `node --test apps/wechat-miniapp/scripts/*.test.mjs apps/desktop/scripts/verify-desktop.test.mjs` | 48/48 |
| `cargo build --locked --offline --manifest-path apps/desktop/src-tauri/Cargo.toml --features custom-protocol` 和 `cargo test --locked --offline --manifest-path apps/desktop/src-tauri/Cargo.toml` | Windows 桌面构建成功，10/10 |
| `node packages/core/scripts/build-habit-fit-c.mjs --test`、`cargo test --locked --offline --manifest-path packages/core/native-research/Cargo.toml --target-dir <临时目录>` | C17 自测通过，Rust 76/76，另已完成 release 编译 |
| 在 `apps/web` 用外置 C17 和 Rust 产物执行 `node --import tsx --test --test-concurrency=1 test/c-habit-fit-adapter.test.ts test/rust-research-adapter.test.ts test/runtime-paths.test.ts test/native-process.test.ts` | 42/42 |
| `deploy/windows/build-manager.ps1` 及 `node --test --test-concurrency=1 deploy/windows/deployment-contract.test.mjs deploy/windows/service-lifetime.test.mjs deploy/windows/loopback-health.test.mjs` | 管理器和资源宿主编译成功，16/16 |

以下命令在 `apps/web` 运行，使用明确列出的非数据库测试。

```powershell
$tests = "landing-motion dashboard-habits-async ability-task-coverage assistant-account-context assistant-completion assistant-context assistant-conversation-dependency assistant-follow-up-gate assistant-goal-command assistant-goal-flow assistant-habit-replay assistant-message-state assistant-provider-context assistant-reflection-context conversation-protocol goal-contracts goal-service habit-execution-calendar habit-evidence-display habit-progress-result ai-text-stream conversational-growth work-quote-boundaries habit-estimate-evidence assistant-async-research assistant-decision habit-prediction-diagnostics habit-growth-panel habit-source-policy assistant-account-flow assistant-goal-correction ability-performance-change model-fit-queue model-fit-worker-config ability-assessment-grounding ability-assessment-protocol ability-growth-within-user habit-evidence-coverage habit-com-b habit-annotation-grounding quant-contracts com-b-contracts".Split(" ") | ForEach-Object { "test/$_.test.ts" }
node --import tsx --test --test-concurrency=2 @tests
node --test test/assistant-multi-client-compat.test.mjs test/goal*.test.mjs test/module-boundaries.test.mjs test/habit-model-fit-route.test.mjs test/habit-ability-route.test.mjs
```

没有在本地运行数据库专项、迁移、种子或完整安装冒烟。没有调用真实模型、访问真实用户数据或执行 16 次盲评。离线回放与合成样例无法给出模型总体准确率。

## 前端截图

Edge 158.0.4370.61 加载真实工作台组件及样式，网络层由合成数据替代。基线取自 `5a81a0b`，改前展开“范围与证据数量”查看变化。改后无需展开即可看到变化和依据。两种视口横向溢出均为 0，已操作范围选择、两轮聊天与退出失败后重试。组合事件由脚本模拟。

| 视口 | 改前 | 改后 · 复练 | 改后 · 新材料 |
| --- | --- | --- | --- |
| 1440 × 900 | [改前](before-1440-ability.png) | [复练](after-1440-ability.png) | [新材料](fresh-1440-ability.png) |
| 390 × 844 | [改前](before-390-ability.png) | [复练](after-390-ability.png) | [新材料](fresh-390-ability.png) |
