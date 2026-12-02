# 路径审计与路径实测

日期：2026-12-02。平台：Windows 10.0.26300 x64；Shell：Git Bash。逐项问题见 `docs/research/ai-native-v3/phase3/PATH_AUDIT.md`。

## 范围与规则

B 侧研究脚本与 helper：

- `packages/core/scripts/ai-native-research-verify.mjs`
- `packages/core/scripts/ai-native-research-path.mjs`
- `packages/core/scripts/ai-native-research-phase3-fixtures.py`
- `packages/core/scripts/ai-native-research-phase3-reference.py`
- `packages/core/scripts/ai-native-research-phase3-experiments.py`
- `packages/core/scripts/ai-native-research-phase3-b08x.py`
- `packages/core/scripts/ai-native-research-path.py`

规则：仓库根由脚本自身锚点解析，不依赖 `process.cwd()`；不写死盘符；路径含空格/中文可用；引擎优先级为显式 `STEPMARK_RESEARCH_ENGINE` > 源码构建默认位置；相对 override 以 repositoryRoot 为基准；外部引擎报告只记逻辑标识 + SHA-256。

## 脚本审计结果

| 文件 | 路径来源 | 结论 |
|---|---|---|
| `ai-native-research-verify.mjs` | Node helper（`fileURLToPath(import.meta.url)` + `node:path`） | 通过；日志/报告写 `engineIdentity` |
| `ai-native-research-path.mjs` | 自身 URL；env/默认引擎 | 新增；相对 override 以 repositoryRoot 解析 |
| `ai-native-research-phase3-fixtures.py` | 共享 Python helper | 已移除固定 `.exe` |
| `ai-native-research-phase3-reference.py` | `Path(__file__).resolve().parents[3]` | 通过；不调用引擎 |
| `ai-native-research-phase3-experiments.py` | `Path(__file__).resolve().parents[3]` + 同目录 reference | 通过 |
| `ai-native-research-phase3-b08x.py` | 共享 Python helper | 新增；真实 release CLI |
| `ai-native-research-path.py` | 自身 `__file__`；env/默认引擎 | 新增；外部引擎仅输出 hash |
| `ai-native-research-experiments.py` | 共享 Python helper | 旧固定 `.exe`/`relative_to` 已修复 |

A 所有权（只读登记，未修改）：

- `packages/core/native/bin/stepmark-habit-fit-c17-v1.exe.manifest.json` 的 `binary`/`compileArgs` 仍含原盘绝对路径。
- `apps/web/src/server/native/habit-fit-runtime.ts:17-22` 的相对 `HABIT_FIT_NATIVE_MANIFEST` 以 cwd 解析。
- `benchmark-habit-fit-ipc.mjs`、`build-habit-fit-c.mjs`、`compare-habit-fit-c.mjs`、`measure-habit-fit-resources.mjs` 与 app 验收脚本的 `process.cwd()` 仅用于用户显式输出/本地 `.env`。

## 实测 1：原目录 + 非根 cwd

```bash
cd /c
python -B "/e/StepMark/packages/core/scripts/ai-native-research-path.py" --require-engine
node "/e/StepMark/packages/core/scripts/ai-native-research-path.mjs" --require-engine
```

两者均 `ok:true`、`engineExists:true`，`engineIdentity` 为 `packages/core/native-research/target/release/stepmark-research-engine.exe`。Python 与 Node 的盘符大小写不同（`E:\stepmark` / `E:\StepMark`），Windows 文件系统不区分大小写。

原目录验证：reference 70/70、verify 16 项契约检查/62 次执行、B08X 10 类路径通过、Rust 73 测试、core 264 测试。

## 实测 2：相对 override + 非根 cwd

```bash
cd /c
STEPMARK_RESEARCH_ENGINE=packages/core/native-research/target/release/stepmark-research-engine.exe \
  python -B "/e/StepMark/packages/core/scripts/ai-native-research-path.py" --require-engine
STEPMARK_RESEARCH_ENGINE=packages/core/native-research/target/release/stepmark-research-engine.exe \
  node "/e/StepMark/packages/core/scripts/ai-native-research-path.mjs" --require-engine
```

两者 `engineOverridden:true`、`engineExists:true`、`ok:true`；相对路径以仓库根解析，而不是 cwd。旧实现 `resolve(override)` 会落到 cwd，本项覆盖该回归。

## 实测 3：全新空格 + 中文副本

副本根：`<TEMP>/StepMark 路径 测试 20261202`（另一目录，含空格与中文；不记录用户目录全名）。复制 study scripts、`packages/core/src`、fixtures（请求 + expected）、release 引擎；从 `C:\` 非根 cwd 运行。

| 命令 | 结果 |
|---|---|
| Python helper `--require-engine` | `ok:true`，`engineIdentity` = 默认 release 相对路径 |
| `phase3-reference.py --write` | `70/70 independent reference checks passed` |
| `verify.mjs`（tsx loader 指向原仓库 node_modules） | `16 contract checks passed across 62 executions` |
| `phase3-b08x.py --write` | informative gain 0.4946 nats；隐私/冷却/拒绝/错误尺度路径全部按声明返回 |

中文路径在 Git Bash 控制台显示为乱码，但脚本退出码 0、文件存在、数值检查通过；可设 `PYTHONIOENCODING=utf-8` 改善显示。

## 实测 4：仓库外引擎 override

引擎复制到副本之外的独立目录（含空格）：

```bash
STEPMARK_RESEARCH_ENGINE="<TEMP>/StepMark-外部引擎/test engine.exe" \
  python -B "<副本>/packages/core/scripts/ai-native-research-path.py" --require-engine
STEPMARK_RESEARCH_ENGINE="<TEMP>/StepMark-外部引擎/test engine.exe" \
  python -B "<副本>/packages/core/scripts/ai-native-research-phase3-b08x.py" --write
```

结果：`engineOverridden:true`、`ok:true`；报告写 `external:sha256:9463d535...e654f`，不写外部绝对路径，不调用 `relative_to`。B08X 在此外部引擎上同样通过。

## 实测 5：缺 binary / 错误配置

```bash
cd /c
STEPMARK_RESEARCH_ENGINE="missing-engine.exe" \
  python -B "<副本>/packages/core/scripts/ai-native-research-path.py" --require-engine
```

结果：`engineExists:false`、`ok:false`、退出码 1；Node helper 同样退出 1。verify 缺 binary 时抛 `release binary not found: <identity>`，不自造输出、不静默改算 TS。

## 实测 6：旧脚本路径入口 smoke

只加载模块、不重跑完整旧实验：

```text
ai-native-research-experiments.py True stepmark-research-engine.exe
ai-native-research-phase3-fixtures.py True stepmark-research-engine.exe
```

两项 `BINARY` 均由 helper 解析到存在的 release 引擎；固定 `.exe` 与 `relative_to(ROOT)` 已消除。按任务书，旧实验公式未改，因此不重跑完整旧科研结果。

## 未覆盖 / 延期

- UNC/网络盘、符号链接、大小写敏感文件系统、含换行/非 BMP 表情路径。
- Linux/macOS/WSL/容器、非 Windows 交叉编译、Linux Worker/部署（DEFERRED_BY_USER）。
- A 所有权的生产路径问题未修改，见 PATH_AUDIT 第 9–13 项。