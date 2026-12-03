# StepMark V3.6.5 安全与模块化审计

验收基线为 `main@c86fe02950d6af43b3ff9f4b352a4f253b5d2801`。基线三个工作流均通过。修复使用 Windows、Node.js 24.14.1、隔离 PostgreSQL 17.11 和原有 SHA-256 核验的 C17、Rust、Windows 资源宿主。 [主 CI](https://github.com/konxing/StepMark/actions/runs/47088862961) · [Windows Desktop](https://github.com/konxing/StepMark/actions/runs/47088862929) · [部署镜像](https://github.com/konxing/StepMark/actions/runs/47088862829)

## 安全发现和修复

- 普通助手此前缺少 Provider 调用前的原子去重。两个助手分支现共用 `RateLimitBucket` 的条件写入，按用户及规范化后的 UUID 隔离，30 天内至多放行一次。已有回执可直接重放，无回执的重复请求返回原有 `409`。取消或超时保留占用。普通纯聊天只保存请求键哈希及过期元数据。Windows 通过现有过期索引每进程最多每五分钟清理 512 行。
- 助手每用户每小时 30 次，每次最多一次出站调用、15 秒、2200 输出 token 和 16000 字节响应。Gateway 复用固定或显式允许的 Provider 端点，禁止重定向。服务端继续校验身份、资源归属、证据修订与撤权。跨账号总并发和账单金额仍由部署流量及上游配额决定。
- 定向检查了 Cookie Origin、会话范围、提示输出授权、回执归属、凭据文本和原生子进程。CSP 仍含 `unsafe-inline`，属于防护余量。范围内的源码检查没有定位到新的 HTML 注入入口或可确认的凭据泄漏。原生 Worker 继续使用既有哈希验证、租约 fencing 和 Windows Job Object。

## Rust 与 npm 供应链

官方 `cargo-audit 0.23.0` 使用已核验 Windows 发布包和 advisory-db 提交 `181bf75f2fc981102dbe7e47bd398bf2048cb57d`。首次在线撤回检查遇到索引超时，复核使用本机 Cargo 的 crates.io 索引缓存，两份锁的查询错误均清零。 [RustSec 工具](https://github.com/rustsec/rustsec/releases/tag/cargo-audit%2Fv0.23.0)

| Cargo 锁 | 依赖数 | 公告漏洞 | 撤回查询错误 | 其他告警 |
|---|---:|---:|---:|---|
| 原生研究引擎 | 22 | 0 | 0 | 无 |
| 桌面 | 472 | 0 | 0 | chrono 0.4.45 停止维护 |

桌面锁包含 `serde_with → chrono`，而启用 `custom-protocol` 的 `x86_64-pc-windows-msvc` 依赖树无此逆向链。该维护告警暂无修复版本，两个 Cargo 锁均无需升级。npm 原有高危门槛审计为零漏洞。cargo-deny 的增益是许可证和来源策略，Gitleaks 的增益是提交历史扫描。本次采用现有门禁与定向检查。 [chrono 公告](https://rustsec.org/advisories/RUSTSEC-2026-0543.html)

## 模块变化

- 队列保留 26 个公开导出。入队事务复用既有容量锁，数据库模块管理认领、续租及状态写入，执行模块管理取消、超时和回收，调度器按注册处理器派发。研究授权、原生结果验证、持久化和特殊提交归入研究处理器，计算配额与领取语义通过既有 PostgreSQL 用例复核。
- 协议入口保留 6 个公开导出。信封、原始字段、模型输入、结果和分派各有明确模块。41 个已提取校验声明与基线逐字核对，原协议版本、哈希要求和 `adoptionAllowed:false` 由已有夹具及 Web 集成验证。
- 现有边界测试现生成 294 个模块和 898 条内部导入记录，覆盖循环、跨域实现、客户端、原生入口和核心依赖。目标面板类型移到共享契约，双维与层级习惯共用原证据读取实现。通用调度器运行时内部扇出为 3。高扇入集中于安全和数据库基础模块。CI 运行同一个边界入口。

## 验收

| 项目 | 结果 | 退出码 | 证据文件 |
|---|---|---:|---|
| 助手并发与隐私 | 3 通过，含跨进程、取消、普通与研究混合重试 | 0 | `assistant-claims-targeted.log` |
| 队列租约、取消及 Windows 回收 | 13 通过 | 0 | `queue-targeted.log` |
| 协议夹具 | 26 通过，最终导入修复后协议定向 8 通过 | 0 | `protocol-targeted.log`、`protocol-final.log` |
| 模块边界与 CI | 5 通过，actionlint 通过 | 0 | `module-boundaries-final.log`、`workflow-lint.log` |
| 类型检查及生产构建 | 三个工作区通过，Turbopack 构建通过 | 0 | `final-typecheck-recheck.log`、`final-build-recheck.log` |
| Windows 发布冒烟 | 1 通过，Edge 及桌面 PKCE 路径通过，两次停机后进程和数据库连接均为 0 | 0 | `windows-release-smoke.log` |
| 隔离 PostgreSQL 完整集成 | 455 通过，0 失败，0 跳过 | 0 | `final-web-integration.log` |
| RustSec 及 npm | 两份 Rust 锁审计完成，npm 生产审计 0 漏洞 | 0 | `rustsec-summary.json`、`npm-audit-production.json` |

本轮证据保存在 `node_modules/.cache/stepmark-v365`。源码快照、构建身份和日志哈希见 `validation-summary.json`。首次边界检查发现 CSS 解析和拆分后的反向导入，首次生产构建发现 Turbopack 不能解析新增的 `.js` 导入。修复前后日志均保留。验收 Provider 使用合成输入。代码留在本地，修订后的远端 CI 结果待新运行确认。
