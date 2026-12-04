# StepMark V3.6.6 产品闭环、证据与 Windows 资源审计

验收日期 2026-12-04（北京时间）。初始工作区干净，`HEAD` 与本地 `origin/main` 均为 `89d330b221349bad6997f27111f1e666d75ee444`。已核对指定交接、架构、队列模块、客户端契约及 V3.6.5 审计。V3.6.5 的 455 项数据库结果只作为历史记录。

本报告对应 70 个代码、界面和测试文件。各变更文件以相对路径排序，每行按「小写 SHA-256、两个空格、路径」生成 UTF-8 清单，LF 连接，无结尾换行，排除本报告。清单 SHA-256 为 `b99feda343174343f9bc1428b8daa0458913bfe3452e28504fff1f3b891d2fd4`。

## 发现与处理

| 项目 | 根因与本轮状态 |
| --- | --- |
| G0 基线 | 已核对。复用 V3.6.5 的请求占用、模块化队列、研究协议校验和依赖边界。 |
| G1 Windows 生命周期 | 已只读核对。快照识别到的常驻 Node.js 属于 MongoDB MCP 和 Codex。Windows Job Object、Worker 单例、租约、取消和原生进程路径的实现沿用基线。 |
| G2 桌面授权 | 已修复。旧桌面凭据只能读取习惯，工作台却已调用助手、目标和研究授权接口。新增显式 `workspace-v1` 浏览器同意，范围绑定签名 PKCE 授权码，交换时沿用一次性事务且签发可区分的桌面令牌。旧凭据提示重新授权。范围校验位于 `desktop-access.ts`，仅允许列出的路径、方法及必要更新字段。保持 Web Cookie、微信 Bearer、过期与撤销检查。桌面仍使用 Windows 凭据存储。 |
| G3 成长证据 | 已接通。桌面原固定发送 `recordGrowthEvidence:false`，且 DTO 丢失真实写入数量。Rust IPC 和工作台现传递该选项、`workEvidenceAdded` 及证据回执。AI、证据记录和研究分别授权，成长证据默认关闭。界面明确区分零条、待确认、保存状态未确认和研究回执。 |
| G4 助手重试 | 已修复。桌面曾重新生成 UUID，Web 与微信仅复用编号及部分历史。三端现冻结编号、消息、报告日、时区、历史、目标、授权及本地会话身份。先查原回执，只有原请求未见占用且仍获授权时才可沿用原提交。已尝试但无回执时保留未确认状态。服务端使用完整请求 HMAC、原有原子占用和同一回执投影，拒绝参数冲突，撤权或重新授权后过滤旧研究结果。旧回执可由本人只读恢复。 |
| G5 行为身份与修订 | 已实现。动作原话 digest 曾将不同日期的行为合并，AI 补充也未按 revision 条件更新。新请求通过 `assistant-growth-application.ts` 和 `work-evidence-proposal.ts` 让配置的 API AI 在同一次调用提出新增、关联、补充、更正或澄清。事务依据 owner、候选版本及当前行 revision 写入。过期提案、重复补充及零命中均不增加保存数。相关快照、参数和队列按已有机制处理。 |
| G6 情境与能力 | 候选闭环已实现，真实研究效度待验证。只有明确授权的本次内容才可生成候选，缺失值省略。用户确认只确认自述情境。B05 沿用独立任务、来源、时间截点、量规、校准和授权门槛，预测输入与事后评分标签仍分开。发现并修复自述记录经手填任务或等级进入部分能力读取的问题。AI 证据及其确认动作不生成正式能力分。 |
| G7 目标分页 | 已接通。服务端按 `updatedAt DESC, id DESC` 排序，沿用 offset。桌面和微信消费 `nextOffset`，按 ID 去重，同一页失败可再读原游标。刷新、账号切换和任务状态更新重置列表，旧响应失效。列表是实时视图，跨页发生移动时可从第一页重新读取。 |
| G8 历史测评 | 已调整。成长、习惯、目标和独立练习可直接进入，历史 A/B 卷保留在独立入口。有本人既有作答的历史参与者仍可依旧实验规则继续。服务端不再向新账号提供旧卷题或接收首次作答。原始分、未完成卷的延迟反馈、题目指纹和公开题目白名单保留。 |
| G9 架构与安全 | 已复核。客户端的请求和分页状态有独立模块，助手、回执、证据提案、候选、存储及授权分开。模块图解析出 303 个模块、941 条内部依赖和 806 条运行时依赖，无循环或非法跨层引用。模块化单体、C17/Rust 确定性计算、队列注册及 `adoptionAllowed:false` 保持。 |
| G10 非数据库验收 | 类型检查、事务替身、模拟 Provider、客户端契约、边界检查和受影响的 Windows Rust 单元测试通过。实际数据库、真实 AI Provider 和发布验收未覆盖。 |

## 证据及数据兼容

- 请求用原 UUID 幂等，`WorkEvidence.id` 表示实际行为，revision 表示修订。新证据的版本化 digest 仅约束同一逻辑请求的写入。历史 digest 原样保留，统计同时展示近 30 个本地报告日内的行为次数和报告天数。重新描述旧行为时由 AI 选择已提供的本人证据引用。候选池最多读取 64 条，最多向 Provider 提供其中 12 条摘要。客户端须明示同意历史摘录。旧客户端未授权时，历史关联不明确的记录停在待确认。
- `reportDay`、`observedOn`、`createdAt` 和时间精度分别处理。可核对的日历日期才能写入 `observedOn`。推断放在已有 JSON 字段的版本化元数据中，未获证实的日期不进入正式时间或研究标签。情境确认复用 owner 与 revision，校验原研究授权代次，确认后仍按自述来源保管。新元数据可由本人导出，旧研究回执的敏感派生内容经受控读取。
- 数据库 schema、迁移、种子、依赖锁和部署工作流均无改动。由于候选历史受预算限制，久远或含糊的描述可能需要人工确认。V3.6.5 原有无正文请求占用保留 30 天。纯聊天缺少持久回执时，客户端无法进一步证实 Provider 是否已完成。

