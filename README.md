# StepMark / 个人能力与习惯成长平台

StepMark 帮你记录习惯、推进目标，并用可回查的任务表现观察能力变化。Web、Windows 工作台和微信小程序共用后端。可以在对话中记录真实行动、核对证据与调整计划，也可以在对应页面查看和更正记录。

## 安装和配置

1. 打开 [Windows Desktop 构建](https://github.com/konxing/StepMark/actions/workflows/desktop-windows.yml)，在目标提交对应的成功运行中下载 `StepMark-Windows-Full-x64-unsigned-preview` 并解压整个包。
2. 运行 `StepMark-Setup.exe`。选用 PostgreSQL 16 或更新版本，按需配置 AI，核对安装计划后执行。升级时先停用连接目标数据库的服务并确认备份。
3. 在完成页启动服务。管理器接管网站和后台 Worker，就绪后打开 [本机网页](http://127.0.0.1:8080)。日常可直接从管理器启停。在已配置公网回源的目录启动时，管理器会询问是否以公网回源模式启动。

CI 下载项为未签名的测试预览。需要 Windows 工作台时，下载同次运行中的 `StepMark-Windows-Local-unsigned-preview`。源码 ZIP 用户可选同次运行中的 `StepMark-Windows-Setup-x64-unsigned-preview`。 [Windows 安装、升级和管理器](deploy/windows/README.md) · [桌面客户端](apps/desktop/README.md)

Windows 向导和网页均可配置服务端 AI。工作台和习惯分析可共用或分别设置模型。Windows 向导支持配置导入和连接诊断。 [AI 服务配置](deploy/windows/setup/AI-PROVIDERS.md)

管理员可在网页「账户与设置 → 添加用户」。微信小程序当前接纳已有绑定的账号，微信身份与邮箱账户需分别管理。维护小程序时，用微信开发者工具导入客户端，设置 AppID，在 `config.js` 配置后台登记的 HTTPS 域名，并将 AppSecret 保存为服务端环境变量。 [部署与首次建号](docs/architecture/DEPLOYMENT.md) · [微信客户端](apps/wechat-miniapp)

## 使用和评分边界

- 习惯详情支持查看养成分、执行记录、本人自评和复查状态。养成分是结合实际重复次数与近期启动感受的启发式指标。
- 目标计划可分阶段并保留修订历史。对话给出的调整草案需要确认后保存，已完成阶段会保留。
- 能力估计基于可比较任务与可回查的表现材料。证据达到门槛的子项分别展示，综合分需要所需子项覆盖。练习预测单独标明，能力估计采用尚待外部校准的工程参数。 [能力成长与当前口径](docs/validation/ability-growth-2026-12-07.md)
- 证据记录、个人上下文和后台研究各自遵循相应的授权。研究引擎输出保留研究用途限制。 [研究原则与公式](docs/research/RESEARCH_AND_FORMULAS.md) · [研究数据与许可](docs/research/datasets/README.md)

## 从源码开发

根目录使用 Node.js 22 或更新版本。Windows 完整安装包构建使用部署说明中的固定工具链。先安装、启动 PostgreSQL 并创建开发数据库，再执行：

```powershell
git clone https://github.com/konxing/StepMark.git
cd StepMark
npm ci
Copy-Item apps/web/.env.example apps/web/.env
# 在 apps/web/.env 设置开发数据库 URL、RATE_LIMIT_SECRET 和 APP_ORIGIN
npm run db:generate
npm run db:deploy --workspace @stepmark/web
npm run db:seed --workspace @stepmark/web
npm run dev
```

开发入口为 [本机开发网页](http://localhost:3000)。本地类型检查与核心测试使用 `npm run typecheck` 和 `npm test`，完整验证入口见 [GitHub 工作流](.github/workflows)。对公网开放服务前核对 [部署安全门槛](docs/architecture/SECURITY.md)。

## 源码和验证记录

| 范围 | 入口 |
| --- | --- |
| 页面、API 与服务端 | [Web 页面](apps/web/src/app) · [API 路由](apps/web/src/app/api/v1) · [服务端逻辑](apps/web/src/server) · [数据库迁移](apps/web/prisma/migrations) |
| 桌面和微信界面 | [Windows 工作台](apps/desktop/ui) · [微信首页](apps/wechat-miniapp/pages/index) |
| 计算与契约 | [TypeScript 核心](packages/core/src) · [C17 习惯拟合](packages/core/native) · [Rust 研究引擎](packages/core/native-research) · [共享契约](packages/contracts/src) |
| 架构与项目记录 | [架构文档](docs/architecture) · [验证记录](docs/validation) · [练习扫描测量](docs/validation/ability-practice-scan-2026-12-07.md) · [历史版本与验收](docs/validation/readme-history-through-2026-12-07.md) |

许可证为 [Apache-2.0](LICENSE)。外部量表和研究数据遵守各自许可。
