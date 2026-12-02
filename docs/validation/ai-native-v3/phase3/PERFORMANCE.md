# 性能记录

日期：2026-12-02。Windows 10.0.26300 x64。Release 二进制：`packages/core/native-research/target/release/stepmark-research-engine.exe`。

## 构建

- `cargo build --release --locked`：成功；增量编译约 7.6 s（本机缓存已存在，不代表冷构建）。
- 二进制大小：3,198,793 bytes。
- 未启用多线程；请求预算 `maxThreads` 支持 1–8，但夹具均为 1。

## 单请求延迟

每个夹具用独立进程运行 20 次，记录端到端时间（进程启动 + JSON 解析 + 计算 + 输出），单位 ms。进程启动占主要部分。

| 模型 | 夹具 | 中位数 | 最大值 |
|---|---|---:|---:|
| B03 | hier-select | 15.85 | 23.36 |
| B03 | hier-predict | 14.76 | 15.72 |
| B03 | hier-score | 13.84 | 43.33 |
| B05 | context-select | 17.31 | 18.20 |
| B05 | context-predict | 13.39 | 14.89 |
| B05 | context-score | 13.77 | 16.05 |
| B07 | learning-select | 15.69 | 41.06 |
| B07 | learning-predict | 13.87 | 15.12 |
| B07 | learning-score | 13.61 | 15.32 |
| B09 | intervention-decide | 14.44 | 39.48 |
| B09 | intervention-score | 13.31 | 14.59 |

## 解释与限制

- 这些是**冷进程单请求**数值，不是常驻吞吐；不能外推为服务端 QPS。
- 单次最大值的抖动来自操作系统调度/杀软扫描；中位数更稳定。
- B03 select 的 40 评级、B05 select 的 60 完整行、B07 select 的 120 天事件、B09 decide 的固定目录均为夹具规模，不代表最大数据量。
- 未测量峰值内存、CPU 占用、长时间稳定性或并发；不得声称已做容量测试。
- 未在 Linux/WSL/容器/macOS 运行；这些平台 DEFERRED_BY_USER。

## 复现

```bash
# 示例：单请求计时（PowerShell 或 Python 均可）
python - <<'PY'
import statistics, subprocess, time
from pathlib import Path
binary = Path('packages/core/native-research/target/release/stepmark-research-engine.exe')
line = Path('packages/core/src/ai-native-research/fixtures/hier-select.json').read_text()
times = []
for _ in range(20):
    start = time.perf_counter()
    subprocess.run([str(binary)], input=line, text=True, capture_output=True, check=True)
    times.append((time.perf_counter() - start) * 1000)
print(statistics.median(times), max(times))
PY
```