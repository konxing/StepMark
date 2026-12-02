# Phase 3-B 全仓路径审计

日期：2026-12-02。范围：tracked 源码、脚本、部署配置与相关新增文件；忽略 `.git`、`node_modules`、`target`、`.next`、`dist`、venv 与真实 `.env`。实测细节见 `docs/validation/ai-native-v3/phase3/PATH_TESTS.md`。本表不记录本机用户名、密钥或原文数据。

## 结论

- B 侧 `packages/core/scripts/ai-native-research-*` 已统一到两个薄 helper：Python `pathlib`、Node `node:path`/`fileURLToPath`；仓库根由模块自身锚点解析，不依赖 cwd。
- 引擎优先级固定为：显式 `STEPMARK_RESEARCH_ENGINE` > 源码构建产物默认位置。相对 override 以 repositoryRoot 为基准；仓库外绝对路径允许，但只以逻辑标识 + SHA-256 记入报告，不强制 `relative_to`。
- 旧 `ai-native-research-experiments.py` 的固定 `.exe` 与 `relative_to(ROOT)` 已修复；phase3 fixture 生成器同样改用 helper。
- A 所有权的生产路径问题只登记，不修改：C17 manifest、`HABIT_FIT_NATIVE_MANIFEST`、habit-fit 工具与 app 脚本的 `process.cwd()`。
- 未覆盖：UNC/网络盘、符号链接、大小写敏感文件系统、Linux/macOS/WSL/容器、非 Windows 交叉编译（DEFERRED_BY_USER）。

## 逐项清单

