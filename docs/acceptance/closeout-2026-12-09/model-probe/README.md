# 评分探针准备清单

本目录只准备请求，没有调用 AI 或写业务数据。B 阶段为 **0/16，API 尝试 0**。

新评分器为用户指定的 Qwen4-Max Token Plan；其用途限制见[官方说明](https://platform.qianwenai.com/docs/token-plan/token-plan-permissions-and-usage)。本轮不调用该配置，也不切换按量付费。阻塞不是密钥无效；准备工具不读取密钥。

旧评分器按操作者指定记录当前 DeepSeek Flash 基线；这不证明历史同名别名的权重。returned_model 与上游部署修订均未知。

原始 v1 文件按字节保留，包含预期仅供审查。每个请求 body 的用户载荷只有 evaluation_instructions、scope、rubric 和单个 model_input；没有预期、运行表或其他样本。哈希按原文件规则核验，文件字节哈希单独记录。

manifest.json 保存冻结系统包装、随机的16位置顺序、计划 body/参数及哈希；blocked-results.json 保留全部未执行位置。参数仅为冻结计划，不是实际网关发送值，也未验证上游兼容性。accepted_result 均未验证，没有执行生产规范化，更没有落库。

从仓库根目录创建另一个准备批次（已冻结目录不能覆盖）：

```powershell
node --import tsx apps/web/scripts/prepare-model-switch-probe.ts --fixture docs/acceptance/closeout-2026-12-09/model-probe/StepMark_Model_Switch_Probe_Fixtures_v1.json --out docs/acceptance/closeout-2026-12-09/model-probe-new
```

可选 --profiles 指向不含凭据的 JSON；结构见 profiles.template.json。此工具没有执行模式，不能用它发送请求。后续若有适用用途的两套真实配置，仍须在 A 阶段完成后另行冻结执行批次，保留真实响应和生产规范化差异。
