# Windows Setup 验收记录

本地验收基线为 `d2d83771ce1237eacf4a0832798b16352cd1366e`，工作区包含本任务的实现。环境为 Windows 11 x64 build 26300、.NET SDK 10.0.404、Node 24.14.1、Next.js 16.4.6、Prisma 7.10.1、PostgreSQL 17.11、GCC 14.2.0、Cargo 1.100.1。所有写数据库的验收都由隔离脚本建立临时 PostgreSQL，核对环回地址、端口和数据目录。AI 验收使用模拟响应。

## 交付位置

| 交付物 | 路径 |
| --- | --- |
| 完整 Windows x64 预览包 | `dist/StepMark-Setup-Delivery-20261206-Manage/StepMark-Windows-Full-x64-unsigned-preview.zip` 和同目录 `.zip.sha256` |
| 已解压的完整包 | `dist/StepMark-Setup-Delivery-20261206-Manage/full/StepMark-Setup.exe`，运行时文件、校验清单、管理器和同源客户端安装器在同一目录树 |
| 独立源码向导 | `dist/StepMark-Setup-Delivery-20261206-Manage/setup/StepMark-Setup.exe` 和 `SHA256SUMS.txt` |
| 实际 WPF 截图 | `dist/StepMark-Setup-Screenshots-Final/01-welcome.png` 至 `09-rerun-no-writes.png`。包含输入错误、执行、完成和服务接管 |
| 追加 WPF 截图 | `dist/StepMark-Setup-Screenshots-Extended/`，包括实际数据库认证失败、服务停机、8080 占用、更换服务商后要求新 Key，以及升级备份空间与完成页 |
| PostgreSQL 图形引导 | `dist/StepMark-Setup-Screenshots-InstallerFinal/17-postgresql-installer-rejected.png` 和 `18-postgresql-installer-verified.png` |
| 含客户端版本的图形复检 | `dist/StepMark-Setup-Screenshots-Desktop/`，包括数据库检查、首装、服务交接及二次运行 |
| 已有安装图形复检 | `dist/StepMark-Setup-Screenshots-Manage/19-manage-existing-ready.png`，同目录包含历史库备份与迁移完成截图 |
| 本机首装及已有安装启动 | `dist/StepMark-Setup-Screenshots-Manage-Launch/`，包括 `08a-owned-service-ready.png` 和 `09-rerun-no-writes.png` |
| 可复现入口 | [构建脚本](build-setup.ps1)、[SDK 版本](global.json)、[解决方案](StepMark.Setup.slnx)、[Windows Desktop 工作流](../../../.github/workflows/desktop-windows.yml) |
| CI 下载项 | `StepMark-Windows-Setup-x64-unsigned-preview`、`StepMark-Windows-Full-x64-unsigned-preview`、`StepMark-Windows-Server-Manager`。本次产物在本地生成 |

完整 ZIP 为 308,247,445 字节（约 294 MiB），向导为 66,090,146 字节（约 63 MiB）。完整目录为 862,634,974 字节（约 823 MiB），包含 Node、Web 和 Worker 的运行依赖、原生产物、Prisma 迁移、同版本维护脚本和可选的桌面客户端 0.3.2 安装器。向导自包含 .NET 10.0.15。完整包运行只需可用 PostgreSQL。首次创建新数据库时还需要对此实例有建库和建角色权限的独立管理员账号。源码构建和已有库升级分别需要源码编译工具和 PostgreSQL 备份工具。

本地 ZIP 的 SHA-256 为 `0df3f35bf58c9ccc89e1b884d74b57cb00d54b7a7d012bf3d51ee260a1c368fe`。

当前版新增「管理已有安装」。使用锁定的 .NET SDK 执行 `dotnet publish` 并嵌入上一版的可信清单 SHA-256，复用已核验的 22,693 个发布文件，含数据库引导所需文件、Web、Worker 和客户端。完整包和独立向导使用同一个新编译的 exe，发布文件内容均重新核对。

## 定向验收

以下命令在仓库根目录运行，表中另有说明的除外。

