# ADR 0002：版本化原生追踪与配置哈希

日期：2026-12-01  
状态：Accepted（本地实现，发布状态未验收）

## 背景

V3.1 的 Rust 研究引擎能重算 locked config 的 `configHash`，但预测/评分入口不能把“参数被改、旧 hash 未改”与合法锁定配置可靠区分。应用侧还需要证明数据库结果对应哪份证据修订、哪个模型语义和哪个实际二进制，而不是只保存一个引擎名称。

C17 与 Rust 的 JSON 数字语义不同：JavaScript JSON 往返会把部分 `1.0` 写成 `1`。如果直接对显示文本或不受控的对象序列化求 hash，合法配置会误拒，或不同配置会碰撞。

## 决策

1. 所有原生调用通过 `NativeComputePort` 与共享 `runNativeJsonLine`；固定绝对路径、`shell:false`、8 MiB 单帧、版本与实际二进制 SHA-256 校验。
2. `NativeExecutionTrace` 保存发送和接收的精确 UTF-8 文本及各自 SHA-256，同时记录 engine/protocol/schema 版本和起止时间。
3. 习惯任务保存完整有序 `inputRevisionText`；其 SHA-256 为 `evidenceRevisionHash`。参数版本由规范化参数内容计算。
4. Rust `verify_config_hash` 对 select 所定义的 locked core 重算既有 canonical hash。提供 hash 时，陈旧参数或篡改 hash 都返回 `INVALID_LOCKED_CONFIG` / `CONFIG_HASH_MISMATCH`。
5. canonical hash 保持整数和浮点身份；各模型 parser 按声明字段类型重建 core，处理 JavaScript 的 JSON 数字往返，而不是关闭校验。
6. 为兼容协议 v1 旧 fixture，缺少 hash 的旧 locked config 仍可解析；新应用记录必须保存实际 locked config hash 与精确原生 trace。未知 hash 算法始终拒绝。
7. 模型代码/版本、引擎版本、参数版本、量表/量规与证据修订分别保存，不互相代替。

## 后果

- 可从 DB 中的任务追踪复核同一输入、输出、引擎内容与证据修订。
- 指定原生引擎失败时不能静默改用 TS；旧参数和旧预测仍按原版本解释。
- 精确请求可能包含结构化证据身份，不能写入公共日志或不受控前端响应；API 只返回精简 trace 摘要。
- 协议 v1 的无 hash 兼容是已知边界，后续新协议可要求 hash 必填，但必须提供显式迁移和兼容测试。

## 验证

- `packages/core/native-research/tests/config_hash.rs`：陈旧参数、篡改 hash、键序、Unicode、安全整数边界、`1`/`1.0` 和 JSON 往返。
- `apps/web/test/rust-research-adapter.test.ts`：真实 Rust 身份、预算、精确 trace 和二进制失败。
- `apps/web/test/model-fit-native-postgres.test.ts`：真实 C17 Worker + 隔离 PostgreSQL 的精确文本/hash、证据清单、参数和版本持久化。
