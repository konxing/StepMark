# V3.7.1 本地验收命令

Windows 11 build 26300、Node 24.14.1、PostgreSQL 17.11、Next.js 16.4.6。使用本地可信 C17 清单、Rust 引擎和 Windows 资源宿主。各次写入验证由 `with-isolated-postgres.mjs` 建立并核验独立的数据目录与环回地址。

| 检查 | 目录 | 命令 | 结果 |
|---|---|---|---|
| 完整 Web 回归 | 仓库根目录 | `npm.cmd run test:integration --workspace @stepmark/web` | 退出 0，475 通过，0 失败，0 跳过，含 64 个标注边界场景 |
| 最终对话与授权定向复验 | `apps/web` | `node scripts/with-isolated-postgres.mjs --migrate node --import tsx --test --test-concurrency=1 test/assistant-v371.test.ts test/assistant-goal-command.test.ts test/assistant-goal-flow.test.ts test/assistant-provider-context.test.ts test/assistant-follow-up-gate.test.ts test/v366-product-evidence.test.ts` | 退出 0，41 通过，含完整回归后的回复清理变更 |
| Web 静态与模块边界 | `apps/web` | `node --test test/*.test.mjs` | 退出 0，27 通过 |
| 类型检查 | 仓库根目录 | `npm.cmd run typecheck` | 退出 0 |
| 生产构建 | 仓库根目录 | `node apps/web/scripts/with-isolated-postgres.mjs --migrate node $npmCli run build` | 退出 0 |
| Windows 搬迁发布冒烟 | 仓库根目录 | `node apps/web/scripts/with-isolated-postgres.mjs --migrate node --test --test-concurrency=1 deploy/windows/release-smoke.test.mjs` | 最终退出 0，1 通过。基线同路径同样通过。本轮两次 Edge 夹具诊断失败后复验通过。 |
| Windows 部署契约 | 仓库根目录 | `node --test --test-concurrency=1 deploy/windows/deployment-contract.test.mjs` | 退出 0，3 通过 |
| Windows、微信客户端 | 仓库根目录 | `node --test apps/desktop/scripts/verify-desktop.test.mjs apps/wechat-miniapp/scripts/verify-layout.test.mjs apps/wechat-miniapp/scripts/api-client.test.mjs` | 退出 0，23 通过 |
| Windows 原生库与桌面可执行文件 | `apps/desktop/src-tauri` | `cargo test --locked --lib --features custom-protocol` 与 `cargo build --locked --features custom-protocol` | 两项退出 0，7 个 Rust 测试通过，可执行文件链接成功 |
| 锁定检索样本 | `apps/web` | `node --import tsx scripts/validate-v370-retrieval.ts $dataDir` | 退出 0，读取本地缓存的 96 个原探针 |
| 检索与证据资源 | `apps/web` | `node scripts/with-isolated-postgres.mjs --migrate node --import tsx scripts/validate-v370-query-cost.ts` | 退出 0，1,042 条历史夹具 |
| 当前与 V3.7.0 摘要成本 | `apps/web` | `node scripts/with-isolated-postgres.mjs --migrate node --import tsx scripts/validate-v371-context-cost.mjs` | 退出 0，交错 24 组配对测量 |
| 真实 API | `apps/web` | `node scripts/with-isolated-postgres.mjs --migrate node --env-file=.env.local --import tsx scripts/validate-v371-live.mjs` | 首次夹具检查失败且未调用 Provider。修正后完整试验和定向复验退出 0，共 54 次真实请求。 |

`$npmCli` 指 Node 安装目录里的 `node_modules/npm/bin/npm-cli.js`。构建和冒烟用到 `HABIT_FIT_NATIVE_MANIFEST`、`RESEARCH_NATIVE_BINARY`、`RESEARCH_NATIVE_SHA256`、`STEPMARK_NATIVE_RESOURCE_HOST` 和 `STEPMARK_NATIVE_RESOURCE_HOST_SHA256`。研究回归还使用对应的 `STEPMARK_PHASE3_TEST_*` 路径和哈希。参见 [运行时路径](../../architecture/RUNTIME_PATHS.md) 和 [Windows 启动与搬迁](../../../deploy/windows/README.md)。

真实 API 定向复验参数为 `--focus-follow-up`、`--goals-only` 和 `--goals-only --explicit-goal-draft`。调用与费用见 [Provider 账本](provider-ledger.json)。Windows 症状及本地最终里程碑见 [冒烟记录](windows-smoke.json)。
