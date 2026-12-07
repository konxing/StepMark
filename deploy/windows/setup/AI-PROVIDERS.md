# StepMark Windows AI 配置

表中的模型为可编辑的建议值。请按所用账号和地域选择地址、模型与配套 API Key。V3.7.2 发布验收使用合成请求和响应，真实服务需在安装后单独验证。

| 选项 | 服务端类型与地址 | 模型建议与官方依据 |
| --- | --- | --- |
| DeepSeek | `deepseek`，`https://api.deepseek.com/chat/completions` | `deepseek-flash`。[Chat Completions](https://api-docs.deepseek.com/api/create-chat-completion/)、[JSON 模式](https://api-docs.deepseek.com/guides/json_mode/) |
| 通义千问 | `compatible`，手动填写账号对应的 HTTPS API 地址 | 阿里云百炼可使用 `qwen-plus`。千问 AI 平台按量付费可填写 `qwen4-max`。JSON 模式使用非思考参数。[阿里云百炼地址](https://help.aliyun.com/zh/model-studio/base-url) · [千问 AI 平台接入说明](https://platform.qianwenai.com/docs/developer-guides/clients-and-developer-tools/chatbox) · [Qwen4-Max](https://platform.qianwenai.com/docs/developer-guides/getting-started/latest-model) |
| 智谱 GLM | `compatible`，`https://open.bigmodel.cn/api/paas/v4/chat/completions` | `glm-5.3-flash`，文档列明 JSON Object 支持。[智谱对话补全](https://docs.bigmodel.cn/api-reference/%E6%A8%A1%E5%9E%8B-api/%E5%AF%B9%E8%AF%9D%E8%A1%A5%E5%85%A8)、[错误码](https://docs.bigmodel.cn/cn/api/api-code) |
| Kimi | `compatible`，手动填写账号对应的 HTTPS API 地址 | `kimi-k3`，使用模型的低推理强度。[Chat Completions](https://platform.kimi.com/docs/api/chat) · [模型列表](https://platform.kimi.com/docs/models) |
| OpenAI | `openai`，`https://api.openai.com/v1/chat/completions` | `gpt-4.1-mini`。[模型与结构化输出能力](https://developers.openai.com/api/docs/models/gpt-4.1-mini)、[Chat API](https://developers.openai.com/api/reference/resources/chat) |
| OpenRouter | `openrouter`，`https://openrouter.ai/api/v1/chat/completions` | `openai/gpt-4.1-mini`，请求经过第三方模型路由并按其账户计费。[模型与鉴权示例](https://openrouter.ai/openai/gpt-4.1-mini)、[服务商路由](https://openrouter.ai/docs/guides/routing/provider-selection) |
| 自定义 | `compatible`，输入可识别的 HTTPS 基础地址或完整 Chat Completions 地址 | 选择支持 `response_format.type=json_object` 的模型，服务端以 Bearer 密钥认证。 |
| 暂不配置 | `disabled` | 工作台和后台分别关闭。 |

向导分别显示工作台和习惯分析。启用服务后，可直接编辑地址、模型和密钥。选择通义千问或 Kimi 时，地址栏留空供你填写。勾选「将工作台的修改同时应用到习惯分析」时，两处应用同一套新设置。已有习惯分析设置默认保留。

向导为 `https://api.example.com/v1` 这类带版本的基础地址补全 `/chat/completions`，保留完整地址中已有的路径和地域域名，并显示实际请求地址。已知服务商的域名根地址按其接口规则补全。路径含义不明确时，请从服务商文档复制完整接口地址。

千问 AI 平台按量付费的基础地址为 `https://maas.qianwenaiapi.com/compatible-mode/v1`，请使用该计费方式的 API Key。对于千问 AI 平台的 `token-plan.maas.qianwenaiapi.com`，StepMark 按填写的地址进行连接测试，服务商决定是否接受请求和如何计量。千问规定 Token Plan 适用于获准的交互式工具。[地址与密钥类型](https://platform.qianwenai.com/docs/developer-guides/clients-and-developer-tools/chatbox) · [Token Plan 使用规范](https://platform.qianwenai.com/docs/token-plan/token-plan-permissions-and-usage)

服务端配置分别使用 `AI_ASSISTANT_` 和 `AI_HABIT_` 前缀。向导从各自的 `ENDPOINT` 读取域名，自动写入对应的 `ALLOWED_HOST`，供服务端校验连接目标。旧配置的地址和允许域名不一致时，请在向导重新录入并确认该用途的设置。工作台没有显式配置时，可以沿用完整的习惯分析配置。旧部署可以继续仅设置 `DEEPSEEK_API_KEY`，由 DeepSeek Flash 处理。显式关停时设置对应组的 `PROVIDER=disabled`。变更配置后请重启 Web 和 Worker。

已知官方地址继续遵循 Windows 系统代理和 `HTTPS_PROXY` 设置。自定义服务要求可信服务器管理员确认域名并使用直连。存在代理时，将精确域名加入 `NO_PROXY` 可为该服务配置直连。自定义服务会以通过检查的公网 DNS 记录建立连接，并验证原主机名的证书。所有服务均禁止 HTTP 重定向。

## 连接诊断

向导和服务管理器等待主动确认后才测试真实连接。探测只向所选服务商发送一次合成输入，响应需正常结束并精确通过 JSON 校验。收到 HTTP 成功响应后，诊断会继续校验 JSON。付费测试使用 StepMark 已有的前台并发与每日用量额度，要求本机配置中的数据库已迁移。编辑服务商、地址、模型或密钥后需重新测试。

千问 AI 平台的 `qwen4-max` 连接测试会随请求发送 JSON Schema，并在收到响应后校验字段。

部署维护人员可运行 `npm.cmd run check:ai --workspace @stepmark/web` 检查已存配置，或在明确接受可能收费后追加 `-- --test --plain`。加上 `--purpose=habit` 可检查习惯分析配置。

Setup 调用 `node --import tsx apps/web/scripts/check-ai.ts --status --stdin` 或显式的 `--test --stdin`。向 stdin 写入含 `purpose` 和可选 `config` 的 UTF-8 JSON，然后关闭管道。配置字段为 `provider`、`key`、`model`、`endpoint`、`allowedHost`。省略 `config` 或传入 `null` 时使用已保存配置。

stdout 返回一个 `version: 2` 的 JSON 对象。`status` 为 `not_configured`、`configured_unverified`、`verified` 或 `failed`，前三者退出码为 0，失败退出码为 1。`stage` 和 `code` 用于定位失败阶段。`target`、`network`、`httpStatus`、`providerCode`、`authenticated` 和 `elapsedMs` 提供脱敏的地址及模型、代理方式、HTTP 状态、经过筛选的服务商错误码、鉴权阶段结果和耗时。诊断输出仅含经过筛选的诊断字段。
