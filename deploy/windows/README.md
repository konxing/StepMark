# Windows 本机部署

同一台 Windows 电脑运行网页后台和个人客户端。服务器管理器启动本站后，在浏览器打开 [本机网页](http://127.0.0.1:8080)。DeepSeek 回复沿原 HTTPS 请求返回到本机客户端或网页后台。

## 第一次准备

1. 在 StepMark 仓库根目录安装 Node.js 24.14 或更新版本、项目依赖和本机 PostgreSQL。为 StepMark 准备独立的数据库，已有 StepMark 数据库可继续使用。
2. 把数据库连接填写在 `apps/web/.env.local` 的 `DATABASE_URL`。可以沿用现有 `RATE_LIMIT_SECRET`。新库可运行下面的命令生成一个并放进同一文件。网页 AI 使用该文件的 `DEEPSEEK_API_KEY`。

   ```powershell
   node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
   ```

3. 在仓库根目录完成数据库迁移、题库初始化和生产构建。先备份已有数据库。下列命令显式读取 `.env.local`。

   ```powershell
   npm.cmd ci
   npm.cmd run db:generate
   Push-Location apps/web
   node --env-file=.env.local ../../node_modules/prisma/build/index.js migrate deploy
   node --env-file=.env.local ../../node_modules/tsx/dist/cli.mjs --tsconfig tsconfig.json prisma/seed.ts
   Pop-Location
   npm.cmd run build --workspace @stepmark/web -- --webpack
   ```

4. 直接使用数据库中已验证的账户。首次部署并且还没有账户时，可从服务器本机建立账号。密码通过隐蔽输入提示读入。

   ```powershell
   .\deploy\windows\create-local-account.ps1 -Email owner@local.test
   ```

## 可移植发布副本

在已经装好开发依赖、完成数据库迁移并拥有受信 C17/Rust 产物的源码机上，先构建网站和进程宿主，再组装到一个**尚不存在**的目录。组装失败不会覆盖已有目录，也不会复制 `.git`、`.env.local`、测试或 Rust/C 构建目录。

```powershell
npm.cmd run build
.\deploy\windows\build-manager.ps1
$env:RESEARCH_NATIVE_SHA256 = (Get-FileHash -Algorithm SHA256 .\packages\core\native-research\target\release\stepmark-research-engine.exe).Hash.ToLowerInvariant()
node .\deploy\windows\build-release.mjs --output="E:\StepMark 发布副本"
```

在副本中安装锁文件固定的生产依赖，并仅由操作员创建 `config/.env`。数据库必须已经是兼容的 StepMark 架构；副本不包含开发迁移/seed 工具，不要对生产库执行测试或 seed。

本版本新增 `20261203120000_ability_context_evidence`，为历史 `WorkEvidence` 增加可空的情境字段。由操作员在备份和审核后，从同版本源码运行既有迁移入口。服务器副本需要 Windows 上的 Node.js 与已迁移的 PostgreSQL，桌面客户端依赖 Windows WebView2。发布组件已预编译，终端用户无需安装 Rust、GCC 或 Python。

```powershell
Set-Location -LiteralPath "E:\StepMark 发布副本"
npm.cmd ci --omit=dev --ignore-scripts
notepad .\config\.env
```

最小配置为 `DATABASE_URL=postgresql://...` 和 32 字节 base64url 的 `RATE_LIMIT_SECRET=...`。网页 AI 可继续使用 `DEEPSEEK_API_KEY`，或配置完整的一组 `AI_ASSISTANT_PROVIDER`、`AI_ASSISTANT_API_KEY`、`AI_ASSISTANT_MODEL`；兼容端点还需既有的 `AI_ASSISTANT_ENDPOINT` 与 `AI_ASSISTANT_ALLOWED_HOST`。不要把该文件复制回源码目录或提交。

副本可移动到含空格/中文的路径。运行 `node deploy/windows/start-site.mjs`，输入 `stop` 并回车即同时停止 Web 和 Worker；再次执行同一命令完成重启。首次没有账户时仍可使用副本中的 `deploy/windows/create-local-account.ps1`，它读取同一 `config/.env`。`stepmark-runtime.json` 固定副本内 C17、Rust 和 NativeResourceHost 的相对路径与 SHA-256；文件被替换或 hash 不符时启动/任务会失败，而不是回退到未知引擎。

## 日常使用

- 在 [Windows Desktop 构建](https://github.com/konxing/StepMark/actions/workflows/desktop-windows.yml) 下载 `StepMark-Windows-Server-Manager` 的全部文件，并把 `StepMark-Server-Manager.exe`、`StepMark-Native-Resource-Host.exe` 及其 `.sha256` pin 保存在同一目录。打开管理器后选 StepMark 仓库根目录，再点「启动」和「打开本机网页」。启动、停止和重启始终同时作用于网站与后台 Worker，不需要另开 PowerShell。目录会保存在当前 Windows 用户的应用数据目录中。
- 「网站进程」和「后台 Worker」分别反映统一服务的 launcher 与 Worker 状态；「本机回源」检查 `127.0.0.1:8080/api/health`，「检查公网」可以单独探测公网域名。Worker 异常会记录有界诊断并停止整个服务，不会静默离线或无限自动重启；确认配置后点「重启」创建新一代服务。切换既有部署时，先用原管理工具停止占用 8080 的服务。
- 「测试 DeepSeek」使用网页后台配置向官方接口发送一条最小请求，检查实际回复；本机数据库或网站尚未启动时也能测试。日志区区分密钥、余额、DNS、代理、网络权限和超时故障。命令行可运行 `npm.cmd run check:ai --workspace @stepmark/web`。
- 从同一运行下载 `StepMark-Windows-Local-unsigned-preview`。个人客户端的「连接设置 → 测试连接」检查本机到 DeepSeek。网页 AI 的 API Key 与桌面端凭据分别配置。
- 从普通 Windows PowerShell 在仓库目录执行 `npm.cmd run evaluate:measurement --workspace @stepmark/web -- --live --repeats 2`，可以复跑真实模型对照。脚本发送 49 条合成用例，每条测试两次。运行完成后可在项目缓存查看报告。参见[评测方法](../../docs/validation/ai-comparison-protocol-v2.md)和[实测结果](../../docs/validation/live-deepseek-comparison-2026-11-26.md)。

## 后台模型 Worker 与进程回收

网站进程不会在 HTTP 请求中执行网格拟合或 Rust 研究计算。日常由管理器或 `start-site.mjs` 在 Web 启动前自动创建同一个服务拥有的 Worker，实际入口仍是 `apps/web/scripts/run-model-fit-jobs.ts --loop`。源码 launcher 读取现有 Next 环境（含 `apps/web/.env.local`），发布副本统一读取 `config/.env`，Worker 继承同一已检查环境。`--loop` 默认每 5 秒执行一个有界批次，默认批大小 3、同时一个任务、每个任务一个计算线程。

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

## DeepSeek 网络配置

网页后台在 Windows 上自动读取当前用户已启用的系统代理，并在 Node.js 24.14+ 中启用请求代理。已有 `HTTPS_PROXY`（或 `https_proxy`）优先，本机地址始终绕过代理。更改代理设置后重启网站服务。此功能只读取系统设置，不修改 Windows 配置；使用 PAC 自动代理脚本时，请在 `apps/web/.env.local` 显式填写 `HTTPS_PROXY`。

```dotenv
# 示例端口需与自己的代理一致
HTTPS_PROXY=http://127.0.0.1:7897
# 如需关闭 Windows 系统代理的自动读取
# STEPMARK_USE_SYSTEM_PROXY=0
```

使用代理的旧版 Node.js 会提示升级版本。直接连接的环境仍兼容 Node.js 22+。上述连接测试只验证实际连通性和 JSON 回复，量化效果由独立的真实模型对照测试评估。
