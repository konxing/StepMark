# V3.7.0 验证证据

[主审计](../../engineering/V370_PERSONAL_GROWTH_AUDIT.md) · [机器可读验收账本](ledger.json) · [来源、许可和 SHA-256](../../research/datasets/v370/manifest.json)

## 离线数据与样本

对数据文件进行本地解析，仓库只保存聚合结果。保留各源原许可，使用外部 AI 的请求数为 0。

- [HABIT-Bench Food 检索](retrieval.json)。官方测试集按固定哈希排序选 96 个探针。每条包含 130 个可见历史会话，候选只用用户角色文本。使用同一份输入比较基线 64/12 与当前 1,024/12 排序，按是否命中至少一个支持 ID 定义 recall@12。检索 P50/P95 只计本地排序和选取，Prisma 和 PostgreSQL 的额外开销单独测量。
- [GJP、H-ARC、S1 原尺度结果](research-aggregates.json)。GJP 只用严格在关闭或冻结前的二元预测，问题按时间分开。H-ARC 同时按人和题做留出。S1 按同人同光照配对，按人重采样。三项保持原始量尺。
- LEARNING BRAIN 复验已有聚合文件的结构和样本数，覆盖 81 行和 4,050 试次。
- 64 个预先标注的合成案例检查跨日、复述、更正、撤权、越权以及不确定时间的写入边界。标注来自测试定义，Provider 输出受控，记录于验收账本。
- [查询对照](query-cost.json)记录每个版本 24 次交替采样、SQL 语句数和进程内存。[Windows 资源记录](windows-resources.json)包含两次启动和退出的匿名统计。

## 复现

在仓库根目录执行。将已按清单核对哈希的数据放入指定的本地目录。HABIT-Bench 原文和逐样本标签、GJP 个人预测、H-ARC 作答轨迹及 S1 参与者明细留在本地。

```powershell
python -B packages/core/scripts/validate-v370-datasets.py $dataDir
Push-Location apps/web
node --import tsx scripts/validate-v370-retrieval.ts $dataDir
node scripts/with-isolated-postgres.mjs --migrate node --import tsx scripts/validate-v370-query-cost.ts
Pop-Location
node --test apps/web/test/module-boundaries.test.mjs apps/web/test/assistant-multi-client-compat.test.mjs apps/desktop/scripts/verify-desktop.test.mjs apps/wechat-miniapp/scripts/verify-layout.test.mjs apps/wechat-miniapp/scripts/api-client.test.mjs
npm run test:integration --workspace @stepmark/web
```

集成及发布走隔离 PostgreSQL 包装器，并需要本机可信的 C17、Rust 和 Windows Resource Host 产物。构建和冒烟命令及失败复验见账本。
