# StepMark 3.6.2 Windows 本地交付

2026-12-03，北京时间。基线为 `main@f0439c8bb875c0441dc100db6365f9b480b1ec62`。本轮以 V3.6.2 任务书和接手时的工作树为依据。千问交付的科研实现、协议和夹具，以及 Codex 和 Kimi 已有的验证成果继续沿用。[验收账本](../validation/phase3-kimi/ledger.json) · [前序 Codex 交接](PHASE3_CODEX_HANDOFF.md) · [千问科研交接](../research/ai-native-v3/phase3/HANDOFF.md)

## 任务状态

| 任务 | 状态 | 交付证据 |
|---|---|---|
| K0 基线与交接 | INTEGRATED | 完整读取 V3.6.2，核对工作树、历史账本、锁文件及受信任的 C17 和 Rust 产物 |
| K1 助手决策与长期反馈 | TESTED_DB | 用户配置的 Provider 经原助手入口提供单次有界提案。并发重放只产生一次 Provider 尝试。研究经严格候选、修订、授权与预算核对，闭合独立评分改变下一轮选择 |
| K2 四条应用链 | TESTED_DB | B03 自主接线，B05、B07 和 B09 真正执行 Rust，冻结结果及独立结算通过隔离数据库与 owner 投影 |
| K3 客户端 | TESTED_DEVICE / BLOCKED | Edge 实测授权、B09 建议与刷新后恢复。桌面本地版编译、窗口启动及正常退出通过，桌面 PKCE 在实际 HTTP 服务上通过。小程序通过客户端契约和轮询验证 |
| K4 Windows 搬迁与运行 | TESTED_DEVICE | 在 C 盘含中文和空格的目录从 E 盘构建产物组装发布副本，在非源码 cwd 离线安装生产依赖，运行后停止并重启 |
| K5 统一资源管理 | TESTED_DEVICE | Windows Job 硬限制、两代服务回收、原生故障和恢复、V8 资源样本，以及实际 PostgreSQL 积压处理与运行锁证据 |
| K6 必要验证与交接 | INTEGRATED | 根类型检查初次定位 Web 类型错误，受影响工作区复验及最终生产构建通过。隔离数据库综合检查的失败、定向复验和外部边界见同一账本 |

## AI 能力与模型

| Rust 模型 | Native 实现 | 应用阶段和持久化投影 | 助手 | 本轮真实用户效度 |
|---|---|---|---|---|
| B02 双维习惯 | 已发布 | 选择、预测、评分，习惯页及回执 | 自动 `select` | 未验证 |
| B03 分层习惯 | 已发布 | 冻结预测、独立评分，习惯页及回执 | 自动 `select` | 待获批校准与真实数据 |
| B04 预测融合 | 已发布 | 冻结样本外融合，习惯拟合页 | 应用路径 | 未验证 |
| B05 能力情境 | 已发布 | 选择、冻结预测、独立评分，能力情境 API 和测量页 | 自动 `select` | 待获批 theta 与可比任务 |
| B06 能力测量和波动 | 已发布 | 测量、波动，测量页和回执 | 自动选择测量 | 未验证 |
| B07 双尺度学习 | 已发布 | 选择、冻结预测、独立二元复测，学习 API 和回执 | 自动 `select` | 待独立复测及迁移数据 |
| B08 证据效用 | 已发布 | 有界规则型追问及现有门禁 | 独立追问门禁 | 待真实后验与答案似然 |
| B09 干预建议 | 已发布 | `decide`、独立反馈和 `score`，干预 API 及回执 | 自动 `decide` 或不行动 | 待授权真实闭合反馈 |
| B10 习惯与能力滞后 | 已发布 | 同人配对误差和证据不足，研究面板 | 应用路径 | 未验证 |

