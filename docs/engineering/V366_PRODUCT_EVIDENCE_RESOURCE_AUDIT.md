# StepMark V3.6.6 产品闭环、证据与 Windows 资源审计

基于 `5351bc6` 的结果见[最终产品验收](#最终产品验收)。下文先保留 V3.6.6 实施轮记录。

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

## 最终产品验收

2026-12-04（北京时间）。执行前 `HEAD` 与本地 `origin/main` 均为 `5351bc66dabd99cb36672cd4450b60010c2c80be`，工作区干净。数据库命令均由 `with-isolated-postgres.mjs` 创建 Windows PostgreSQL 17 临时实例，连接只走 `127.0.0.1` 随机端口。执行前核对 `DATABASE_URL`、`DIRECT_URL`、实例端口和实际数据目录。测试迁移和公共合成夹具只载入各自临时实例。

### 真实 AI 与证据写入

使用现有 DeepSeek `deepseek-flash`，经真实助手路由发出 **6 次**请求，均返回 HTTP 200。测试使用合成陈述和两份隔离账号，出站检查逐次验证候选数量、账号隔离以及授权状态。真实调用发生在修复前。

| 场景 | Provider 提案 | 实际行为 | 结果 |
| --- | --- | --- | --- |
| 新行为 | `create` | 新增 1 条，revision 0 | 通过 |
| 补充同一次行为 | `enrich` | 更新原记录，revision 1 | 通过 |
| 重复描述 | `duplicate` | 0 次写入，仍为 1 条、revision 1，回执误显示 `none` | 原始失败，见定向复验 |
| 更正 | `correct` | 更新原记录，revision 2 | 通过 |
| 依据不足 | `clarify` | `needs_confirmation`，0 次写入 | 通过 |
| 关闭成长证据授权 | 无 | 请求未提供历史候选，0 次写入 | 通过 |

终态为 1 条成长证据、0 条独立能力评分记录，未产生 B05 任务。真实 Provider 本次未返回通过原文 grounding 的情境候选。真实 PostgreSQL 配合受控 Provider 另行验证候选能进入待确认状态，用户确认后仍是无评分的自述。能力读取无 level，B05 输入层拒绝把该行作为合格测量情境。历史候选须显式授权且只来自本人。脱敏真实验收日志 `live-deepseek-v366.log`，检查程序因重复回执错误退出 1。修复后的真实 Provider 复验超出 6 次请求额度，状态为未验证。

重复回执的代码缺陷在 `work-evidence-proposal.ts`。无法通过结构解析的新版提案会进入旧三字段回退，可能丢掉重复或澄清状态。真实请求日志只保留了操作类型，未保留实际不合规字段。修复要求重复操作依然具有本人候选 ID、匹配的修订号和本轮原文锚点。对写入无作用的多余字段被丢弃，无法验证的新版提案进入待确认，写入提案保留严格校验。`assistant-provider.ts` 明示重复提案格式。

### GitHub 与 Windows 发布

指定提交的 [Continuous Integration #422](https://github.com/konxing/StepMark/actions/runs/47239671224?check_suite_focus=true) 失败。通用 `verification` 通过。`windows-web-verification` 在搬迁发布冒烟的第一次进程树快照触发 `spawnSync powershell.exe ETIMEDOUT`，未走到 Web 数据库回归。验收脚本将 CIM 查询压缩为所需字段，对已知 PID 使用服务端过滤，为首次冷启动快照保留 12 秒上限。归属、进程退出及回收断言保留。远端结果对应指定提交，待用户提交后才能获得本地修复的远端结果。 [Windows 作业](https://github.com/konxing/StepMark/actions/runs/47239671224/job/144727723003)

本地发布冒烟还分别发现旧 A/B 卷文案断言和 Edge 研究授权定位失效。`local-site.test.mjs` 现在验证新账号可直接进入独立练习、仪表盘不出现旧流程，并通过真实 HTTP 验证 `workspace-v1` 显式授权、旧凭据禁止访问助手和新版凭据注销。Edge 夹具使用当前研究授权文案并继续检查计算结果及刷新后回执。保留两次首次失败日志。

[Windows Desktop #40](https://github.com/konxing/StepMark/actions/runs/47239671117?check_suite_focus=true) 和 [部署镜像检查 #86](https://github.com/konxing/StepMark/actions/runs/47239671128?check_suite_focus=true) 均通过。桌面源码包版本 `0.3.2`，工作流生成安装程序 SHA-256 清单。下表为 GitHub Artifacts 返回的 ZIP 归档摘要。验收沿用此次工作流的安装包证据，本地补测发布目录及授权接口。

| Windows Desktop 归档 | Artifact ID | GitHub SHA-256 |
| --- | ---: | --- |
| StepMark-Windows-Local-unsigned-preview | 15789972569 | `0b20da8114b3f40e274aba6fefcbe7bc131514b9b10ececc58be705def2de479` |
| StepMark-Windows-Server-Manager | 15791126807 | `fc6e1f434e1ef6ac9f94d1b6d6043bcdc1ec3d356e6297b64573721e54aea54f` |

### 隔离 PostgreSQL 与回执恢复

`v366-workspace-postgres.test.ts` 走实际路由和事务。它覆盖显式同意、PKCE 授权码单次交换、旧令牌及错误方法拒绝、本人目标状态更新、跨账号拒绝、退出撤销、同编号并发占用、不同编号撞在同一证据快照、并发人工更正、按原编号恢复回执，以及撤权和重新授权后旧情境不可见。带多余字段的重复提案返回 `duplicate`，保留原结果和修订号。有限的 Provider 替身只用于确定性重现服务端分支。

完整回归发现 3 项失败。首次研究 POST 返回仓储原始决策，重放返回带 `jobStatus` 和 `resultSummary` 的投影，导致同一排队回执形状不一致。`assistant/route.ts` 及 `assistant-receipt.ts` 现在共用 owner 范围内的回执投影和授权复核。B06、B10 的两个旧用例尝试通过普通账号修改 `system_verified` 评分，服务器正确返回 403。更新用例验证该拒绝，继续以用户撤回和删除走真实任务失效及重算路径，保留修订、哈希与隔离断言。新增断言还发现 B10 会将已撤回的评分附在发送给 Rust 的快照中。Rust 原本会过滤该行，现于 `habit-ability-research-repository.ts` 读取时即排除，已撤回记录也不会占用 1,000 条候选上限。

Native 产物由当前 Windows 源码生成。全量、定向和发布验证使用同一组 ABI、协议版本与 SHA-256。Rust `describe` 为 `0.1.0`，协议 1，schema 2，`adoptionAllowed:false`。

| Windows 原生产物 | SHA-256 |
| --- | --- |
| C17 `stepmark-habit-fit-c17-v1`，协议 1 | `23b432f5cec076c9cec9c380dbb4784f6964e7fc5dcb5accd0cc97c771071a7d` |
| Rust 研究引擎 | `e297e30fc389f74e268a38f7892d32a60cbabcee19dc69239152ffcaf73645ef` |
| Windows 资源宿主 | `d20f2b4ae338b9957e8d7e4129a0843d78890192faa22e23d30142a40070585c` |

### 执行结果与证据

日志目录 `C:\Users\kkxin\AppData\Local\Temp\stepmark-v366-final-b2102b0ca61946d38a1b108d74f077ad`。Windows 发布验证中的本机服务和 Edge 使用临时发布目录、合成账号与受控 Provider。

| 检查 | 结果 | 退出码 | 日志 |
| --- | --- | ---: | --- |
| 桌面 PKCE 和成长证据基线、工作台事务基线 | 8 项及 2 项通过，0 跳过 | 0 / 0 | `baseline-v366-targeted.log`、`workspace-v366-targeted.log` |
| 重复提案处理定向回归 | 8 项通过，0 跳过 | 0 | `final-v366-targeted.log` |
| Web 完整数据库回归 `npm.cmd run test:integration --workspace @stepmark/web` | 463 项，460 通过、3 失败、0 跳过 | 1 | `final-web-integration.log` |
| 修复后的助手、回执、授权和并发 | 22 项通过，0 跳过 | 0 | `assistant-recovery-final.log` |
| 工作台测试的隔离入口与连接释放复核 | 2 项通过，0 跳过 | 0 | `workspace-isolation-final.log` |
| B06/B10 撤回与删除初次复验 | B06 通过；B10 的已撤回输入断言失败 | 1 | `optional-independent-research-final.log` |
| B10 修复后仓储隔离、撤回与任务重算 | 2 项通过，0 跳过 | 0 | `b10-withdrawal-final.log` |
| 模块边界和三端契约 | 8 项通过，0 跳过；303 个模块、940 条内部依赖和 805 条运行时依赖 | 0 | `final-boundary.log` |
| 最新源码生产构建和 TypeScript 校验 | Next.js 构建成功，43/43 静态页面 | 0 | `production-build-acceptance.log` |
| Windows 发布冒烟前两次 | 旧仪表盘断言失败；随后 Edge 授权定位失败 | 1 / 1 | `windows-release-smoke.log`、`windows-release-smoke-recheck.log` |
| Windows 发布定向复验 | 1 项通过。显式桌面授权、注销、Edge 刷新回执、研究撤权、重启和目录搬迁通过 | 0 | `windows-release-smoke-final.log` |

Windows 复验在回执与发布修复后执行。后续 B10 仓储过滤由专门的 PostgreSQL 回归和最新生产构建验证。冒烟两次停止后的所属进程数都为 0。完整回归按本轮要求执行一次，三项失败均有针对性复验，整套测试在最终源码上的零失败状态未复验。

### 验收边界

本机 Windows 发布目录与桌面工作台的 HTTP 授权已验证。数据库 schema、迁移、依赖锁、桌面分发流程和原生数学保持原版。正式部署的远端 CI 仍为失败状态，需待本地修复由用户提交后复验。真实 Provider 情境确认与真实 B05 校准效度仍未验证。微信真机及重新安装 Windows 包未补测，客户端发布代码沿用该基线的证据。生产数据库和生产环境均保持此次验收前的状态。
