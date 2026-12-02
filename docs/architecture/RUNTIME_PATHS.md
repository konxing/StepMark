# Windows 原生运行时路径

`@stepmark/core/node/runtime-paths` 是 Node 专用入口。生产 Worker 与 `readHabitFitRuntime` 使用该入口，`fit:personal` 通过同一 C17 工厂使用它。构建脚本使用同一源码根定位和版本化文件名。

## 基准目录与优先级

`resolveRuntimePaths(moduleUrl)` 从调用模块向上确定根。带版本 1 的 `stepmark-runtime.json` 声明安装根。源码根由根、Web 与 Core 的工作区包清单识别，复制后无需 Git 元数据。相对引擎路径都基于识别到的安装根或源码根。

| 资源 | 优先级从高到低 |
|---|---|
| C17 清单 | `HABIT_FIT_NATIVE_MANIFEST`、安装清单的 `habitFitManifest`、源码 `packages/core/native/bin/stepmark-habit-fit-c17-v1.exe.manifest.json` |
| C17 二进制 | 清单同目录内的 `binary` 文件名。历史绝对值取文件名 |
| Rust 二进制 | `RESEARCH_NATIVE_BINARY`、安装清单的 `research.binary`、源码 Cargo release 产物 |
| Rust SHA-256 | `RESEARCH_NATIVE_SHA256`、已批准安装清单的 `research.binarySha256` |
| Worker 配置 | 进程环境、显式 `DOTENV_CONFIG_PATH` 或安装 `config/.env`。源码默认依次读取 `apps/web/.env`、根 `.env` |

C17 与 Rust 显式覆盖可以指向受信仓库外路径。源码 Rust 默认查找 `packages/core/native-research/target/release/stepmark-research-engine.exe`。有 `CARGO_TARGET_DIR` 时查找该目录的 `release`，相对值以源码根为基准。自定义目标三元组及不同层级的 Cargo 产物可通过 `RESEARCH_NATIVE_BINARY` 指定。千问科研脚本独立保留 `STEPMARK_RESEARCH_ENGINE`。Windows 文档中的 `node --env-file=.env.local` 仍可预载当前部署的配置。

数据库和直接连接保持由 `DATABASE_URL` 与 `DIRECT_URL` 管理。Worker 摘要、错误继续走标准输出和标准错误，留存位置由调用方决定。现有 Next 与 Cargo 缓存仍由各自工具管理。用户显式指定的构建、对照及基准命令 `--output` 继续相对调用 cwd。新 C17 manifest 记录同目录文件名和源码根相对编译参数，仓外输出记为 `<external-output>`。

## 安装清单与可信身份

安装方需在模块祖先目录放置清单，并使普通应用调用方和 Provider 无法写入清单、配置或二进制。清单路径须为安装树内相对路径。Windows 发布打包是后续验收项。下表给出当前 runtime 实际消费的字段。

| 字段 | 格式 |
|---|---|
| `version` | `1` |
| `habitFitManifest` | 例如 `resources/native/stepmark-habit-fit-c17-v1.exe.manifest.json` |
| `research.binary` | 例如 `resources/native/stepmark-research-engine.exe` |
| `research.binarySha256` | 已批准产物的 64 位小写 SHA-256 |
| `research.engineVersion` | 实际发布的引擎版本，例如 `0.1.0` |
| `research.protocolVersion`、`research.schemaVersion` | 分别为 `1`、`2` |

源码部署须先从可信源码构建并核验该产物，再设置 `RESEARCH_NATIVE_SHA256`。可以从源码根运行 `cargo build --offline --locked --release --manifest-path packages/core/native-research/Cargo.toml`，并用 `Get-FileHash -Algorithm SHA256` 获取本次受控构建的摘要。生产适配仍在启动进程前校验二进制 SHA-256，并验证真实响应的协议、版本和 Rust 载荷。Rust pin 缺失只使该引擎的研究任务显式失败并进入既有重试。C17 仅在操作方显式指定 `HABIT_FIT_ENGINE=ts` 时选用既有 TS 路径。

## 验证

路径解析及真实 `describe` 用例为 `apps/web/test/runtime-paths.test.ts`。G1 使用一次含空格和中文、无 Git、无源码资源目录的临时安装布局，从非根 cwd 实际校验两个编译产物。Worker 与 CLI 回归证据见 [Codex 交接](../engineering/PHASE3_CODEX_HANDOFF.md)。