六项可选能力根据已认可目标、同一 owner 的证据、当前授权和可信引擎的描述求交集。Worker 回写前复核授权、修订与租约。B05 只使用获批校准，B07 保留单尺度与未知迁移，B09 的进展、拒绝和负担按原尺度独立结算。所有结果保持研究用途与 `adoptionAllowed:false`。浏览器、小程序与 API 使用 POST 的请求编号查询回执。撤权停止轮询和新授权，owner 读取按授权和证据状态投影。[AI 核心](../architecture/AI_CORE.md) · [数据流](../architecture/DATA_FLOW.md)

## Windows 资源验收

### 正常启动、停止与重启

搬迁版 Windows 服务和 Worker 运行两代。两次停止后，已记录的所属进程均退出。Web 池、Worker 池和 Worker 数据库锁连接均回到零。每代恰有一个 Worker 获得运行锁。esbuild 等按需进程影响启动瞬间的总数，验收使用服务、Worker 和宿主身份以及数据库锁区分实例。

### 异常退出、取消与超时

验证了服务根异常退出、Worker 和 Web 异常、控制台信号、stdin EOF、原生请求取消/超时与宿主意外退出。原生进程由 Windows 在开始执行前加入 Job。进程验证按 PID 和创建时间识别，避免把复用 PID 的其他程序误判为残留。

### 重复任务的内存、线程与连接

采样包含 RSS、heapUsed、heapTotal、external、ArrayBuffer、V8 上下文及活跃资源。三轮原生会话每次关闭后只剩测试父进程，线程数回到父进程基线 19。真实服务两代均释放所属进程和数据库连接。该证据覆盖短期重复与释放路径。队列在高水位拒绝新入队，隔离库内四项已接收的到期任务全部完成。

### 内存超限与恢复

服务 Job 最多 16 个活动进程和 2 GiB 私有提交内存。原生 Job 最多 4 个活动进程，内存上限按请求配置。对 64 MiB 上限的实测触发 Windows 资源故障，随后健康任务成功。持续会话同样通过超限后隔离验证。Worker 按总线程与 1024 MiB 原生内存预算调度，保留 C17 空闲会话空间。

### 分配器评估

C17 已复用 workspace 和输入缓冲，Rust 计算在单请求进程内分配并随进程退出回收。保留现有分配器及 ABI。未发现足以支持引入 mimalloc 的分配瓶颈或碎片证据。短样本不用于推断长期内存趋势、生产负载或性能提升。[原生与资源契约](../architecture/NATIVE_COMPUTE.md)

## 构建、验证与回滚入口

- 主要应用代码位于 Web 助手路由、`assistant-decision-application.ts`、各领域研究 handler、客户端研究回执和已有 PostgreSQL Worker。B05 的证据字段使用现有工作树里的 `20261203120000_ability_context_evidence` 迁移。
- 资源改动集中在 `deploy/windows/NativeResourceHost.cs`、`native-process.ts`、`native-resource-monitor.ts`、Worker 配置和诊断。工作树完整文件清单、锁和产物身份见账本。
- 从受信源码构建 Windows 宿主并保留相邻 pin，按 Windows 指引组装和启动。停止时向 launcher 输入 `stop`。回滚 Windows 应用时成对切换 JS、宿主及其 pin，保留 PostgreSQL 历史。经授权的 C17 运维回滚使用 `HABIT_FIT_ENGINE=ts`。运行时读取旧结果使用原引擎身份及原合同。[Windows 操作指引](../../deploy/windows/README.md) · [运行时路径](../architecture/RUNTIME_PATHS.md)
- 工程验证使用受控 Provider、隔离 PostgreSQL 和合成证据。真实外部 Provider 缺本轮明确网络授权。桌面 NSIS 安装与微信开发者工具或真机缺当前工具或凭据。B08X 无可信后验，B06X、B10X 及非 Windows 平台延期。后续独立审计可从这些边界和账本开始。
- 两个早期失败的 Edge 合成测试配置目录在 Windows 临时目录留存，浏览器进程已退出。后续用异步清理跑通正式验收。对旧目录的递归清理请求被本机自动审批拒绝，账本保留目录标识。
- 改动保留在本地工作树。数据库测试的写入、迁移与测试数据均在已核对身份的隔离 PostgreSQL 中完成。