## Windows 进程诊断

实施前快照为 2026-12-03 22:51:21，共 9 个 Node.js。6 个是三个 MongoDB MCP 启动器与服务实例，另有 3 个 Codex 组件。规划阶段早一次快照有 10 个，其中额外一个是随后退出的 Codex MCP 启动器。验收后快照为 2026-12-04 08:29:51，仍为 9 个。按 PID 和创建时间核对父链，Node 执行路径按所属应用归类。以下内存是验收后瞬时数据。

| 归属 | PID ← 父 PID | 创建于北京时间 | 工作集 / 私有 MiB | 线程 |
| --- | --- | --- | --- | ---: |
| MongoDB MCP 启动器 | 13828 ← 3216 | 12-03 02:36:11 | 48.2 / 85.8 | 13 |
| MongoDB MCP 实例 | 10396 ← 23140 | 12-03 02:36:18 | 60.6 / 144.6 | 29 |
| MongoDB MCP 启动器 | 22372 ← 7228 | 12-03 05:05:43 | 50.3 / 83.9 | 13 |
| MongoDB MCP 实例 | 2436 ← 22060 | 12-03 05:05:48 | 61.0 / 144.8 | 29 |
| MongoDB MCP 启动器 | 19680 ← 2196 | 12-03 05:05:50 | 50.4 / 84.8 | 13 |
| MongoDB MCP 实例 | 10284 ← 22532 | 12-03 05:05:52 | 61.1 / 146.6 | 29 |
| Codex artifact host | 916 ← 22876 | 12-04 08:24:26 | 50.5 / 54.1 | 15 |
| Codex CUA | 5260 ← 18864 | 12-04 08:24:30 | 49.0 / 30.7 | 11 |
| Codex MCP 启动器 | 13776 ← 22220 | 12-04 08:24:30 | 58.3 / 71.5 | 15 |

三个 MongoDB 树内均为 `node → cmd → node`，使用系统安装的 Node。启动器的上游 PID 3216、7228、2196 在快照中均已不存在，无法确认最初启动者或三份会话是否是预期配置。若需要减少常驻实例，应从拥有该 MCP 的工具日志核对会话及启动设置。Codex 子进程可沿创建时间匹配到 Codex 或 ChatGPT 父链。实施开始时的 Codex PID 23080、19980、9672 在末次快照中已由上表组件替换。

本轮工具运行了 Node 测试和 TypeScript 检查，以及 Cargo 和桌面测试程序。验收后无可识别的 StepMark Web、Worker 或本轮测试 Node 子进程。未结束其他软件进程。快照未给出 StepMark 泄漏证据，也无法用于证明长期内存曲线。生产进程生命周期代码未修改，沿用既有专项证据。

## 实际验收证据

| 检查 | 入口 | 结果 / 退出码 |
| --- | --- | --- |
| Web 定向纯逻辑与事务替身 | 从 `apps/web` 运行 `node --import tsx --test test/v366-product-evidence.test.ts test/desktop-auth-pkce.test.ts test/assistant-provider-context.test.ts test/work-quote-boundaries.test.ts test/assessment-integrity.test.ts test/quant-adapters.test.ts` | 21 通过，0 失败，0 跳过 / 0 |
| 模块边界及多端协议 | `node --test apps/web/test/module-boundaries.test.mjs apps/web/test/assistant-multi-client-compat.test.mjs` | 8 通过，0 失败，0 跳过 / 0 |
| 桌面与微信契约 | `node --test apps/desktop/scripts/verify-desktop.test.mjs apps/wechat-miniapp/scripts/verify-layout.test.mjs apps/wechat-miniapp/scripts/api-client.test.mjs` | 21 通过，0 失败，0 跳过 / 0 |
| 桌面 Rust | `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml --locked --offline --lib` | 7 通过，0 失败，0 忽略 / 0 |
| 类型和变更格式 | `npm.cmd run typecheck`、`git diff --check` | 均为 0 |
| 最后改动定向复验 | `v366-product-evidence.test.ts`，以及桌面工作台、目标、微信回执与分页用例 | Web 6 通过，客户端 6 通过 / 均为 0 |
| 最后改动类型复验 | `npm.cmd run typecheck --workspace @stepmark/web` | 0 |

开发初次 Web 类型检查因 Prisma JSON 到响应类型的转换被编译器拒绝，已增加形状检查。初次契约测试保留了失败记录，旧用例仍查找被拆出的请求 schema、无分页的桌面签名，或发送缺少账号和授权代次的夹具。修正接入和夹具后通过。最终验收中的 Provider 由内存替身提供，事务、B05 校准形状和分页数据均为合成输入。

真实 PostgreSQL 读写与并发、迁移、seed、真实外部 Provider、微信真机、Windows 安装包和生产构建，本轮验收状态均为未验证。生产构建的仓库 CI 路径会配合隔离 PostgreSQL，本轮采用类型检查。新增与更新的数据库断言保留在仓库中，实际持久化和科学效度的结果仍需另行验证。目前具备审查源码和运行此处非数据库用例的条件，正式部署条件仍待验收。