| # | 路径 + 行号 | 触发条件 | 复现 | 影响 | 负责人 | 建议 | 结果 |
|---|---|---|---|---|---|---|---|
| 1 | `packages/core/scripts/ai-native-research-experiments.py:25`（旧）/ `:22-31`（现） | 仓库换盘符、复制目录，或引擎不在 `E:` | 在含空格/中文副本运行脚本；旧代码固定 `.../target/release/stepmark-research-engine.exe` | 找不到引擎；无法在外部二进制上运行 | B | 改用 `ai-native-research-path.py:engine_path()` | FIXED |
| 2 | `packages/core/scripts/ai-native-research-experiments.py:449`（旧） | `STEPMARK_RESEARCH_ENGINE` 指向仓库外 | 旧代码 `BINARY.relative_to(ROOT)` 抛 `ValueError`，报告无法写出 | 外部 override 无法生成报告 | B | 改为 `engine_identity()`：仓内相对标识，仓外 `external:sha256:<hash>` | FIXED |
| 3 | `packages/core/scripts/ai-native-research-phase3-fixtures.py:20`（旧）/ `:20-27`（现） | 非 `E:` 副本或外部引擎 | 旧代码固定 `.exe` 与 `E:\StepMark` 隐含位置 | fixture 再生成失败或误用旧 binary | B | 改用共享 Python helper | FIXED |
| 4 | `packages/core/scripts/ai-native-research-verify.mjs:26,467,472` | 外部/副本引擎；报告被归档 | 旧输出写 `binary` 绝对路径 | 报告泄露本机用户名；跨机不可比 | B | 新报告写 `engine: <repo-relative-or-external-hash>`，错误信息同样脱敏 | FIXED |
| 5 | `packages/core/scripts/ai-native-research-path.py:29-56`；`ai-native-research-path.mjs:18-54` | 相对 override、从非根 cwd 启动、外部引擎、缺 binary | `STEPMARK_RESEARCH_ENGINE=some/path python ...path.py --require-engine`；`node ...path.mjs --require-engine` | 相对 override 旧实现按 cwd 解析，可能指向错误文件 | B | override 相对 repositoryRoot 解析；缺 binary 时 `engineExists:false` + 非零退出；外部文件仅输出 hash | FIXED |
| 6 | `packages/core/scripts/ai-native-research-dataset-inventory.py:74` | 仅报告仓库内 LEARNING BRAIN 文件 | 在副本运行 | 该文件始终位于 ROOT 内，`relative_to` 不触发仓库外失败 | B | 保留；若将来允许外部数据集，改用逻辑标识 + hash | OK（无改动） |
| 7 | `packages/core/scripts/ai-native-research-phase3-reference.py:4` | 任意 cwd | 直接 `python -B .../phase3-reference.py` | 不调用引擎，只读 request fixtures；无路径失败 | B | 维持独立参考，不引入引擎路径 | OK |
| 8 | `docs/research/ai-native-v3/HANDOFF.md:34`；`docs/engineering/AI_NATIVE_PROGRESS.md` 多处 `file:///E:/StepMark/...`；旧 `HANDOFF.md` 记录 `E:\StepMark` | 阅读历史报告；复制报告到外部 | 全文检索旧文档 | 历史工况可能被误当成当前执行依赖；含本机路径/用户名 | B（历史文档） | 历史内容不篡改；本审计与新报告不复用绝对路径；执行依赖以 helper 为准 | HISTORICAL |
| 9 | `packages/core/native/bin/stepmark-habit-fit-c17-v1.exe.manifest.json:4,6-20,22` | 仓库换盘/复制；重编译后未更新 manifest | 在副本读取 manifest：`binary` 与 `compileArgs` 仍是原 `E:` 盘绝对路径 | 路径与 provenance 失真；运行时用 `basename` 仍能找到同目录 exe，但审计/复现会指向旧位置 | A | 生成 manifest 时写仓库相对路径或由安装器重写；重编译后校验 hash | OPEN（A） |
| 10 | `apps/web/src/server/native/habit-fit-runtime.ts:17-18` | `HABIT_FIT_NATIVE_MANIFEST` 为相对路径且 cwd 非仓库根 | 从任意目录启动 Worker，传入相对 manifest | `resolve()` 以 cwd 为基准，可能读错/抛 `NATIVE_BINARY_UNAVAILABLE` | A | 相对路径以 repositoryRoot/installRoot 为基准；测试补非根 cwd 用例 | OPEN（A） |
| 11 | `apps/web/src/server/native/habit-fit-runtime.ts:19-22` | 打包/安装目录层级变化 | 将 Web 构建产物放到不同深度 | `import.meta.dirname` 相对层级假设失效 | A | 安装资源布局或显式配置优先；启动时 fail closed 并给逻辑标识 | OPEN（A） |
| 12 | `packages/core/scripts/build-habit-fit-c.mjs:12-14`；`compare-habit-fit-c.mjs:21-23`；`benchmark-habit-fit-ipc.mjs:656-658`；`measure-habit-fit-resources.mjs:19-21` | 用户显式 `--output=` 相对路径且 cwd 非仓库根 | 在任意目录运行并传 `--output=out.json` | 输出落到 cwd，不是仓库验证目录；不改变引擎解析 | A | 文档明确相对 cwd 属用户输出语义，或相对 repositoryRoot 并打印绝对目标（脱敏） | OPEN（A，低风险） |
| 13 | `apps/web/scripts/acceptance-ai-provider.mjs:28`；`acceptance-native.mjs:14`；`acceptance-recovery.mjs:30`；`benchmark-chat-under-load.ts:673`；`benchmark-model-fit-worker.ts:561`；`create-local-account.ts:9` | 非根 cwd 或 `.env` 不在 cwd | 从仓库根外运行验收脚本 | `.env`/输出可能定位失败或写错目录；属显式输出/本地工具语义 | A | 统一安装/仓库根基准；`loadEnvConfig` 用明确项目根 | OPEN（A，低风险） |
| 14 | 无仓库内 `.cargo/config.toml`；`CARGO_TARGET_DIR` 未在 tracked 配置中设置 | 用户环境设置 `CARGO_TARGET_DIR` 或自定义 target 三元组 | 设置后运行 `ai-native-research-verify.mjs` | 默认 `target/release` 不存在，verify 明确报缺 binary；不会静默改算 TS | B | 显式 `STEPMARK_RESEARCH_ENGINE` 指向实际 release binary；报告记录 override 状态与 hash | OK（fail closed） |
| 15 | 工具链：旧 HANDOFF 记录 `<USER_HOME>\.cargo\bin` | 换机/换用户 | 新环境 PATH 不含 cargo | 旧文档不能作为执行依赖 | B | 新 HANDOFF 只写 `cargo`/`rustc` 版本与构建命令，不写用户目录 | HISTORICAL |
| 16 | `deploy/windows/**`、`deploy/windows/README.md`、`deploy/scripts/production-preflight.test.mjs` | Windows 本机部署；Linux Worker/容器不适用 | 本机 Windows 路径脚本 | 未发现 B 需修改的科研路径；Linux/Compose/Worker 路径按任务书延期 | A / DEFERRED | 仅登记；不实施非 Windows 验证 | DEFERRED_BY_USER（非 Windows 部分） |
| 17 | `apps/web/prisma/**`、`DATABASE_URL` | 本地隔离 PG | tracked Prisma/seed 只读 `DATABASE_URL`；未发现硬编码 DB 文件路径 | 无科研路径影响 | A | 由 A 在系统验收中实跑隔离 PG | OK（B 不依赖 DB） |

## 复现实测

| 场景 | 命令/条件 | 结果 |
|---|---|---|
| 原目录 | `E:\StepMark`，非根 cwd | Python/Node helper `ok:true`；release CLI 通过 |
| 空格 + 中文副本 | `.../Temp/StepMark 路径 测试`，非根 cwd | 独立参考 70/70；helper 通过 |
| 仓库外引擎 override | 副本内 `STEPMARK_RESEARCH_ENGINE` 指向临时目录引擎 | verify 16 项契约检查通过；报告只记 `external:sha256:...` |
| 相对 override | `STEPMARK_RESEARCH_ENGINE=packages/core/native-research/target/release/...`，cwd 非仓库根 | 以 repositoryRoot 解析成功（旧实现会按 cwd 失败） |
| 缺 binary | override 指向不存在文件 | helper `engineExists:false` 且非零退出；verify 报 `release binary not found`，不自造结果 |
| 错误路径/未知模型 | 未知 modelCode | 协议错误后进程退出；不污染其他模型状态（Rust 边界测试） |

## 隐私与日志

- 新报告使用仓库相对路径或 `external:sha256:<hash>`；不写用户名、密钥、原始私密数据。
- 历史报告中的本机绝对路径保留原文，不在新报告中复制。
- Git Bash 控制台可能把中文路径显示为乱码；路径解析与文件读写成功，可设 `PYTHONIOENCODING=utf-8`。