# Windows Web 发布验证修复

审查基线为 `main@5bdbbae`。Windows Server 2025 作业运行 Node.js `24.14.1`。搬迁后的 HTTP 验收在 11,234 毫秒处进入 `GET /login` 的 `ECONNRESET`，对应的总时限为 120 秒。故障记录显示数据库检查通过、Worker 已启动、启动进程仍在运行，且该进程仍拥有 `127.0.0.1:8080` 的监听端口。[原 Windows 作业](https://github.com/konxing/StepMark/actions/runs/47611352496/job/145961518523)

## 连接复用的复现

在本机 Windows 上使用同一版本 Node.js，另启一个只监听 `127.0.0.1` 临时端口的 `node:http` 进程。健康响应已完整读取，客户端空闲一轮后执行 `execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Start-Sleep -Milliseconds 5900"])`，再调用同一来源的 `fetch("…/login")`。服务端记录每个请求的对端端口及套接字关闭事件，客户端从 `undici:client:sendHeaders` 读取相应本地端口。

| 测试条件 | 观察结果 |
| --- | --- |
| 同源立即访问登录页 | 两个请求复用同一连接，登录 GET 返回 200 |
| 同步 PowerShell 阻塞 6,168 毫秒或 6,978 毫秒 | 登录 GET 选择了刚关闭的健康连接，两次均产生 `ECONNRESET`。服务端未收到登录请求 |
| 短空闲时限下，分别同步阻塞或异步等待约 640 毫秒 | 同步路径复用已关闭连接并返回 `ECONNRESET`。异步路径使用新连接且返回 200 |
| 健康探测使用独立连接并明确关闭 | 即使客户端同步阻塞约 6.8 秒，登录 GET 仍通过另一连接返回 200 |

受控服务的实际 `keepAliveTimeout` 为 5,000 毫秒，`keepAliveTimeoutBuffer` 为 1,000 毫秒。同步阻塞发生在 HTTP 客户端的事件循环，使其无法及时处理空闲连接的关闭事件。原失败作业记录了监听、进程和错误，连接复用的证据来自上述对照实验。

同样的旧调用顺序随后在隔离 PostgreSQL 和真实 StepMark 生产 Web、Worker 上复现。同步 PowerShell 占用 6,793 毫秒后，健康请求与失败登录请求都选择了本地端口 `65496`。服务端日志显示该健康连接已经关闭，登录 GET 未进入处理器。启动进程、Worker 和原生资源宿主仍在运行，下一次独立健康检查通过，新连接的登录页返回 200 并带正确的 CSP。实验结束后由启动器回收受管进程。

`owned-process-observability.mjs` 将 HTTP 冒烟使用的进程树、资源统计及回收查询改为异步。PID、创建时间、归属、线程和内存的断言继续由同一套夹具执行。`loopback-health.mjs` 通过独立的直连连接完成探活，`local-site.test.mjs` 完整读取或释放响应，并在每次启动和重启时实际验证登录页。真实服务的 HTTP 设置、Web 和 Worker 生命周期由已有生产代码管理。新增的诊断只记录阶段耗时、监听归属、HTTP 状态、套接字编号及错误码。

`release-smoke.test.mjs` 仅在搬迁后的本机验收子进程中处理代理继承，提交中包含验证探活连接退出连接池的专门用例。浏览器和普通业务连接仍按现有流程处理。

## 原始公开题库

Linux 作业在 `ORIGINAL_PUBLISHED_BANK_LOCK_DRIFT` 失败。历史锁校验整个 `seed.ts`。对 `d2d8377` 的原始文件独立核对得到 Git blob SHA-1 `bd498a75ae1cf4ef0c6b54a90d3437c5a0b23a28` 和 SHA-256 `9300803e6d86d611675180bb5db2992ac439dcef9c99e3129fcb6dee974fab5f`。用 TypeScript AST 读取旧、新提交中创建用的对象并逐字段比较，两份种子文件的一个构念和 16 个题目完全一致，包括 UUID、题干、选项、答案、解析、表单顺序和发布日期。变动来自数据库写入改为事务。[原 Linux 作业](https://github.com/konxing/StepMark/actions/runs/47611352496/job/145961518305)

新锁只覆盖版本化的 `original-logic-bank-v1.json`，历史摘要仍在 `historicalSeed` 中。种子脚本和题库验证共同读取该数据。双重摘要检测内容改动，并继续接受 LF 和 CRLF 检出。发布装配显式携带数据文件，完整包封装把它列为必需文件。题库的结构测试沿用原有题量、技能蓝图和未校准状态。

## 定向验证命令

```powershell
node --test --test-concurrency=1 deploy/windows/loopback-health.test.mjs deploy/windows/deployment-contract.test.mjs deploy/windows/service-lifetime.test.mjs
node --test packages/core/scripts/audit-original-forms.test.mjs
node packages/core/scripts/audit-original-forms.mjs --verify
node apps/web/scripts/with-isolated-postgres.mjs --migrate --seed node --test apps/web/test/windows-setup-database.test.mjs
node apps/web/scripts/with-isolated-postgres.mjs --migrate node --test --test-concurrency=1 deploy/windows/release-smoke.test.mjs
```

本机 Windows 定向验证中，15 项 HTTP、进程生命周期及资源宿主回归通过，4 项原始题库测试和独立审计通过。隔离 PostgreSQL 应用 30 项迁移并初始化种子，两项数据库检查逐条比对题库和验证迁移锁。生产构建与搬迁后的完整 HTTP 冒烟均退出 0。

搬迁后的第一次启动中，健康探测、进程树、资源采样和登录页分别耗时 1,938、546、488、52 毫秒。第二次启动分别为 1,497、483、480、18 毫秒。两次登录页都从另一条直连套接字返回 200。Web Dashboard、桌面 PKCE 和工作区授权、AI 提案、反馈、回执及撤权通过。两次停止后的受管进程计数和应用数据库连接计数均为零。
