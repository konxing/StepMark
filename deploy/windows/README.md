# Windows 本机部署

同一台 Windows 10/11 x64 电脑可以运行网页后台、后台 Worker 和个人客户端。默认访问 [本机网页](http://127.0.0.1:8080)。

## 安装与日常使用

1. 从 [Windows Desktop 构建](https://github.com/konxing/StepMark/actions/workflows/desktop-windows.yml) 选择目标提交对应的成功运行，在 Artifacts 下载 `StepMark-Windows-Full-x64-unsigned-preview`。解压整个包到可写目录，打开里面的 `StepMark-Setup.exe`。
2. 在向导中选用 PostgreSQL 16 或更新版本。已有 StepMark 可选原数据库，首次部署可在选定的实例创建独立的库和运行角色。缺少 PostgreSQL 时，按界面指引准备实例后返回重查。AI 可以稍后配置。
3. 核对安装计划后再执行。已有库升级须先停止使用该库的服务并确认备份位置。首次本机安装按页面提示创建账号，已有账号继续登录。
4. 点「启动服务」，由管理器接管网站和 Worker。两者就绪后打开本机网页。日常用管理器启动、停止或重启。需要 Windows 客户端时，从同次构建另下载 `StepMark-Windows-Local-unsigned-preview`，按客户端提示连接本机服务器。

完整包内含预编译 Web、原生引擎、Windows x64 Node.js、生产依赖和同一锁文件下的 Prisma 迁移工具。运行向导无需预装 .NET SDK、Node.js、Rust 或 GCC。桌面客户端使用系统的 WebView2。

CI 测试预览未签名。从已确认的仓库工作流下载，并核对目标提交和包内的 `SHA256SUMS.txt`。正式分发使用可信 Authenticode 签名以及与签名向导匹配的负载清单。发布工作流保留 `StepMark-Windows-Server-Manager` 独立管理器下载项。

## 源码 ZIP 与手工诊断

GitHub 的 **Code → Download ZIP** 提供源码。另从对应提交的 Windows 工作流下载 `StepMark-Windows-Setup-x64-unsigned-preview`。打开向导选择含 `package-lock.json` 的源码根目录。环境页可选择同批完整包，源码和包文件匹配时使用整包。需要从源码构建时，按向导提示准备 Node/npm、Windows GCC 和 Cargo 等编译工具。

维护人员可执行 `StepMark-Setup.exe --doctor <安装目录>` 获取只读诊断。在源码目录使用 `apps/web/.env.local`，在完整包使用 `config/.env`。更改配置后在管理器重启服务。已有公网回源配置需明确选择公网模式，仍使用现有 HTTPS 入口与 Tunnel。`127.0.0.1:8080/api/health` 检查的是本机 Web。

### 构建与封装

构建机使用 .NET SDK `10.0.404`、Node.js `24.14.1` x64、Rust `1.100.1`、面向 `x86_64-w64-mingw32` 的 GCC 和可创建临时 PostgreSQL 的环境。以下命令在仓库根目录执行。

```powershell
npm.cmd ci --include=dev --ignore-scripts
npm.cmd run db:generate
node packages/core/scripts/build-habit-fit-c.mjs
cargo +1.100.1 build --locked --release --manifest-path packages/core/native-research/Cargo.toml
$env:RESEARCH_NATIVE_SHA256 = (Get-FileHash -Algorithm SHA256 .\packages\core\native-research\target\release\stepmark-research-engine.exe).Hash.ToLowerInvariant()
$npmCli = Join-Path (Split-Path -Parent (Get-Command node.exe).Source) 'node_modules\npm\bin\npm-cli.js'
$env:STEPMARK_SETUP_BUILD = '1'
node apps/web/scripts/with-isolated-postgres.mjs --migrate node $npmCli run build --workspace @stepmark/web -- --webpack
.\deploy\windows\setup\build-setup.ps1 -OutputDirectory dist/windows-setup -NpmOffline
```

输出目录须尚不存在。`setup/` 提供独立向导，`full/` 提供完整包。`stepmark-setup.json` 枚举完整负载并带源内容指纹，完整包向导内嵌该清单的 SHA-256。`stepmark-runtime.json` 固定 C17、Rust 和 Windows 资源宿主的路径和哈希。可传 `-WindowsNodeArchive` 复用官方固定版本压缩包，仍检查固定 SHA-256 和 Node.exe 的 OpenJS Foundation 签名。正式签名传入 `-SigningCertificateThumbprint` 与 `-SignTool`，使用构建机已安装的代码签名证书。

如需附带桌面客户端，可传 `-ClientInstaller` 指向同源版本的受信 Windows 本机客户端产物。安装器旁需有 `stepmark-client.json`，记录客户端版本、`http://127.0.0.1:8080`、源码提交、安装器和客户端 exe 的 SHA-256。Windows Desktop 工作流从本次运行成功生成的桌面产物取这两个文件。本地 Git 构建会核对提交，源码 ZIP 的打包者应选用对应源码版本的产物。向导会在运行随包安装器前重验摘要并征求确认。已安装客户端也通过同批 exe 摘要识别。

### 管理器

- 单独使用管理器下载项时，将管理器、`StepMark-Native-Resource-Host.exe` 与对应 `.sha256` 一起保存，再选择 StepMark 目录。
- 直接打开管理器时，启动按钮会读取所选目录的配置。已配置 `stepmark.xin` 公网回源时会询问是否以公网回源模式启动，本机配置可直接启动。
- 「本机回源」检查 `127.0.0.1:8080/api/health`。Worker 异常会停止同一代服务，排除故障后点「重启」。已由其他进程占用 8080 时，先使用原管理工具正常停止服务。
- 「测试 AI 连接」使用网页后台保存的助手配置，经明确确认后发送一个合成结构化请求，可能计费，并使用已初始化数据库中的共享使用额度。网站可以处于停止状态。命令行默认查询状态，主动请求可用 `npm.cmd run check:ai --workspace @stepmark/web -- --test --plain`。
- 模型对照单独复跑。命令 `npm.cmd run evaluate:measurement --workspace @stepmark/web -- --live --repeats 2` 会发送 49 条合成用例，每条两次。[评测方法](../../docs/validation/ai-comparison-protocol-v2.md) · [实测结果](../../docs/validation/live-deepseek-comparison-2026-11-26.md)

## 后台模型 Worker 与进程回收

网站进程不会在 HTTP 请求中执行网格拟合或 Rust 研究计算。日常由管理器或 `start-site.mjs` 在 Web 启动前自动创建同一个服务拥有的 Worker，实际入口仍是 `apps/web/scripts/run-model-fit-jobs.ts --loop`。源码 launcher 读取现有 Next 环境（含 `apps/web/.env.local`），发布副本统一读取 `config/.env`，Worker 继承同一已检查环境。`--loop` 默认每 5 秒执行一个有界批次，默认批大小 3、同时一个任务、每个任务一个计算线程。

Windows launcher 为 Worker 启用定期清理。Worker 启动后执行一次，此后每 24 小时清理过期认证和限流元数据，以及超过 30 天的助手回执。失败时 15 分钟后重试，日志记录各类清理数量。

launcher、网站和 Worker 同属一个 Windows Job Object。launcher 校验 NativeResourceHost 的 SHA-256 后等待 Job 接管，再创建 Worker。服务树设 2 GiB 私有提交内存硬限和 16 个活动进程硬限。每个 C17/Rust 引擎在启动前加入内层 Job，内层 Job 的上限来自任务内存预算和 4 个活动进程。宿主或 pin 缺失会拒绝启动。

Windows Worker 默认一条计算队列、每任务一线程。有效计算线程总数至多 `min(8, max(1, CPU - 1))`，任务并发根据 1024 MiB 原生提交内存总预算下调，并为可重用 C17 session 留出空间。共享数据库的实例最多一个 Worker 持有运行锁。需要短时观察时可设 `STEPMARK_RESOURCE_DIAGNOSTICS=1`，输出 RSS、V8 堆、external、ArrayBuffer 和活跃资源计数。

数据库运行锁使用专用连接，定期核对持锁状态。丢锁时 Worker 取消在途计算并以错误退出，现有启动器负责回收服务。按安装实例查看 2 GiB 服务提交内存硬限和 16 进程硬限。计算预算通过现有 `JOB_CONCURRENCY`、`COMPUTE_THREADS`、`MEMORY_BUDGET_MB` 配置，并受 Windows 调度上界约束。

正常「停止」、Ctrl+C、stdin 关闭、网站或 Worker 异常、管理器 fallback kill 和 launcher 强杀都通过同一所有权边界回收所属进程树。管理器只杀自己启动的 launcher 根进程，绝不按进程名广杀。关闭管理器或释放其所有权对象也会回收已拥有服务；没有自动重启定时器。

源码环境可运行 `.\deploy\windows\build-manager.ps1` 构建管理器、NativeResourceHost 和相邻 pin。直接使用 CLI 启动完整服务时，默认从 `node_modules/.cache/stepmark-server-manager` 读取该宿主与 pin；也可通过受信任的 `STEPMARK_NATIVE_RESOURCE_HOST` 和 `STEPMARK_NATIVE_RESOURCE_HOST_SHA256` 显式传入。

### 高级/诊断：手动 Worker CLI

仅在统一网站服务已停止、需要单独诊断 Worker 时，才可从仓库根目录手动运行：

```powershell
Push-Location apps/web
node --env-file=.env.local --import tsx scripts/run-model-fit-jobs.ts --loop
```

手动入口不会变成第二个受管理 Worker。管理器与手动 CLI 使用同一数据库的会话级 advisory lock：已有 Worker 持锁时，新 CLI 输出 `WORKER_ALREADY_RUNNING` 并退出，不领取任务；锁连接异常断开时，原 Worker 停止领取并取消在途原生任务。输入 `stop` 并回车或按 Ctrl+C 后，不再领取新任务，在途 C17/Rust 收到取消并由 Job Object 回收，数据库连接和锁随退出释放；进程退出后重新执行同一命令即为手动重启。单次批处理仍使用原 `npm.cmd run fit:jobs --workspace @stepmark/web` 入口。

Worker 校验 C17 清单与已批准 Rust 产物的哈希。源码部署在 Worker 环境中配置本机构建并核验后的 `RESEARCH_NATIVE_SHA256`。路径及安装清单见 [Windows 原生运行时路径](../../docs/architecture/RUNTIME_PATHS.md)。

生命周期回归使用其创建的临时 Node 进程树，按 PID 与创建时间确认回收。构建已配 pin 的宿主后运行以下命令。

```powershell
node --test --test-concurrency=1 deploy/windows/service-lifetime.test.mjs deploy/windows/deployment-contract.test.mjs
```

完整发布验收另外使用临时 SCRAM/UTC PostgreSQL 和测试拥有的 127.0.0.1:8080 服务，确认端口空闲后运行；它只写入隔离库，并自动停止、重启、再停止和删除临时副本：

```powershell
$env:RESEARCH_NATIVE_SHA256 = (Get-FileHash -Algorithm SHA256 .\packages\core\native-research\target\release\stepmark-research-engine.exe).Hash.ToLowerInvariant()
node .\apps\web\scripts\with-isolated-postgres.mjs --migrate node --test --test-concurrency=1 .\deploy\windows\release-smoke.test.mjs
```

本机模式监听 `127.0.0.1:8080`，只接收该地址的直接请求。公网部署使用现有的 HTTPS 入口和对应配置，参见 [公网部署](../README.md)。

## AI 网络配置

网页后台在 Windows 上自动读取当前用户已启用的系统代理，并在 Node.js 24.14+ 中启用请求代理。已有 `HTTPS_PROXY`（或 `https_proxy`）优先，本机地址始终绕过代理。更改代理设置后重启网站服务。此功能只读取系统设置，不修改 Windows 配置；使用 PAC 自动代理脚本时，请在 `apps/web/.env.local` 显式填写 `HTTPS_PROXY`。

```dotenv
# 示例端口需与自己的代理一致
HTTPS_PROXY=http://127.0.0.1:7897
# 如需关闭 Windows 系统代理的自动读取
# STEPMARK_USE_SYSTEM_PROXY=0
```

使用代理的旧版 Node.js 会提示升级版本。直接连接的环境仍兼容 Node.js 22+。上述连接测试只验证实际连通性和 JSON 回复，量化效果由独立的真实模型对照测试评估。
