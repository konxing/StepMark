# StepMark Windows 安装向导

## 快速开始

1. 下载对应版本的 `StepMark-Windows-Full-x64-unsigned-preview`。将完整包解压到新文件夹，保留全部文件，双击 `StepMark-Setup.exe`。预览包请核对 `SHA256SUMS.txt`。[GitHub 发布](https://github.com/konxing/StepMark/releases) · [Windows Desktop 构建](https://github.com/konxing/StepMark/actions/workflows/desktop-windows.yml)
2. 继续环境检查。完整包随附 Node.js、项目依赖和编译产物。如果本机没有可用 PostgreSQL，按页面指引下载 EDB 安装包并核对文件。安装好后回到向导点「重新检查」，选择已有数据库或创建专用本机数据库。首次本机登录需要邮箱和 12–128 位密码。
3. 可分别设置工作台和习惯分析的服务商、模型、密钥和 API 地址。地址栏支持服务商提供的 HTTPS 基础地址和完整 Chat Completions 地址，向导会显示实际请求地址并从中识别域名。连接测试会在你确认后发送一次合成请求，可能产生费用。
4. 核对计划并执行。完成后点击「启动服务」，待管理器确认网页和后台 Worker 均已就绪，再打开网页或客户端。本机网页地址为 `http://127.0.0.1:8080`。

完整包若附带可核对的本机客户端，「打开客户端」会启动与本批摘要一致的已安装版本，或询问是否打开同批安装器。可继续使用「打开本机网页」。已经按公网设置启动的用户可从原公网入口使用客户端。

已安装的完整包可从环境检查页点「管理已有安装」。向导复核保存的配置和数据库后直接进入服务管理页。如果需要升级或修复配置，按提示点「继续」。升级完整包时保留旧包，解压新版到新目录，选择「从旧安装导入配置」，保持现有数据库地址和公网设置。如需迁移，先通过原服务管理器停止写入，再选择实际的本机备份目录。向导显示所需空间和当前可用空间，满足空间要求后可以确认。备份通过 `pg_restore --list` 检查可读性。迁移失败时根据诊断代码核对真实迁移状态，保留原配置和备份。

源码 ZIP 或克隆目录可配合 `StepMark-Windows-Setup-x64-unsigned-preview` 中的独立向导使用。可在环境页选择同批解压的完整包。向导比对源码和完整包内容后，整体使用验证通过的发布包。源码模式需要带 npm 的 Node.js 24 LTS x64、GCC 和 Cargo，使用系统 .NET Framework 编译原服务管理器。源码构建原地更新依赖和产物，中断后按实际输入和产物复检，再重建受影响步骤。普通用户可直接从完整包进入向导。

源码路径含中文等非 ASCII 字符时，Rust 构建先使用兼容的用户缓存路径，检查成功后写回工程的正常引擎位置。源文件和现有配置由原目录继续管理。

### 更新另一台电脑

- 旧目录通过 Git 克隆时，在原项目目录运行 `git status --short --branch`。确认当前在 `main` 且已处理本地源码改动后，运行 `git pull --ff-only origin main`。从新版对应提交的 Windows 构建下载独立向导 `StepMark-Windows-Setup-x64-unsigned-preview`。通过原管理器停止本机服务，再用新版向导选择更新后的源码目录。
- 原本用 ZIP 安装时，下载新版的 `StepMark-Windows-Full-x64-unsigned-preview` 并完整解压到新目录。从旧服务管理器停止 Web 和 Worker，再用新包内的向导选择「从旧安装导入配置」。核对原数据库连接和迁移计划后执行，用新版管理器启动。

完整包每次最多并行校验两个文件，校验期间可取消。源码安装的依赖处理和编译使用低于常规的 Windows 优先级，并在系统支持时将构建进程树限制在约 25% 的 CPU 配额。少于四个逻辑处理器时保留至少一个逻辑处理器的配额。Cargo 最多同时运行两个构建任务。

### 数据库和 AI

- 支持 PostgreSQL 15 及以上，本地验收使用 17.11。应用角色需使用普通权限。可指定同一主机、端口、库和 `public` schema 的独立迁移角色。远程新配置通过 TLS 验证证书。
- 新装指引提供 PostgreSQL 17.12-1 Windows x64（约 397 MiB）。在环境页打开下载后，选择「核对已下载的安装包」，向导校验官方 SHA-256 和 `EnterpriseDB Corporation` 的 Windows 签名。校验通过后，用户可从文件资源管理器打开安装包，按官方步骤选择安装位置、数据目录和端口。已注册的停止服务会在核对程序及数据目录后显示启动按钮。通过服务配置以外方式管理的实例请用原方式启动。[EDB 安装说明](https://www.enterprisedb.com/docs/supported-open-source/postgresql/installing/windows/) · [官方 SHA-256](https://get.enterprisedb.com/postgresql/postgresql-17.12-1-windows-x64.exe.sha256)
- 已有库升级需要较新或同版本的 Windows `pg_dump` 和 `pg_restore`、可写的私有 NTFS/ReFS 备份位置，以及停止目标库相关写入。旧版或外部管理进程需要由原操作者停止。发生错误后向导会读取当前迁移记录和实际结构。
- 更改 AI 后，重新启动 Web 和 Worker 使新配置生效。各家模型的 JSON 支持、端点和代理约束见 [AI 服务配置](AI-PROVIDERS.md)。
- 已有安装可从环境页直接更改 AI 或导出诊断。向导会复核现有数据库，再进入配置页。
- 向导可导出脱敏 JSON 诊断。应用配置保存在源码 `apps/web/.env.local` 或发布包 `config/.env`。诊断文件只包含步骤和状态代码。

## 开发和发布

在 `deploy/windows/setup` 中使用 `global.json` 指定的 Windows x64 .NET SDK 10.0.404。运行时随 exe 分发为 .NET 10.0.15。恢复依赖和运行核心测试：

```powershell
dotnet restore StepMark.Setup.slnx --locked-mode
dotnet build StepMark.Setup.slnx -c Release --no-restore
dotnet run --project StepMark.Setup.Tests -c Release --no-build
```

`build-setup.ps1 -SetupOnly` 生成独立源码工具。完整包使用同一工作区的 Prisma、Web 生产构建、C17、Rust、宿主和管理器，运行 `build-setup.ps1 -OutputDirectory <新目录>`。集成步骤和版本见仓库 Windows 工作流。清单使用 SHA-256 锁定每个发布文件，清单摘要嵌入同批 `StepMark-Setup.exe`。签名构建时可传入启用代码签名的证书指纹和受信 Windows SDK SignTool；CI 默认产物是未签名测试预览。

只读诊断可从 Windows 终端以 `StepMark-Setup.exe --doctor <安装根>` 运行。通过重定向或等待进程读取 JSON 和退出码。该入口检查安装来源、运行工具及端口占用。向导界面提供显式数据库连接测试和 AI 测试。详细手工步骤见 [Windows 部署](../README.md)。

完整包的 Prisma 维护由向导关闭 Jiti 磁盘缓存。维护人员在完整包内手工调用 Prisma 时也要为该进程设置 `JITI_FS_CACHE=false`，以保持发布文件树可复检。
