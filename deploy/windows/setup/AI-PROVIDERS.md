# StepMark Windows AI 配置

官方文档核对日期为 2026-12-04。表中的模型为可编辑的建议值。区域、账号权限和模型上线情况会影响选择。本轮验证使用合成请求和响应，未访问任何服务商的真实推理接口。

| 选项 | 服务端类型与地址 | 模型建议与官方依据 |
| --- | --- | --- |
| DeepSeek | `deepseek`，`https://api.deepseek.com/chat/completions` | `deepseek-flash`。[Chat Completions](https://api-docs.deepseek.com/api/create-chat-completion/)、[JSON 模式](https://api-docs.deepseek.com/guides/json_mode/) |
| 阿里云百炼北京 | `compatible`，`https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions` | `qwen-plus`，JSON 模式使用非思考参数。[地域和地址](https://help.aliyun.com/zh/model-studio/base-url)、[结构化输出](https://help.aliyun.com/zh/model-studio/qwen-structured-output) |
| 阿里云百炼新加坡 | `compatible`，`https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions` | `qwen-plus`，使用对应地域的密钥。业务空间专属域名可在自定义选项输入。[新加坡接入](https://help.aliyun.com/zh/model-studio/singapore-regional-access-information)、[OpenAI 兼容接口参数](https://help.aliyun.com/en/model-studio/qwen-api-via-openai-chat-completions) |
| 智谱 GLM | `compatible`，`https://open.bigmodel.cn/api/paas/v4/chat/completions` | `glm-5.3-flash`，文档列明 JSON Object 支持。[智谱对话补全](https://docs.bigmodel.cn/api-reference/%E6%A8%A1%E5%9E%8B-api/%E5%AF%B9%E8%AF%9D%E8%A1%A5%E5%85%A8)、[错误码](https://docs.bigmodel.cn/cn/api/api-code) |
| Kimi / Moonshot | `compatible`，`https://api.moonshot.cn/v1/chat/completions` | `kimi-k3`，使用模型的低推理强度。K2.6 已限制新账号使用。[Chat Completions](https://platform.kimi.com/docs/api/chat)、[模型列表](https://platform.kimi.com/docs/models) |
| OpenAI | `openai`，`https://api.openai.com/v1/chat/completions` | `gpt-4.1-mini`。[模型与结构化输出能力](https://developers.openai.com/api/docs/models/gpt-4.1-mini)、[Chat API](https://developers.openai.com/api/reference/resources/chat) |
| OpenRouter | `openrouter`，`https://openrouter.ai/api/v1/chat/completions` | `openai/gpt-4.1-mini`，请求经过第三方模型路由并按其账户计费。[模型与鉴权示例](https://openrouter.ai/openai/gpt-4.1-mini)、[服务商路由](https://openrouter.ai/docs/guides/routing/provider-selection) |
| 自定义 | `compatible`，输入完整 HTTPS Chat Completions 地址 | 选择支持 `response_format.type=json_object` 的模型，服务端以 Bearer 密钥认证。 |
| 暂不配置 | `disabled` | 工作台和后台分别关闭。 |

向导分别显示工作台和习惯分析。两处可以选择不同服务商，也可以各自选择「自定义兼容服务」并填写完整地址、模型和密钥。勾选「将工作台的修改同时应用到习惯分析」时，两处应用同一套新设置。已有习惯分析设置时，默认保留它。

服务端配置分别使用 `AI_ASSISTANT_` 和 `AI_HABIT_` 前缀。向导从各自的 `ENDPOINT` 读取域名，自动写入对应的 `ALLOWED_HOST`，供服务端校验连接目标。工作台没有显式配置时，可以沿用完整的习惯分析配置。旧部署可以继续仅设置 `DEEPSEEK_API_KEY`，由 DeepSeek Flash 处理。显式关停时设置对应组的 `PROVIDER=disabled`。本机服务运行期间变更配置需要重启。

已知官方地址继续遵循 Windows 系统代理和 `HTTPS_PROXY` 设置。自定义服务要求可信服务器管理员确认域名并使用直连。存在代理时，将精确域名加入 `NO_PROXY` 可为该服务配置直连。自定义服务会以通过检查的公网 DNS 记录建立连接，并验证原主机名的证书。所有服务均禁止 HTTP 重定向。

## 连接诊断

向导和服务管理器等待主动确认后才测试真实连接。探测只向所选服务商发送一次合成输入，响应需正常结束并精确通过 JSON 校验。付费测试使用 StepMark 已有的前台并发与每日用量额度，要求本机配置中的数据库已迁移。已启用服务商仍需要通过实际单次测试才能标记已验证。

部署维护人员可运行 `npm.cmd run check:ai --workspace @stepmark/web` 检查已存配置，或在明确接受可能收费后追加 `-- --test --plain`。加上 `--purpose=habit` 可检查习惯分析配置。

Setup 调用 `node --import tsx apps/web/scripts/check-ai.ts --status --stdin` 或显式的 `--test --stdin`。向 stdin 写入 UTF-8 JSON 后关闭管道。JSON 包含 `purpose` 和可选 `config`。配置字段为 `provider`、`key`、`model`、`endpoint`、`allowedHost`。省略 `config` 或传入 `null` 时使用已保存的配置。stdout 只返回一个版本化 JSON 对象，字段为 `version`、`status`、`code`、`network`、`elapsedMs`。状态为 `not_configured`、`configured_unverified`、`verified` 或 `failed`。前三者退出码为 0，失败退出码为 1。密钥、用户数据、上游原始错误和合成回复均不会写入诊断。