| 检查 | 实际入口 | 结果 |
| --- | --- | --- |
| SDK 锁定与 WPF 编译 | `dotnet restore StepMark.Setup.slnx --locked-mode` 与 `dotnet build StepMark.Setup.slnx -c Release --no-restore`（`deploy/windows/setup`） | 退出 0，0 警告、0 错误 |
| 状态机与进程 | `dotnet run --project StepMark.Setup.Tests -c Release`（`deploy/windows/setup`） | 退出 0。覆盖锁互斥、写入授权、失败停止、关键步骤延迟取消、损坏状态重建、配置保留和 UTF-8 子进程 I/O。强制终止专用测试安装器进程后，Job Object 回收了实际子进程。再次加载状态仍能识别未完成步骤，重试后校验通过 |
| 源码构建 CPU 限制 | 同一 .NET 测试入口，由真实 Windows 子进程查询所属 Job Object | 退出 0。本机 16 个逻辑处理器上，构建进程优先级为 BelowNormal，Windows 报告 25% CPU 硬上限。普通检查进程未设置同一上限。取消和回收测试通过 |
| 已有 PostgreSQL 服务身份 | 同一 .NET 测试入口 | 退出 0。从实际 Windows 命令行解析规则核对预期的 `pg_ctl.exe runservice`、服务名、数据目录，覆盖中文空格路径、同名不同程序、授权后实例变化和未注册服务拒绝 |
| 桌面客户端匹配与篡改拦截 | 同一 .NET 测试入口，使用封装清单和合成文件 | 退出 0。校验已安装文件的摘要，核对本机服务地址，拦截不匹配的已安装文件，以及已改变的随包清单和安装器 |
| 实际 Windows 客户端来源及配对 | 从基线提交的 [Windows Desktop 运行](https://github.com/konxing/StepMark/actions/runs/47341029181) 读取产物；用 `tar.exe`、`Get-FileHash`、经 MSYS2 仓库 SHA-256 核对的 7-Zip，及 `DesktopClient.ReadAsync`、`MatchesInstalledAsync`、`VerifyExecutableAsync` 核对 | 退出 0。GitHub 归档摘要与实际下载一致，归档内 NSIS 安装器匹配 CI 的 `SHA256SUMS.txt`。从安装器读取的主程序为 StepMark 0.3.2 Windows x64，摘要与新完整包的配对清单一致。真实客户端源码与基线提交中的目录相同 |
| 配套客户端实际启动 | `Get-FileHash -Algorithm SHA256` 核对从安装器解出的 `stepmark-desktop.exe`。为测试进程设置临时 `WEBVIEW2_USER_DATA_FOLDER`，用 `Start-Process -FilePath <客户端> -WindowStyle Hidden -PassThru` 启动，再用 Windows UI Automation 操作连接设置 | 退出 0。0.3.2 客户端渲染 WebView2 内容。进入「连接设置」后显示 `本机 · http://127.0.0.1:8080` 和可用的「在浏览器登录」按钮。确认使用测试数据目录，客户端正常关闭，前后均未创建本机登录凭据 |
| 本机服务未启动时的客户端登录提示 | 使用同一已核验客户端和临时 WebView2 数据目录。临时独占绑定本机 8080 端口且保持无监听，通过 Windows UI Automation 点击「在浏览器登录」 | 退出 0。客户端提示使用服务器管理器启动 `127.0.0.1:8080` 后重试，登录按钮恢复可用。客户端正常退出，释放临时端口，前后均未创建本机登录凭据 |
| Windows Desktop 产物衔接 | `node --test apps/desktop/scripts/verify-desktop.test.mjs`；用 `yaml@2.8.2` 解析工作流并核对产物名称、同批依赖和条件；执行 `build-setup.ps1 -ClientInstaller <文件>` 的预检 | 客户端检查 7 项通过，工作流配置解析通过。真实已校验安装器通过打包预检，错误提交、错误摘要和公网地址各自被拒绝。修改后的工作流尚未在远端运行 |
| 官方 PostgreSQL 安装文件 | `Get-FileHash -Algorithm SHA256 -LiteralPath <文件>`、`Get-AuthenticodeSignature -LiteralPath <文件>`，另调用 `PostgreSqlInstaller.VerifyAsync` | 退出 0。17.12-1 Windows x64 文件为 416,659,176 字节，SHA-256 与官方发布值 `23bc416a9fee380f0d9ba1969647e374b43c4f37ce8ae5762f2ea59350f49fbc` 一致。Windows 签名有效，发布者为 `EnterpriseDB Corporation`。[EDB 校验值](https://get.enterprisedb.com/postgresql/postgresql-17.12-1-windows-x64.exe.sha256) |
| 源码和发布包匹配 | 同一 .NET 测试入口 | 退出 0。通过无 Git 源码、CRLF/LF、额外和变更文件、二进制修改、缺可信 pin、受损发布包检查 |
| 实际源码快照匹配同批发布包 | `StepMark.Setup.Tests.exe --match-release-integration <源码根> <完整包根> <同批可信 pin>` | 退出 0，`Source/release match: OK`。无 Git 的实际源码快照与 22,691 个固定发布文件均通过清单校验 |
| 源码完整构建和重跑 | `StepMark.Setup.Tests.exe --source-build-integration <StepMark source acceptance 测试目录>` | 无 Git 中文空格目录。首次依赖、Prisma 和 C17 成功，GNU 链接器无法写入中文目标路径。使用兼容目标目录后重试，前三项跳过，Rust、管理器及 Web 构建成功。退出码 0，重试约 69 秒，含无改动复检和仅 Web 输入失效检查 |
| 源码单项输入及产物变化 | 同一 `--source-build-integration`，针对同一无 Git 测试副本 | 退出 0。无修改时所有步骤跳过。分别只改 Web 输入、锁文件、C17 输入、Rust 输入、C17 二进制。仅对应步骤失效，锁文件影响依赖、Prisma 和 Web。每个测试后还原原字节 |
| 真实 npm/Cargo 下载中断和取消 | `StepMark.Setup.Tests.exe --source-download-integration`（`deploy/windows/setup`） | 退出 0。临时环回仓库在真实 npm 包和 Cargo crate 响应中途断开，分别定位 `NPM_CI`、`RUST_BUILD`。取消另一条进行中的 npm 下载后，连接关闭，Windows 核对到该连接所属的 Node 子进程已退出。重试保留已验证 Rust 产物，无改动重跑没有重新请求依赖 |
| 数据库从零初始化、升级和失败恢复 | `node scripts/with-isolated-postgres.mjs <StepMark.Setup.Tests.exe> --database-integration`（`apps/web`，`STEPMARK_TEST_NODE` 指向 Node） | 退出 0。创建 SCRAM 专用角色和库、使用含特殊字符的密码、首次初始化和二次复检、账户存在检查、结构差异阻止。真实验证了备份可读性、运行写入阻止、备份失败先阻断、迁移失败时保留备份、修复后升级一次、旧 ID 保留，以及中断历史拒绝继续 |
| 备份恢复演练 | 同一 `--database-integration` 入口，PostgreSQL 与 `pg_restore` 17.11 | 退出 0。将模拟迁移失败后保留的归档事务性恢复到独立临时库 `setup_restore_drill`。以应用角色核对历史 UUID 和固定时间戳，并复核升级前的结构指纹、当前迁移和待迁移数。完成演练后原隔离库仍处于升级就绪状态 |
| 迁移清单和数据库服务锁 | `node scripts/with-isolated-postgres.mjs --migrate --seed node --test test/windows-setup-database.test.mjs`（`apps/web`） | 退出 0，2 项通过。覆盖 Prisma 30 项迁移、校验值和结构指纹、16 条公开初始化数据、互斥锁 |
| Windows 服务进程 | `node --test deploy/windows/deployment-contract.test.mjs deploy/windows/service-lifetime.test.mjs` | 14 项通过。覆盖 Web 与 Worker 联动、重复启动、错误 pin、进程回收与管理器所有权。合成 WinForms 验证还实际观察到根目录安装锁冲突返回 `setup-lock-busy` |
| 原生产物搬迁 | `node --import tsx --test test/runtime-paths.test.ts`（`apps/web`，使用测试构建的 C17 清单、Rust exe 和 SHA-256） | 退出 0，4 项通过。含已批准的 C17 与 Rust 在同一中文空格发布目录实际运行 |
| AI 类型检查和协议 | `npm.cmd run typecheck` 与 `node --import tsx --test test/ai-gateway.test.ts test/ai-network.test.ts test/assistant-provider-context.test.ts test/habit-model-fit-ai.test.ts`（测试在 `apps/web`） | 类型检查退出 0，19 项模拟测试通过。另用隔离数据库验证诊断额度和 stdin 配置的一次合成请求。真实供应商请求未执行 |
| 随包环境 | `StepMark-Setup.exe --doctor <完整包根>`，通过重定向读取 JSON | 退出 0，包与环境就绪。将 PATH 临时限定到 Windows 系统目录、清除 `DOTNET_ROOT`。并行复制和打包期间测得完整包诊断约 42 秒，耗时主要来自逐文件完整性检查 |
| 当前 ZIP 及向导验真 | Python `zipfile` 与逐文件 `hashlib.file_digest`。前一版运行文件另经 `StepMark.Setup.Tests.exe --match-release-integration <源码根> <完整包根> <可信 pin>` 核对 | 退出 0。当前 ZIP 含 22,697 个文件，其中 22,693 个摘要与前一版信任清单逐条一致。完整包向导与独立分发的 exe 字节一致，ZIP 中无本机配置 |
| 双击打开向导的 CPU 采样 | 从 `20261205-Desktop` 完整包无参数启动 `StepMark-Setup.exe`，每约 0.7 秒采集全机 Windows 性能计数器及进程 `TotalProcessorTime` | 本机 16 个逻辑处理器，打开后采样约 7 秒。向导 CPU 峰值 4.5%，全机同期峰值 23.4%，启动前约 3 秒全机平均 16.6%。向导进入欢迎页空闲状态，采样未见子进程，随后关闭。此项覆盖启动到欢迎页 |
| 完整包校验 CPU 采样 | 上一版低负载完整包在仅含 Windows 系统目录的 PATH 下运行 `StepMark-Setup.exe --doctor <安装根>`，每秒用 `GetSystemTimes` 和向导主进程的 `TotalProcessorTime` 采样 | 退出 0，包和环境就绪，8080 可用。该次校验 15.3 秒。16 个逻辑处理器上主进程单秒峰值 14.2%，全机同期单秒峰值 47.9%。开始前四秒全机平均 17.5%。这是新增客户端前的一次本机测量 |
| 完整包启动、二次迁移和篡改阻止 | `node apps/web/scripts/with-isolated-postgres.mjs node --test deploy/windows/setup/full-release-smoke.test.mjs`，`STEPMARK_FULL_RELEASE_TEST_ROOT` 指向 `20261205-Desktop` 完整包 | 退出 0，2 项通过，总计约 470 秒。更改发布文件被拦截。使用随包 Node 运行 30 项迁移和 16 条种子数据，二次迁移无待处理项。Web 与 Worker 正常启停，停止后原文件摘要和 `--doctor` 验证通过。新复制包的低并发校验曾超过测试原有的 90 秒等待，改为 180 秒后复测通过 |
| 完整包桌面授权链路 | 同一命令，使用真实隔离 PostgreSQL、随包 Web 和独立环回回调监听器 | 合成账号实际登录 Web 并确认授权，回调核对 `state`，使用 PKCE 换取工作区会话并读取本账号数据。授权码只能兑换一次，桌面会话退出后失效，原 Web 会话仍可用 |
| WPF 首装、服务交接和重跑 | `node scripts/with-isolated-postgres.mjs <系统 Windows PowerShell> -NoProfile -NonInteractive -STA -ExecutionPolicy Bypass -File <wizard-ui-smoke.ps1> -ReleaseRoot <完整包测试副本> -Screenshots <输出目录>`（`apps/web`） | 对最终 ZIP 解压后的中文空格目录实测，退出 0。Tab 和 Enter 导航、错误提示后修正、建库建号、关闭 AI、管理器接管 Web 与 Worker 均通过。关闭向导后 Web 仍可访问，服务运行期间二次检查完成，配置 SHA-256 一致，管理器的停止操作释放 8080 |
| WPF 扩展验收 | 同一脚本追加 `-Extended -ExpectedDpi 144`，从 CPU 调整前的完整 ZIP 解压到中文路径 | 退出 0。144 DPI 下将窗口缩到 800×600 DIP，底部动作保持可见。区分错误 PostgreSQL 密码和实际停机，恢复后可首装。8080 被独立环回监听器占用时拒绝启动，原监听器继续可用。诊断 JSON 的字段、口令和路径脱敏检查通过。已有安装可以直接进入 AI 设置，拒绝付费测试后环回代理无连接，DeepSeek 切换到千问后需要重新填写 Key，二次配置哈希一致 |
| 向导创建账号的实际登录及关闭 AI | 同一脚本追加 `-Extended -ExpectedDpi 144`，使用 CPU 调整前、与最新预览共用同一 Web 和 Worker 文件的完整 ZIP | 退出 0。向导创建的隔离账号通过实际 Web 登录取得会话，并创建和读取一条合成习惯记录。关闭 AI 时设置接口显示未配置，合成工作台请求返回 `503 ASSISTANT_NOT_CONFIGURED`，测试代理全程没有收到连接 |
| WPF PostgreSQL 文件核对 | 上一版 ZIP 解压到中文空格路径，扩展脚本追加 `-PostgreSqlInstaller <官方安装包>` | 退出 0。实际文件对话框选择另一份 exe 时显示 `PG_INSTALLER_HASH`；选择官方文件时，向导核对摘要与 EDB 发布者签名，并复位底栏。仍在同一次隔离测试中通过首装、Web 和 Worker 交接、二次检查、配置摘要比对及 8080 回收 |
| WPF 客户端安装确认 | `20261205-Desktop` 完整 ZIP 解压到中文空格路径，运行 `wizard-ui-smoke.ps1 -Extended -ExpectedDpi 144` | 退出 0。真实首装启动 Web 与 Worker 后，点击「打开客户端」，向导显示随包客户端版本 0.3.2 并请求确认。点击「否」后正常返回。Web 测试账号、手工记录、第二次运行及 8080 回收通过 |
| WPF 隔离历史库升级与已有安装管理 | 在 `apps/web` 运行同一脚本，传入 `-Upgrade -TestExecutable <StepMark.Setup.Tests.exe>`，从 `20261206-Manage` 交付目录复制到独立测试区 | 退出 0。历史库在「管理已有安装」中准确提示 `DB_UPGRADE`，原配置 SHA-256 一致。按计划升级一项迁移，拒绝不存在的备份目录，显示所需和可用空间，实际创建一份备份。重新打开向导后，「管理已有安装」直达就绪页。复核历史账号 UUID、时间戳、数据库版本和原配置 SHA-256 均通过。冷副本在旧的约两分钟等待到达时仍在校验，扩大 UI 验收脚本的等待时间后通过 |
| 当前完整包首装、已有安装启动与服务交接 | 在 `apps/web` 通过 `with-isolated-postgres.mjs` 和系统 Windows PowerShell 运行 `wizard-ui-smoke.ps1`，使用 `20261206-Manage` 的中文空格目录隔离副本 | 退出 0。实际首装后关闭向导，再从「管理已有安装」启动 Web 和 Worker。服务健康检查通过。关闭向导后管理器继续持有服务。服务运行期间再次检查，配置 SHA-256 一致。通过管理器停止后，端口 8080 已释放 |
| 工作区清理后的完整性与安全回归 | 对比清理前后的项目文件及当前发布物 SHA-256。重新运行 `deployment-contract.test.mjs`、`service-lifetime.test.mjs`、`ai-gateway.test.ts`、`ai-network.test.ts` 和交付目录中实际的 `StepMark-Setup.exe --doctor` | 63 项历史包、调试脚本、旧验收副本和下载碎片移出项目并保留可恢复副本。除本验收记录外，1,150 个项目文件的内容指纹一致。当前 ZIP、独立向导、完整包向导和发布清单 SHA-256 一致。28 项生命周期与安全回归通过。仅含 Windows 系统目录的 PATH 下，实际向导诊断退出 0，发布包与运行环境就绪，8080 可用 |

## 变更范围

- `deploy/windows/setup/` 包含 WPF App、流程 Core、Windows 和数据库适配、测试、NuGet 锁文件、打包与封装、迁移快照、使用和验收说明。
- `deploy/windows/ServerManager.cs`、`SetupHandoff.cs`、`start-site.mjs`、`service-lifetime.mjs`、`build-manager.ps1`、`build-release.mjs` 将向导与现有服务生命周期、安全互斥、Worker 和发布工具联动。
- `apps/web/prisma/seed.ts`、`apps/web/scripts/check-database.mjs`、`setup-schema-fingerprints.mjs`、`create-local-account.ts`、`run-model-fit-jobs.ts` 处理初始化、验证、建号和 Worker 状态。PostgreSQL 安装向导边界由 `apps/web/test/windows-setup-database.test.mjs` 和 .NET 集成测试覆盖。
- `apps/web/src/server/ai-gateway.ts`、`ai-network.ts`、`setup-ai-diagnostic.ts`、`apps/web/scripts/check-ai.ts` 和相关测试接入多服务商及诊断，页面和错误提示同步使用相应配置。
- `.github/workflows/desktop-windows.yml`、`package-lock.json`、相关包配置、`packages/core/node/runtime-paths.mjs`、`README.md`、`deploy/windows/README.md`、`开始安装.cmd` 提供同版本构建、运行时约束和用户入口。使用 `git diff --name-only` 和 `git ls-files --others --exclude-standard` 查看工作区的逐文件清单。

## 验收边界

本轮按用户确认，在现有 Windows 上验收本地预览。实机截图来自 150% 缩放，独立干净 Windows 10/11 的首装和 125%、200% 缩放退出本轮验收范围。本机验收覆盖 PostgreSQL 安装提示及文件核验、桌面客户端实际启动和服务端授权链路。系统级 PostgreSQL 安装及 UAC、客户端安装和系统浏览器实际登录属于独立环境检查。

AI 验收使用模拟响应。当前完整包为本地未签名预览，CI 产物名称及工作流配置已核对，远端运行和正式签名属于后续发布。数据库备份通过 `pg_restore --list`，并在独立临时数据库中完成了合成数据和结构的恢复验证。

## 逐文件清单

- `.github/workflows/desktop-windows.yml`
- `.gitignore`
- `开始安装.cmd`
- `apps/web/.env.example`
- `apps/web/next.config.ts`
- `apps/web/package.json`
- `apps/web/prisma/seed.ts`
- `apps/web/scripts/benchmark-chat-under-load.ts`
- `apps/web/scripts/check-ai.ts`
- `apps/web/scripts/check-database.mjs`
- `apps/web/scripts/create-local-account.ts`
- `apps/web/scripts/run-model-fit-jobs.ts`
- `apps/web/scripts/setup-schema-fingerprints.mjs`
- `apps/web/src/app/api/v1/growth-practices/feedback/route.ts`
- `apps/web/src/app/growth/growth-practice-editor.tsx`
- `apps/web/src/app/page.tsx`
- `apps/web/src/app/privacy/page.tsx`
- `apps/web/src/lib/ai-errors.ts`
- `apps/web/src/server/ai-gateway.ts`
- `apps/web/src/server/ai-network.ts`
- `apps/web/src/server/setup-ai-diagnostic.ts`
- `apps/web/test/ai-gateway.test.ts`
- `apps/web/test/ai-network.test.ts`
- `apps/web/test/growth-practice.test.ts`
- `apps/web/test/runtime-paths.test.ts`
- `apps/web/test/windows-setup-database.test.mjs`
- `deploy/windows/build-manager.ps1`
- `deploy/windows/build-release.mjs`
- `deploy/windows/README.md`
- `deploy/windows/ServerManager.cs`
- `deploy/windows/service-lifetime.mjs`
- `deploy/windows/setup/.gitignore`
- `deploy/windows/setup/AI-PROVIDERS.md`
- `deploy/windows/setup/build-setup.ps1`
- `deploy/windows/setup/database-schema.json`
- `deploy/windows/setup/database-schema.sql`
- `deploy/windows/setup/Directory.Build.props`
- `deploy/windows/setup/full-release-smoke.test.mjs`
- `deploy/windows/setup/global.json`
- `deploy/windows/setup/README.md`
- `deploy/windows/setup/seal-release.mjs`
- `deploy/windows/setup/StepMark.Setup.App/AiPage.cs`
- `deploy/windows/setup/StepMark.Setup.App/app.manifest`
- `deploy/windows/setup/StepMark.Setup.App/App.xaml`
- `deploy/windows/setup/StepMark.Setup.App/App.xaml.cs`
- `deploy/windows/setup/StepMark.Setup.App/DatabasePage.cs`
- `deploy/windows/setup/StepMark.Setup.App/EntryPoint.cs`
- `deploy/windows/setup/StepMark.Setup.App/EnvironmentGuidance.cs`
- `deploy/windows/setup/StepMark.Setup.App/ExecutionPage.cs`
- `deploy/windows/setup/StepMark.Setup.App/MainWindow.xaml`
- `deploy/windows/setup/StepMark.Setup.App/MainWindow.xaml.cs`
- `deploy/windows/setup/StepMark.Setup.App/packages.lock.json`
- `deploy/windows/setup/StepMark.Setup.App/StepMark.Setup.App.csproj`
- `deploy/windows/setup/StepMark.Setup.Core/InstallPlan.cs`
- `deploy/windows/setup/StepMark.Setup.Core/InstallState.cs`
- `deploy/windows/setup/StepMark.Setup.Core/packages.lock.json`
- `deploy/windows/setup/StepMark.Setup.Core/StepMark.Setup.Core.csproj`
- `deploy/windows/setup/StepMark.Setup.Infrastructure/BuildSteps.cs`
- `deploy/windows/setup/StepMark.Setup.Infrastructure/Configuration.cs`
- `deploy/windows/setup/StepMark.Setup.Infrastructure/DatabaseEnvironment.cs`
- `deploy/windows/setup/StepMark.Setup.Infrastructure/DatabaseSetup.cs`
- `deploy/windows/setup/StepMark.Setup.Infrastructure/DatabaseTarget.cs`
- `deploy/windows/setup/StepMark.Setup.Infrastructure/DatabaseTools.cs`
- `deploy/windows/setup/StepMark.Setup.Infrastructure/DesktopClient.cs`
- `deploy/windows/setup/StepMark.Setup.Infrastructure/Installation.cs`
- `deploy/windows/setup/StepMark.Setup.Infrastructure/PostgreSqlInstaller.cs`
- `deploy/windows/setup/StepMark.Setup.Infrastructure/MatchingRelease.cs`
- `deploy/windows/setup/StepMark.Setup.Infrastructure/packages.lock.json`
- `deploy/windows/setup/StepMark.Setup.Infrastructure/ProcessRunner.cs`
- `deploy/windows/setup/StepMark.Setup.Infrastructure/StepMark.Setup.Infrastructure.csproj`
- `deploy/windows/setup/StepMark.Setup.slnx`
- `deploy/windows/setup/StepMark.Setup.Tests/BuildCpuLimitSmoke.cs`
- `deploy/windows/setup/StepMark.Setup.Tests/CrashRecoveryIntegration.cs`
- `deploy/windows/setup/StepMark.Setup.Tests/DatabaseIntegration.cs`
- `deploy/windows/setup/StepMark.Setup.Tests/DesktopClientSmoke.cs`
- `deploy/windows/setup/StepMark.Setup.Tests/MatchingReleaseSmoke.cs`
- `deploy/windows/setup/StepMark.Setup.Tests/packages.lock.json`
- `deploy/windows/setup/StepMark.Setup.Tests/PostgreSqlServiceIdentitySmoke.cs`
- `deploy/windows/setup/StepMark.Setup.Tests/Program.cs`
- `deploy/windows/setup/StepMark.Setup.Tests/SourceBuildIntegration.cs`
- `deploy/windows/setup/StepMark.Setup.Tests/SourceDownloadIntegration.cs`
- `deploy/windows/setup/StepMark.Setup.Tests/StepMark.Setup.Tests.csproj`
- `deploy/windows/setup/VALIDATION.md`
- `deploy/windows/setup/wizard-ui-smoke.ps1`
- `deploy/windows/SetupHandoff.cs`
- `deploy/windows/start-site.mjs`
- `docs/architecture/RUNTIME_PATHS.md`
- `package-lock.json`
- `packages/core/node/runtime-paths.mjs`
- `README.md`
