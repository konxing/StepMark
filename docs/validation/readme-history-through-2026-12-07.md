# StepMark 历史版本与验证记录

本文保存 2026 年 12 月 7 日审计整改前的 README。各条验收与限制以对应版本为准。当前安装、配置和日常使用详见[项目首页](../../README.md)。

## Windows 10/11 x64 安装

1. 在 [Windows Desktop 构建](https://github.com/konxing/StepMark/actions/workflows/desktop-windows.yml) 选择与目标版本对应的运行，下载 `StepMark-Windows-Full-x64-unsigned-preview` 并解压整个压缩包。
2. 双击包内的 `StepMark-Setup.exe`。选择数据库、按需设置 AI，核对安装预览后执行。
3. 在完成页启动服务。服务器管理器接管 Web 和后台 Worker，随后可打开 [本机网页](http://127.0.0.1:8080)。

CI 下载项属于未签名测试预览。GitHub 的 **Code → Download ZIP** 下载源码，源码用户从同版本构建单独下载 `StepMark-Windows-Setup-x64-unsigned-preview`。下载方法、数据库要求和进阶部署见 [Windows 本机部署](../../deploy/windows/README.md)。

## V3.8.0 数学引擎与个人习惯建议

修正习惯与能力模型的时间更新，以及个人习惯模型的按日验证。用户授权个人成长上下文后，工作台可用近期自评和已验证的个人参数调整后续建议。能力量化继续依据可比较的独立任务证据。

## V3.7.2 AI 服务设置与连接诊断

Windows 向导可粘贴服务商提供的 HTTPS 基础地址或完整 Chat Completions 地址，并预览实际请求地址。工作台和习惯分析可共用或分别配置。连接测试显示代理、鉴权、模型及结构化输出的检查结果。已有安装可以通过新版向导导入原配置并继续使用原数据库。[Windows 预览包](https://github.com/konxing/StepMark/releases/tag/v3.7.2) · [AI 服务配置](../../deploy/windows/setup/AI-PROVIDERS.md)

## V3.7.1 工作台与语音输入

Web、Windows 和微信小程序采用统一的浅绿配色、线性图标与按钮状态。AI 工作台的语音入口会在识别过程中更新输入框，停止后可核对或编辑草稿。Web 依赖浏览器的语音识别服务，Windows 使用系统中文听写，微信需要启用同声传译插件。

目标调整先显示待确认的新阶段计划。允许使用长期成长摘要时，助手优先读取明确选中的目标、实践及相关反馈。主页可查看四项能力的近期可比表现，并在显示设置恢复已隐藏的概览。查看 [能力概览与验收](../../docs/validation/home-ability-ui/README.md)、[三端工作台](../../docs/validation/apple-hig-ui/README.md)、[语音运行条件](../../docs/engineering/V371_WORKBENCH_UI.md#语音入口与运行) 和 [V3.7.1 核心闭环审计](../../docs/engineering/V371_CORE_LOOP_AUDIT.md)。

## V3.7.0 对话与个体化成长

Web、Windows 工作台和微信小程序通过同一个助手 API 使用服务端已配置的模型。用户在对话中可以授权记录真实行动，接受或暂缓实践建议，随后汇报结果并确认关联。成长实践页面用于查看历史、核对预测和人工更正。长期成长摘要由设备按账号保存偏好，默认关闭。成长证据记录和研究授权各有独立开关。

优先支持思维、表达、观察和预测。用户可以事前签发二元预测，冻结事件、概率、截止时间与核对标准。可核实的自述结果显示 Brier 误差，未知结果保留待核对。正式能力仍以符合门槛的独立测量为依据，研究模型维持 `adoptionAllowed:false`。

Windows 发布服务沿用 Web 和单个模型拟合 Worker。Worker 同时领取获授权的习惯感受分析，AI 的前台及后台调用共用有界准入。升级前先备份并应用 `20261204120000_growth_prediction_and_evidence_search`，再启动新服务。现有实践保留，新增预测列允许为空。见 [V3.7.0 审计与验收](../../docs/engineering/V370_PERSONAL_GROWTH_AUDIT.md)、[Windows 部署](../../deploy/windows/README.md)和[公开数据清单](../../docs/research/datasets/README.md)。

## 真实纵向习惯—能力数据及个体化验证（2026-11-29）

后续 AI 请先阅读 [真实纵向数据和测试交接](../../docs/research/datasets/longitudinal-habit-ability/README.md)。新增 [真实 CC0 认知任务 CSV](../../docs/research/datasets/longitudinal-habit-ability/learning-brain-nback.csv)（9 人、27 源文件、4050 试次、81 行同人纵向汇总）、[源文件清单](../../docs/research/datasets/longitudinal-habit-ability/learning-brain-manifest.json) 及复核脚本。训练分组不是习惯自动化；其他数据的实际获取与授权状态详见交接。仅离线验证，不修改生产评分、不执行数据库测试。

## 习惯养成与能力关系：公开研究数据（AI 测试入口）

后续 AI 优先阅读 [习惯—能力数据说明](../../docs/research/datasets/habit-ability/README.md) 与 [机器可读数据源](../../docs/research/datasets/habit-ability/sources.json)。本目录有实际论文数值（四周习惯+工作记忆、前瞻记忆、任务切换）及实际 306 条实验记录的非识别汇总 CSV；还提供 Figshare v4 原数据获取脚本和已有 Fiorella/Edgren 纵向验证入口。运行 `python packages/core/scripts/check-habit-ability-fixtures.py` 检查文件，`python packages/core/scripts/fetch-routine-formation.py` 检查原始数据的许可和文件元数据。原始数据尚未全部获取；只在许可范围内使用，禁止把习惯次数直接计为能力分。数据来源、独立验证状态、量表边界详见说明。

## 产品目标

StepMark 帮用户在 AI 能承担大量任务的时代，仍有能力、有机会、有自主性地参与自己愿意做的劳动和创造。培养的能力包括独立发现问题、系统理解和验证、学习与迁移、使用工具与 AI、完成创造和交付、与人沟通协作，以及依据价值和证据自主选择方向。

思维优先，持续练习问题分解、反证检验和独立解题。表达、观察与证据判断、预测与校准也需要各自的真实任务。AI 优先承担整理、反馈和复测准备，用户保留对方向、真实结果和记录的决定权。进展以原始表现、可核对的产出和独立复测为依据。

工作台面向不同学习与工作领域的用户。默认入口应围绕弄清问题、推进手头任务和核对结果。练习的主题和验收标准应来自用户选择的目标。

## 系统整体设计（2026-11-21）

[StepMark 完整架构、量化模型与实施方案](../../docs/architecture/STEPMARK_SYSTEM_DESIGN_2026-11-21.md)（以现有 main 代码为准，区分已实现与待上线验收）。

**当前状态：多用户 Alpha（开发预览；不可直接视为正式公网生产版本）。**
**量化升级 P0（2026-11-29，非数据库验收）：** 已加入多轮对话上下文、证据溯源与版本更正、四态机会记录、启动/执行自动化分离、执行/情境稳定性和四项能力行为证据。旧综合进度保留为 legacy 指标；未校准模型不生成能力百分位。P1 已加入双向状态空间、三级部分汇聚、模型版本、个人参数、shadow 快照、离线验证与回滚机制，复杂模型仍为 research/shadow；P2 已加入 GRM、有序状态空间、动态 IRT、半衰期和滞后关联研究模块，对照结果见 [模型对照报告](../../docs/validation/MODEL_COMPARISON_2026-11-29.md)，未验证模型不进入正式评分。数据库兼容与回滚见 [部署说明](../../docs/architecture/QUANTIFICATION_DEPLOYMENT_2026-11-29.md)。


**个人习惯拟合（2026-11-29）**　本人评分用于拟合，聊天 AI 编码作为独立影子观测。调度器通过 `npm run fit:jobs --workspace @stepmark/web` 处理去重队列，使用数学方法拟合 `alpha`、`beta`、`rho`。用户从习惯详情主动运行 AI 调参时，DeepSeek 根据训练期摘要提出候选数值或搜索策略。后端用后续日期检验候选，并与数学拟合、当前参数和简单基线对照，通过后才可更新影子模型的参数。能力波动率仍处于研究阶段。部署此版本前需应用 `20261129170000_model_fit_jobs` 迁移，数据库集成尚待验收。[个人模型参数文档](../../docs/research/PERSONAL_MODEL_PARAMETERS_2026-11-29.md) · [模型对照报告](../../docs/validation/MODEL_COMPARISON_2026-11-29.md)

**目标与计划系统（2026-11-29，非数据库验收）：** 已加入 AI 目标记录、阶段规划、证据进展、数量/阶段/掌握/开放进度、动态计划版本、更正/撤回、目标与习惯/能力关联，以及 Web、Windows 和微信小程序目标视图。详见 [架构与部署说明](../../docs/architecture/GOAL_PLAN_SYSTEM_2026-11-29.md) 和 [验收记录](../../docs/validation/goal-plan-system-2026-11-29.md)。数据库代码与迁移已编写，但按本次要求未执行迁移、未连接真实数据库，数据库持久化、事务、并发及索引性能尚未验证。
**产品优先级（2026-11-18）：Windows 桌面软件优先；手机当前支持响应式网站与原生微信小程序，暂不开发 Android/iOS 独立 App。** 未来 App 复用统一 HTTPS API 和共享领域契约。

Windows Tauri 2 预览包括 AI 工作台、系统浏览器 PKCE 授权、Windows 凭据存储和本人习惯列表。三端共享后端 API，分别保护每位用户的身份、习惯与测评证据。见 [Windows 客户端](../../apps/desktop/README.md)。
**唯一长期维护分支为 `main`。** 开发成果已通过 PR 合并到主分支；本地部署与更新均以 `main` 为准。

## 已实现

- 新账号登录后可直接使用控制台、独立练习、目标及习惯。已授权历史 A/B 数据按原权限查看，计分解释遵循旧量规。保存习惯前可编辑触发情境、动作和验收标准。[测量口径与验证](../../docs/validation/ability-coaching-2026-11-28.md)
- 三端从已授权的对话关联和更正成长行为。分别记录报告日期、确认发生日期和修订版。近 30 天按报告日期和方向汇总，含糊的历史关联可由用户核对。记录可删除及导出。
- 网页和 Windows 客户端显示习惯养成分、累计和近期执行、本人启动感受。近期连续漏做会限制稳定性判断，未记录和未遇到触发情境的日子不计入近期机会。逻辑推理习惯可关联独立初测和复测，查看两次短卷表现及期间的执行记录。
- 单一管理员手动添加邮箱账号，支持登录、注销和邮件密码重置。
- 微信 `wx.login` 服务器端凭据兑换、微信 OpenID -> StepMark 用户映射及 24 小时 bearer 会话。**微信账户与邮箱账户暂不自动合并**，防止未经授权的身份绑定。
- 服务端强制用户隔离的习惯创建、列表、归档及每次有效机会记录。重复提交幂等；不把打卡等同能力加分。
- 实验性逻辑推理题库包含早期 4 道演示题及独立 A/B 短卷各 6 题。题目采用一次性提交、客观确定性评分和历史证据；**不是已校准的综合能力值**。
- 四项试验性行为自动化问卷算术指数（尚未验证为中文 SRBAI）。
- 原创专项训练题 15 道，独立于正式测验评分；基于错题类型推荐并提供提示、复习与解析，支持 Web 和微信小程序。记录是否使用提示，按明确标注为启发式的 1/3/7/14/28 天规则进行间隔复习。
- 用户数据分页导出、需要重新输入密码的网页账户删除。
- PostgreSQL + Prisma 7、正式初始化 SQL 迁移、连接池、复合索引、静态目录缓存、记录上限。
- CSRF 来源校验、HttpOnly/Secure 生产 Cookie、登录和写入限流、密码 scrypt 哈希、令牌哈希存储、重放与跨用户访问测试。
- CI 使用 npm lockfile、PostgreSQL、迁移、种子、集成测试、类型检查、Next.js 构建和 npm audit。
- 数学 v0.2：Beta-Binomial 习惯执行概率、误差区间、修正后的习惯曲线拟合、预测的事前基准 Brier Skill Score，以及仅供校准数据使用的 EAP 自适应选题与纵向滤波。
- 控制台“查看记录”改为读取服务端聚合统计（只返回必要计数和不确定性，不传整批原始行为日志）。

## 客户端优先的软件架构迁移

Next.js 承载统一后端 API 与可配置的服务端 AI 网关，微信小程序保持原生实现。Windows 客户端通过系统浏览器 PKCE 获取工作台权限，并把 AI 请求发送到已授权的 StepMark 服务器。Windows CI 提供客户端安装包和服务器管理 EXE。公网域名不可用时，可使用 [本机部署](../../deploy/windows/README.md)。

## AI 目标与计划（2026-11-29）

用户可以直接说“帮我记下来：我想读完这本书”，或反馈“今天又读了 20 页”“已经看到第 210 页”“今天时间少了，调整一下后续计划”。系统把明确记录、真实进展和计划调整保存为数据库目标数据；普通讨论、假设、他人行为和未来计划不会被写成已完成。

- 目标具有待开始、进行中、暂缓、已完成、已取消、已归档六种状态；长期无反馈不会自动取消。
- 数量目标按 `completed / total × 100%` 计算，绝对位置与新增量分开处理；阶段目标仅在权重完整时计算加权进度；知识目标区分接触、理解、应用和迁移；开放目标不编造百分比。
- 复杂目标保存阶段目标、执行内容、验收标准、依赖、预计工作量、权重、状态和下一步。计划调整追加版本，保留已完成成果；新增阶段导致百分比下降表示范围扩大。
- AI 在现有一次助手调用中返回结构化目标提议，后端校验归属、原文引用、意图、日期和重复提交，并在事务写入成功后才报告已保存。
- 目标关联习惯、能力或工作证据，但不直接把目标完成转换为能力加分或习惯次数。
- Web `/dashboard`、Windows 账号面板和微信小程序首页提供目标列表、详情和快捷状态操作，进度均由后端统一计算。
- 主要 API：`/api/v1/goals`、`/goals/:id`、`/goals/:id/evidence`、`/goals/:id/plan`、`/goals/:id/links`；小程序使用 `PUT /goals/:id` 兼容别名。

目标数据库迁移为 `20261129150000_goal_plan_system`，包含 Goal、GoalStage、GoalProgressEvidence、GoalPlanRevision、GoalLink 五张表。上线前需先备份，再运行 `npm run db:deploy --workspace @stepmark/web` 并执行后续数据库验证。**本次交付包含代码、迁移文件和非数据库测试；尚未执行迁移或真实数据库验证。**

详细规则与回滚步骤见 [目标系统架构与部署说明](../../docs/architecture/GOAL_PLAN_SYSTEM_2026-11-29.md)，22 项验收证据及未验证事项见 [验收记录](../../docs/validation/goal-plan-system-2026-11-29.md)。

## 目录

```text
apps/web/                Next.js 页面、认证及 REST API、Prisma 模型和迁移
apps/wechat-miniapp/     原生微信小程序（公开 API 域名已设为 stepmark.xin；需后台登记）
apps/desktop/            Tauri 2 Windows 工作台、授权客户端与安装包工作流
packages/core/           与数据库/模型供应商无关的可验证公式
packages/contracts/      版本化 Zod 请求/响应数据结构
docs/research/           论文、公式来源、模型局限
docs/architecture/       设计边界、AI Chat Web 未来集成、安全与部署
docs/agent/              后续实现计划与验收标准
```

### 源码审查入口

| 要审查的功能     | 从哪里开始                                                                                                                                                                                                                                                       |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 网页页面和 API   | [页面与组件](../../apps/web/src/app)按路由组织，[API 路由](../../apps/web/src/app/api/v1)处理请求并调用[服务端逻辑](../../apps/web/src/server)。                                                                                                                                   |
| 网页样式         | [globals.css](../../apps/web/src/app/globals.css)按层叠顺序引入[全局样式](../../apps/web/src/app/styles)。[自主实践页](../../apps/web/src/app/growth)使用同目录的 CSS 模块。                                                                                                       |
| 控制台与自主实践 | [控制台](../../apps/web/src/app/dashboard)页面负责联动各面板，习惯洞察和机会更正各有组件。[自主实践](../../apps/web/src/app/growth)按页面流程、表单和 API 请求拆分。                                                                                                         |
| 对话写入         | [assistant-execute.ts](../../apps/web/src/server/assistant-execute.ts)管理事务与重放回执，[assistant-habit-actions.ts](../../apps/web/src/server/assistant-habit-actions.ts)处理习惯操作，[work-evidence-store.ts](../../apps/web/src/server/work-evidence-store.ts)写入成长证据。 |
| 目标与计划       | [goal-service.ts](../../apps/web/src/server/goal-service.ts)管理目标聚合与计划版本，[assistant-goal-command.ts](../../apps/web/src/server/assistant-goal-command.ts)授权 AI 目标提议，[goal-progress.ts](../../packages/core/src/goal-progress.ts)统一计算进度。                   |
| 目标界面         | [Web 目标面板](../../apps/web/src/app/dashboard/goal-panel.tsx)、[Windows 目标视图](../../apps/desktop/ui/goals.js)和[微信目标模块](../../apps/wechat-miniapp/pages/index/goals.js)均读取同一后端结果。                                                                            |
| 习惯进度         | [habit-progress.ts](../../packages/core/src/habit-progress.ts)实现输入校验、自评证据整理、进度计算和复查时机。                                                                                                                                                         |
| Windows 与微信端 | [Windows 界面](../../apps/desktop/ui)的 `app.js` 管工作台，`account.js` 管账号和习惯。[微信首页](../../apps/wechat-miniapp/pages/index)从 `index.js` 注册页面，由同目录模块处理各功能。                                                                                      |

人工审查使用以上源码。Next.js 生成供浏览器加载的生产资源。

## 本机启动（PostgreSQL 需要先安装、启动并创建数据库）

环境：Node.js 22+、npm 10+、PostgreSQL 16+。示例以 Windows PowerShell 为例：

```powershell
git clone https://github.com/konxing/StepMark.git
cd StepMark
git checkout main
npm ci
Copy-Item apps/web/.env.example apps/web/.env
# 编辑 apps/web/.env，设置你的本地数据库 URL、RATE_LIMIT_SECRET、APP_ORIGIN 等
npm run db:generate
npm run db:deploy --workspace @stepmark/web
npm run db:seed --workspace @stepmark/web
npm run dev
```

开发地址为 http://localhost:3000。通过 `/login` 登录，打开 `/dashboard` 查看习惯，或进入 `/assess` 进行实验性题目。

Windows 安装向导会将首次填写的本机账户设为管理员。已有部署可在服务端环境文件中将 `STEPMARK_ADMIN_EMAIL` 设为一个可登录的邮箱，并重启服务。管理员在「账户与设置 → 添加用户」填写邮箱和初始密码。网页自主注册关闭，微信小程序只接纳已有绑定的账号。[部署与首次建号](../../docs/architecture/DEPLOYMENT.md)

**不要将示例密钥直接用于正式环境，环境文件不得提交到 Git。**

微信：使用微信开发者工具导入 `apps/wechat-miniapp`，在项目设置替换正式 AppID，并填写 `config.js` 的 HTTPS API 域名。后端 AppSecret 只存在于服务器环境变量，且要在微信后台登记合法域名。

## 检查与性能验证

```bash
npm run test
npm run db:generate
npm run typecheck
npm run test:integration --workspace @stepmark/web   # 创建、迁移并回收隔离 PostgreSQL
npm run build
npm run audit:prod
node apps/web/scripts/perf-http.mjs                   # 需要先启动本机服务
```

性能脚本只对本机公开只读 URL 发请求，输出延迟 p50/p95 与错误率；它不能替代正式并发压测。

## 上线前必须完成

在生产环境对外开放登录前，按安全门槛完成 TLS、域名、隐私、限流、CSP、数据库权限、备份恢复、邮件投递和性能的独立审查。[安全门槛](../../docs/architecture/SECURITY.md)

## 关键研究原则

**习惯完成率 ≠ 习惯自动化 ≠ 能力。** 任务原始分不是标准化能力分；跨时间比较须有独立测试、量表校准及误差分析。详见 [研究公式](../../docs/research/RESEARCH_AND_FORMULAS.md)。

**公开数据研究进展（2026-11-13）：** 已用真实 OSF 习惯数据、Harvard Dataverse ICAR 认知作答及 ASAP 2.0 人工评分英语作文执行独立离线验证，并使用 PERSUADE 2.0 四题教学子集研究论证标签识别。结果与明确的失败/适用边界见 [P2 真实写作与论证验证](../../docs/research/P2_WRITING_AND_ARGUMENT_RESULTS_2026-11-13.md) 和 [ICAR 认知研究结果](../../docs/research/ICAR_VALIDATION_RESULTS_2026-11-13.md)。PERSUADE 2.0 数据仅允许遵守其 **CC BY-NC-SA 4.0 非商业许可** 的研究用途；不得并入商业生产模型。**所有研究模型均未作为正式能力分数上线。**

## 未来与 AI Chat Web 的对接

保留 `ExternalIdentity` 用户映射及独立身份边界；将通过授权的 OIDC / 后端互信令牌读取有用户同意的能力摘要。**尚未改动 AI Chat Web。**

License: Apache-2.0. 引入任何第三方认知测验或量表前另行确认许可。

## 数学模型 v0.2

习惯洞察：`GET /api/v1/habits/:id/insights` 只返回用户本人的完成率、Wilson 区间、先验公开的 Beta(1,1) 平滑预测以及最近的实验自动化指数。请勿将“完成率 / 平滑预测 / 自动化程度 / 能力值”混为一个分数。

研究模块：`packages/core/src/adaptive.ts` 和 `longitudinal.ts` 实现贝叶斯 EAP、自适应选题和考虑时间/测量误差的状态空间滤波；现有四道演示题未经校准，**不会**启动这些算法。全部假设、公式和文献见研究文档第 10 节。

## 新增：习惯形成进度与低频复查（实验性）

- 控制台执行一次习惯后，可以选择一个自然启动等级，也可以不填；可附 600 字以内感受。未提交文字仍不影响行为记录。
- 通过“查看记录 / 习惯成长进度”显示 0–100 实验性进度条。重复次数只是部分信号；文字或自评才能提供自动化程度证据。示例：20 次且轻微纠结 ≈33%，90 次且跨时间多次自然启动 ≈91%（均不是科学阈值）。
- 形成较稳定的候选习惯进入“维护观察”，应用内会低频提示复查，用户可关闭。**未启用微信订阅消息或自动推送**。
- AI 是可选的异步服务。用户勾选同意且服务器配置了可用的 AI 服务时，这条感受才会排队等待分析。只设置服务端 `DEEPSEEK_API_KEY` 即可选用 Flash；其他服务商使用一组完整的 `AI_HABIT_*` 配置。
- Windows 发布服务启动共享 Worker，负责消化获授权的待分析感受。开发环境可运行 `npm run fit:jobs --workspace @stepmark/web`。AI 结果是带原文引句的暂定分类，正式评分仍使用独立测量。
- 用户数据导出覆盖个人感受原文和可审计的 AI 分类结果；账户删除级联清除个人感受。
- 详细公式、参数和局限：`docs/research/RESEARCH_AND_FORMULAS.md` 第11节。数据库迁移使用 `db:deploy`，不可在生产使用 `db:push`。

## 习惯复查与隐私控制 v1.1（2026-11-11）

- 记录每日机会时区分三态：**已执行**、**出现机会但未执行**、**当天没有触发机会**。最后一种不进入执行率分母，也不会直接降低习惯进度。一个每日机会只登记一次；如果状态填错，当前 API 会拒绝用不同内容覆盖（409），需要在未来专门实现安全的更正流程。
- 服务端 `GET /api/v1/habits/due` 会批量检索**当前用户**需要复查的活跃习惯，只返回最多 10 条。网页控制台和微信小程序主页在进入时显示复查入口，**不会自动发推送**。后端批量统计机会数并读取有上限的最近感受，避免每个习惯触发多条数据库瀑布查询。
- v1.1 复查策略：自然启动程度近期有显著下降时约 6 天复查，维持稳定时约 28±2 天，其他情况约 7–14 天。算法是一套可调整的**产品调度策略**，不是科学预测得出的最佳周期；偶发漏做不等同习惯失效。
- 最近感受可查看、撤权和删除。撤权会清除派生标注、取消所属后台任务并拦截晚到写回。回执说明文本是否可能已发给供应商。旧版无法识别归属的处理中请求会提示等待状态确定。
- 微信 `wx.request` 不支持标准 `PATCH`；复查设置和 AI 授权撤回在小程序使用 `PUT`，网页仍可使用 `PATCH`。两个方法都使用相同的多用户所有权检查。
- 新增相应 PostgreSQL 集成测试：三态分母统计、跨用户复查列表、感受权限与撤回、处理中不可取消、微信 PUT 兼容。请以最新 GitHub Actions 结果判断当前分支是否通过。

## 公开研究数据与 AI 测试交接（2026-11-28）

后续 AI 请先读取 [数据获取与测试指南](../../docs/research/OPEN_DATASET_TEST_GUIDE_2026-11-28.md)、[机器可读清单](../../docs/research/datasets/open-dataset-catalog-2026-11-28.json) 与 [实际收集的 CC0 行为汇总 CSV](../../docs/research/datasets/openneuro-learning-habits-aggregate.csv)。明确区分已取得数据、许可核实但未下载、许可待核实、合成样本与已经独立验证的模型。真实用户/研究被试的原始记录不提交到公开仓库；第三方数据适用各自许可，不自动适用 Apache-2.0。AB 卷已移出默认对话成长流程，但旧答题记录、可选练习和研究门槛保留。

## 研究数据集验证（2026-11-11）

已新增**可复现的真实公开研究数据基准**，与正式用户数据库完全隔离。

- **已运行的外部数据：** HabitApp 研究的 `core_table.csv`，GitHub commit 与 blob SHA 固定；自动核验文件完整性、133 位参与者的 1,056 条实验条件记录，并进行参与者内条件配对比较。查看 [研究数据目录与校验协议](../../docs/research/DATASETS_AND_VALIDATION.md)。
- `node packages/core/scripts/validate-habitapp.mjs`：在可信研究环境按固定版本下载约 59 KB CSV，检查来源并只输出聚合指标；不把原始参与者数据放入项目或生产数据库。
- 独立 GitHub Actions `research-data.yml`：实际运行公开数据校验，**与主应用构建 CI 分离**，避免公共研究服务器临时不可用影响用户功能。
- `packages/core/src/validation.ts`：长期自动化指数的时间前推检验，对每个参与者用前 70% 观测拟合、后 30% 测试，比较常数/最近观察/渐近曲线的真实预测误差、缺失率和个体覆盖率。
- `node --import tsx packages/core/scripts/evaluate-longitudinal.mjs --input /private/data.csv --manifest /private/rights.json`：本地离线数据适配器；要求真实的独立自动化指标、许可和来源确认、SHA256 匹配，不对外上传参与者原始数据。**更新于 2026-11-12：已通过独立 GitHub Actions 取得两套 OSF 纵向自动化数据并完成研究用途的时间前推验证，详见研究文档第 11 节；仍未校准产品习惯进度条。**

注意：**真实行为次数配对分析已经完成，但它不能校准 StepMark 的 0–100 习惯进度。** 正式调节该进度的参数，需要独立的长期习惯自动化数据，不能用没有对应量表的健身或实验次数去拟合。

## 习惯记录安全纠错（2026-11-11）

- `GET /api/v1/observations?habitId=UUID` 返回当前用户最多 60 条记录，新增 `revision` 字段。
- `PUT /api/v1/observations/:id` 要求 `{ "expectedRevision": 0, "eligible": true, "completed": false }`；使用原子版本检查和事务内追加更正历史。并发陈旧版本返回 409，跨用户记录返回 404；网页要求同源校验，小程序使用 bearer token。
- 不允许将关联了感受记录的执行事件改为未执行或无机会，除非用户先删除对应感受，避免污染已有自动化证据及第三方 AI 授权。
- 同一机会以状态为幂等判定依据，客户端稍晚重试不会因时间戳不同返回虚假冲突；真正的改状态必须走 PUT。
- Web 控制台、小程序的近期记录均提供状态纠错入口；修改历史仅保存在后端，不向其他用户展示。使用新增的 Prisma SQL 迁移后方能启用。
- 新增 PostgreSQL 集成测试涵盖同源、跨用户、无效状态、并发版本竞争、审计记录、汇总统计与关联感受保护。此功能未单独通过真实微信设备与生产压力测试。

## 更正证据可查看、可导出（2026-11-11）

- `GET /api/v1/observations/:id?offset=0`：验证用户身份和记录归属后返回事件当前状态、最新 20 条更正明细及 `nextOffset`，按更正版本倒序分页。禁止跨用户读取，归档习惯的历史仍可读取。响应 `private, no-store`。
- 更正历史明细包含旧状态、新状态、修改版本、来源和时间；网页和微信小程序均在“最近记录”处提供查看和逐页加载，不必手动访问 API。
- `GET /api/v1/account/export?kind=corrections&offset=0`：在原有账号导出中增加完整审计记录；`kind=events` 现在包含当前 `revision`。网页“导出 JSON”自动涵盖 `corrections`。
- 不增加能力分、不伪造习惯完成次数，不导出其他用户的修改记录。账户删除时更正历史随习惯事件级联删除。

## 独立思维测验与跨时间证据 v1（2026-11-11）

- 新增两套**原创、题目不重复**的逻辑推理短卷，每卷 6 题；覆盖条件推理、论证与证据、数量与比例三个类别，每类 2 题。原有 4 道演示题仍在后端保留；可选测评页面使用独立 A/B 卷，2026-11-28 起不作为默认对话成长流程。
- 新增 `Task.formCode`、`skillCode`、`formOrder` 与正式 Prisma SQL 迁移。种子脚本幂等创建 12 道新题，历史作答保留。必须执行 `npm run db:deploy --workspace @stepmark/web`、`npm run db:seed --workspace @stepmark/web` 后使用。
- `GET /api/v1/assessment-forms`：返回仅属于当前用户的批次完成情况、分类证据、复测开放时间和（双卷完成后）原始正确率差异；只有整卷完成才返回逐题答案和解析，所有响应禁止缓存。
- `GET /api/v1/tasks?construct=reasoning.logic&form=logic-a-v1`：仅返回当前用户未完成的本卷题目，题目答案在测验结束前不可通过此接口读取。B 卷使用 `logic-b-v1`。
- `POST /api/v1/assessments`：新题卷答题只确认保存，不提供即时对错或解析。B 卷必须完成 A 卷，且自 A 卷最后一次提交起至少间隔 **7 天**；服务端对直接提交 B 卷同样执行限制。
- Web `/assess` 提供选卷、进度、可复测时间、完整卷后的逐题解析、按题型的描述性证据及两次原始正确率对照。
- **科学限制：** 两卷仅覆盖类似类别，尚未心理测量学等值，不能声称“平行卷已校准”；每类仅 2 题。原始正确率差异不等于能力变化，完成习惯也不能直接提高能力值。请勿向用户显示能力百分位/诊断。
- 覆盖多用户隔离、答案不提前泄露、间隔限制、防接口绕过、一次性提交与报告私密性的数据库集成测试；不替代人体试验、专业量表校准或人工题目审校。

## 推理专项训练 v1（2026-11-12）

- 新增 **独立训练题库**：条件推理、论证与证据、数量与比例各 5 道原创训练题，共 15 道。正式 A/B 卷仍保持原题，训练题绝不进入 `Task` / `AssessmentAttempt` / `AbilityEstimate`。
- `GET /api/v1/practice[?skill=conditional|evidence|quantitative]`：身份验证后按个人最近完成的正式测验中答错较多的类别推荐一道**不同于 A/B 卷**的训练题。训练题可给提示，但读取响应不包含答案或解析；没有完整测验时提供通用训练。
- `POST /api/v1/practice`：提交 `{itemId,selectedKey}`；服务端校验正确答案，并在训练完成后返回详细解析；严禁从客户端提交分数。每个用户每题按 UTC 日只能记录一次，有服务端限流、CSRF 保护及数据库唯一约束。
- `/practice`：浏览器端低负担的自主训练入口，可切换类别、显示具体错题线索、完成一道题后直接进入下一题。训练不是正式量表，不能据此认定能力提高。
- `PracticeAttempt` 使用单独的 PostgreSQL 迁移和个人数据导出 `kind=practice`，账户删除时级联清除。上线前必须运行 `npm run db:deploy --workspace @stepmark/web`；本功能无研究参与者招募，也不收集第三方公开数据的个人记录。
- 单元与多用户数据库测试验证原创题库、推荐算法、答题不泄露、跨用户隔离、重复提交、CSRF、非法输入、数据导出、账户删除及不污染正式能力记录。微信端目前尚未增加训练 UI。

- 微信小程序首页同样提供按类别练习、服务端推荐、单题作答和即时解析入口。进入页面不会额外自动请求训练数据，用户打开训练区后才加载；微信官方真机仍需单独验证。

- 两份独立测验完成后，原始正确率对照还会展示 A/B 卷之间的**本人训练次数**。这是对练习效应和测量解释的必要背景，不用于计算能力分，也不能推断训练的因果效果。

## Psychology-informed retrieval practice v1.1 (2026-11-12)

- A published literature review (Dunlosky et al. 2013) rated practice testing and distributed practice as broadly useful learning methods; Cepeda et al. (2006) showed interval choice depends on retention horizon. StepMark now schedules **unassisted retrieval reviews**, favoring due previously seen tasks over new questions.
- Transparent **heuristic** intervals for successive independent correct retrievals: 1, 3, 7, 14, 28 UTC days. Wrong, hinted or legacy-unknown attempts restart next-day review. These values are **product defaults, not a validated psychological equation or individual optimum**; they do not estimate memory retention probability.
- Browser and WeChat training interfaces now expose hints **only on request**; `POST /api/v1/practice` records `hintUsed`. Prior attempts without hint evidence use `NULL` (unknown), NOT "no hint". User export `kind=practice` includes assistance. **A/B forms and ability scores remain unchanged.**
- The system never requires a daily check-in or sends automatic reminder notifications. `GET /api/v1/practice` returns the next suggested UTC review date when no item is due. Database migration `20261112105000_practice_hint_used` is required on upgrades.

## OSF 真实纵向数据校验进展（2026-11-12）

**研究基准已完成两套真实纵向数据的独立验证，软件本身尚未完成心理学效度认证。**

- **Fiorella 2026（习惯形成）：** 从 https://osf.io/zty5s/ 下载经 SHA-256 核验的匿名研究 ZIP，读取 **175 人 / 9,416 条逐日记录**。按四题/两题/单题自动化评分方式分开，用个人前 70% 的记录预测后 30%，比较最近一次评分、线性、平方根、对数及渐近模型。详见 [运行结果](https://github.com/konxing/StepMark/actions/runs/43216575378)。
- **Edgren 2025（习惯减弱）：** 从 https://osf.io/sngu4/ 取得 **194 人 / 16,490 条**研究数据；11,767 条有自动化评分、4,723 条缺失。按四类行为进行未来测量误差比较，数值和建模边界见 [运行结果](https://github.com/konxing/StepMark/actions/runs/43217109227)。
- **研究数据隔离：** 所有原始参与者记录只在独立、临时 GitHub Actions 环境里下载并处理；不提交 CSV/ZIP 到仓库，不进入应用数据库，不向用户前端提供参与者级数据。数据复用许可需独立核实。
- 研究复现：`packages/core/scripts/validate-fiorella.mjs`、`validate-edgren.mjs` 以及各自的独立 Actions 工作流。完整数据来源、哈希、不同量表分层和对比结果：**[研究数据与校验文档](../../docs/research/DATASETS_AND_VALIDATION.md#11-verified-osf-longitudinal-datasets-and-executed-benchmarks-2026-11-12)**。

**重要：** 新结果不支持给所有用户使用一个固定习惯成长曲线；StepMark 的 0–100 视觉进度仍是实验性产品规则。未用公开参与者数据直接计算任何真实用户的能力值。AI Chat Web 未改动。

### 第三份真实研究数据：触发情境与缺失值

[Edgren b69gp](https://osf.io/b69gp/) 的 16,490 条逐日记录已验证：3,581 条明确没有遇到触发情境、3,328 条遇到一次、2,869 条遇到多次，6,712 条缺失该项回答。**缺失值不等于没有触发情境，没有触发情境也不等于执行失败。** 该研究追踪风险行为减量，不能直接代表正向习惯养成。[可复现运行记录](https://github.com/konxing/StepMark/actions/runs/43218180138)；源码与哈希见研究文档第 11 节。

### 第三项研究更新：缺失数据敏感性分析

HABIRUPT 2026 真实 RCT 的 313 人、26,605 条逐日记录已在独立 CI 完成来源和量表验证。研究工具进一步提供 0–4 量表上的**极端缺失结果上下界**及第 1 周、中间 4 周、最后 1 周缺失率对照，单元与研究 CI 均可复现。研究表明必须把“用户没有反馈”与“用户感到不自然”严格区分，**不允许拿缺失值直接扣习惯成长进度**。这不是正式用户数据，也不能推定因果效果或习惯百分比效度。详细数字和复现链接见 [研究报告第13节](../../docs/research/DATASETS_AND_VALIDATION.md#13-missing-outcome-sensitivity-and-attrition-audit-for-the-2026-rct-2026-11-12)。

### 习惯进度：历史证据与证据新鲜度分开显示（2026-11-12）

- 已修复一个由“最近90天评分窗口”导致的虚假进度回落：长时间没有新日记**不会自动改变上次有证据支持的进度数值**。
- 进度页现在单独返回 `evidenceStale` 和 `lastRatingAt`。距离最后一次有效自然启动评分超过 **45天**，网页和小程序提醒“历史证据已过时”；这不代表养成度下降，也不代表当前状态稳定。
- 45天只是为了避免沉默数据被误解而设的产品提示阈值，非心理学常模或验证过的最优提醒间隔。
- 只读取每个习惯最近的有限数量历史评分，并使用既有归属限制和数据库索引；不会为了恢复历史评分把全部事件发送到用户页面。
- 新增数学单元测试及真实 PostgreSQL 多用户集成测试：190天没有新评分也会保留上次有证据的进度，用户关闭提醒后仍可看见历史进度，但不受自动复查打扰。

## 聊天优先的 AI 习惯记录 Alpha（2026-11-12）

现在 Web `/dashboard` 和微信小程序首页都优先显示“AI 成长助手”。用户可自然表述：

- “帮我添加一个睡前阅读10页的习惯” → 模型提出创建意图，服务器核验明确的请求后才写入本人习惯。
- “今天完成了睡前阅读，开始时完全不用思考” → 服务器记录当天机会；若模型提供与原话一致且足够可靠的引句，会**另存 AI 暂定自然启动分类**，不能冒充用户亲手打出的 0–4 评分。
- “今天睡前阅读没有触发机会” / “有机会但没做” → 分别记录无触发机会或执行失败；无触发机会不进入完成率分母。
- “查看睡前阅读的习惯进度” → 由服务器汇总执行次数和有证据支持的实验性进度，AI 不得自报能力加分。

**如何实际启用：** 在 `apps/web/.env` 配置 `AI_ASSISTANT_PROVIDER`、`AI_ASSISTANT_MODEL`、`AI_ASSISTANT_API_KEY`（仅服务端，供应商只支持 OpenAI/OpenRouter 固定 HTTPS 域名）。如果沿用已经配置的 `AI_HABIT_*` 模型/密钥，服务端支持回退；模型必须支持 JSON-object 响应格式。用户必须明确开启“同意将本次文字和习惯名称发送给 AI 服务商”后才能发送请求。不配置模型时不会假装已经与 AI 对话，手动管理入口仍可使用。

**安全边界：** 后台只接受有限的结构化意图，不接受模型提供任意 SQL、任意表、任意用户 ID 或能力分数；写入前复核原始文字、身份和已有习惯归属。对模糊、提问、含混日期或多习惯的情境，先澄清。用户可在已有的更正历史中审查和改正录入错误。相同 `requestId` 使用事务与用户级唯一约束消除网络重试造成的重复记录。普通闲聊不持久化；实际写入的短期回执不包含聊天原文，并通过 HMAC 防止猜测短文本。

**当前限制：** 这是以单条消息为决策依据的**受控 AI 对话 Alpha**，没有跨重启长期聊天记忆，也还不能用聊天直接修改所有功能。例如复杂的跨天批量回填、任意账户修改和能力测评分数更新均未开放。AI 本身的应答延迟取决于供应商，网络超时上限约 12 秒；当前仅保证提示处理中，未进行生产实际响应时延验收。

**手机适配：** 小程序已将聊天放在首页最前面，次要表单与专项训练折叠，加入安全区、窄屏输入框和纵向聊天区。静态 WXML、数据绑定、微信请求方法与移动样式约束加入 CI。**通过静态检查不等于微信真机视觉验收**，发布前请按 `docs/architecture/MOBILE_QA.md` 实际测试。

**维护和隐私：** 新迁移 `20261112170000_assistant_actions` 必须使用 `db:deploy` 应用；将 `npm run db:prune --workspace @stepmark/web` 配置成可信服务器的每日定时任务，过期删除 30 天前操作回执。账户导出包括本人短期回执（不包含消息摘要），账户删除时级联移除。聊天外传涉及第三方个人数据处理，正式上线前需完成法律告知、撤回及数据保留策略。

## 2026-11-14 evidence-safety and external validation upgrade

- `habit-progress-v2` prevents even high-confidence AI-coded diary text from silently counting as a user's direct initiation rating, increasing habit progress or delaying a maintenance review. Web and WeChat now distinguish direct feedback from provisional AI annotations; no personal data were deleted. [Policy and regression tests](../../docs/research/HABIT_PROGRESS_V2_AI_EVIDENCE_2026-11-14.md).
- New research-only [prospective forecast calibration evaluator](../../docs/research/FORECAST_CALIBRATION_AUDIT_2026-11-14.md): pre-outcome frozen reference, event-level de-duplication, Brier skill, uncapped log-loss failure flags, fixed bins, out-of-time diagnostics and byte-pinned local CSV adapter. It is **not** an online prediction-ability test or validated percentile.
- Successfully executed a new CC BY-NC 4.0 [openESM Hasselhorn Study 2](../../docs/research/OPENESM_BURDEN_BENCHMARK_2026-11-14.md) **noncommercial** longitudinal aggregate benchmark: 282 participants, 11,844 harmonized rows; coded compliance 74.81% (week 1) versus 70.60% (week 2). Participant-level paired late-minus-early difference −0.0420 with exploratory 2,000-draw bootstrap interval [−0.0606, −0.0228]. No participant-level records are stored in this repository, and **no causal conclusion** about user prompt frequency is drawn.
- The new research tools do not change live capability estimates or the database schema. No claim of psychological assessment validity, population norms or automatic habit-formation probability is made.

## 2026-11-15 follow-up: direct evidence consistency and no-hindsight forecast audit

- Direct user-rated habit reflections are now filtered **in the database before pagination**; an AI-only diary flood cannot hide prior confirmed ratings. Web dashboard, due-review service and AI conversation progress are aligned. API reports separately the historical count of completed AI-only annotations. Integration tests cover cross-user isolation and long histories.
- Undated chat reflections no longer attach themselves to today's completed event. Today/yesterday attribution must match the user's words, or the message is stored without event attribution (or clarified if contradictory).
- A new research-only [time-only automaticity holdout](../../docs/research/TIME_ONLY_VALIDATION_2026-11-15.md) addresses future-information leakage: previous repetition-trend study comparisons inadvertently conditioned on observed future repetitions, which a true forecast could not know. The new retrospective day-only benchmark has been run on pinned Fiorella 2026 source data. A last-rating baseline beat linear elapsed-day predictions in **all three independent automaticity measurement variants** (76, 52, and 47 analyzed people, not pooled). These are **not** user-level habit growth models, clinically validated forecasts or a reason to change the 0–100 heuristic.

## 2026-11-15 psychometric research extension — new real item-response benchmark

A new [binary item-quality research module](../../docs/research/ITEM_QUALITY_AND_NEW_PUBLIC_DATASETS_2026-11-15.md) computes per-form observed response coverage, item correct proportions, _corrected item/rest_ correlations and response-time summaries, carefully distinguishing recorded omissions from unadministered items. The repository now includes an exact-revision, blob-verified, ephemeral external audit of the [MaRs-IB 2023 matrix reasoning data](https://github.com/ndawlab/mars-irt). [Verified research CI](https://github.com/konxing/StepMark/actions/runs/43722381695): 341 people, three short forms, 36 items, 4,092 event rows and 56 explicit missing answers. The audit correctly reported **insufficient evidence for its predeclared per-form sample gate**; this external source cannot calibrate StepMark's unrelated original A/B items. No private participant rows were committed or imported into production.

## 2026-11-15 research measurement platform v1 (research-only)

A new [evidence-first research measurement platform](../../docs/research/RESEARCH_MEASUREMENT_PLATFORM_V1_2026-11-15.md) adds a source-rights and checksum gate, deterministic synthetic 1PL/2PL parameter-recovery benchmarks with person-disjoint holdout, exploratory anchor-matched DIF diagnostics, paired-form order contrasts and practice-adjusted reliable-change _research formulas_. New tests run in core CI. These modules are **not exported as the production core API** and do not modify user scoring, Prisma data, A/B forms, or live habits. External data licensing, true StepMark form equivalence and individual validity remain unestablished. Run `node --import tsx packages/core/scripts/run-oracle-research.mjs` for an aggregate-only synthetic demonstration.

## 2026-11-16 research-only evidence gates

The independent [MaRs-IB per-person predictive benchmark](../../docs/research/RESEARCH_ITEM_HOLDOUT_V1_2026-11-16.md) now compares within-form pooled versus item-specific probability baselines with a byte-pinned rights gate. A separate [counterbalanced A/B experimental audit](../../docs/research/COUNTERBALANCED_FORM_AUDIT_2026-11-16.md) decomposes raw form contrast and second-session effects **only in a future independently randomized study**. Neither module is exported through the production core barrel, and neither changes user scoring, API contracts or database schema. Current original A/B forms still lack equating and adequate independent calibration.

## 2026-11-17 evidence robustness and original-test study planning

Two research-only, non-production updates are available: [ICAR target-allocation sensitivity](../../docs/research/ICAR_VALIDATION_RESULTS_2026-11-13.md) and the [StepMark original six-item form independent validation protocol](../../docs/research/STEPMARK_ORIGINAL_ITEMS_CALIBRATION_PROTOCOL_2026-11-17.md). The pinned ICAR test held trained parameters constant and found small positive 2PL-vs-1PL Brier effects in three **dependent** item-target allocations (+0.002021/+0.001718/+0.001757); it is not an independent replication. A reproducible Monte Carlo research tool now stress-tests assigned study size, item count, missingness and null false positives, but no real StepMark participants were sampled and no StepMark ability-validity claim was made. Production APIs, user scores and Prisma schema are unchanged.

## 2026-11-17 private research bank vault (offline only)

Added authenticated [AES-256-GCM bank sealing and inspection](../../docs/research/PRIVATE_RESEARCH_BANK_ADMISSION_2026-11-17.md), with optional explicitly requested private local unsealing, plus externally pinned three-role Ed25519 review signatures. CLI works only on paths outside the public git working tree, never pushes private item material into production, and all review/validation gates remain blocked absent independent empirical evidence. No new live assessment forms, migrations, or changed user scoring.
