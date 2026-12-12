# StepMark Windows Desktop

StepMark 帮人逐步获得自主参与创造和劳动的能力：独立发现和理解问题，学习所需知识，使用工具，创造有用的东西，与人协作，并根据实际证据自主选择方向。

桌面工作台从用户手头的问题出发，交付可以直接使用的诊断、草稿、示例或验证方法。用户可以复制成果，带着真实结果回来追问。新入口应能帮助用户作出判断或推进手头的事。

## 当前实现

- 当前客户端版本为 `0.3.2`，面向 Windows 10/11 x64，使用 Tauri 2 / Windows WebView2；本地 HTML/CSS/JS 无远程脚本、无 Node.js 权限。
- AI 对话由桌面 Rust 层通过当前账号的 StepMark `/api/v1/assistant` 请求处理，模型和密钥由服务器管理。
  「连接设置」显示账号、服务地址和 AI 可用状态；客户端不再单独配置 DeepSeek Key。
- 聊天记录按账号保存在服务器，可恢复历史并继续分页加载；断流后通过原请求回执恢复同一轮回复和状态卡片。
  上下文最多包含 128 条历史消息，单条最多 16000 字符、总计最多 96000 字符，不等于历史记录只保留这些条目。
  本机按服务地址和账号分别保存草稿、待恢复请求标识、研究回执标识、指导方式与贴纸显示偏好。
- 在「管理授权」开启长期成长摘要后，可选择指导方式或点击「看看我的成长画像」预填问题。指导方式只在授权期间随对话请求发送。
  鼓励贴纸默认打开，按已保存的回执显示本机图片。关闭贴纸也会隐藏历史对话中的贴纸。
- 在「连接设置」点击「在浏览器登录」，在系统默认浏览器完成 StepMark 网页登录并点击「授权桌面工作台」。
  请核对该浏览器中的账号；它可能与其他浏览器登录的账号不同。
- PKCE S256 + 随机 state + 127.0.0.1 临时端口回调 + 120 秒一次性授权码；
  服务端事务消费授权码。桌面 bearer 与网页 HttpOnly cookie、微信 bearer 分离。
- 访问令牌仅由 Rust 处理，保存到 Windows Credential Manager，不返回给 JS、
  不写入 localStorage、日志或应用数据目录。`workspace-v1` 授权允许读取本人能力、习惯和目标，发送对话、读取回执，
  并按操作确认实践或计划、更新目标状态及记录成长证据。旧版只读令牌需重新授权后才能使用工作台。
- 「AI 对话」提供能力概览及网页详情入口；「习惯成长」可查看习惯进度、触发与最小动作，
  切换查看目标与计划。对话中的方案、日常反馈及后台分析结果与所属轮次关联；完整目标管理、成长实践及独立练习可在网页打开。
- 对话处理、记录成长证据、使用长期成长摘要和后台研究分别按界面授权。
  聊天不按操作回执的 30 天期限自动清理；删除账号数据时一并删除。

**账号限制：** 当前桌面端通过邮箱网页账号授权；微信 OpenID 与邮箱账号尚未自动绑定。
即使使用同一人手机和电脑，两个不同身份的习惯也不会自动合并，避免越权访问。

## 本地开发（Windows）

Linux 桌面版状态见 [平台说明](platforms/linux/README.md)。

1. 安装 Rust stable、Visual Studio C++ Build Tools、WebView2 Runtime。
2. 启动现有 Next.js + PostgreSQL 后端，配置 apps/web/.env.local 或 apps/web/.env；开发默认
   API 为 http://localhost:3000，仅限 debug 构建。AI 配置沿用该服务器的设置。
3. 在 apps/desktop 目录运行 npx @tauri-apps/cli@2 dev。
4. 从桌面「连接设置」点击「在浏览器登录」。若尚未登录，浏览器会先进入 /login，
   成功后返回授权确认页，核对邮箱后点击「授权桌面工作台」。
5. cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml 执行 Rust 安全边界测试。

## Windows 本机安装包

本机预览包使用 `http://127.0.0.1:8080` 连接同一 StepMark 后端。
先在同一台电脑用 [服务器管理器](../../deploy/windows/README.md) 启动网页后台与 Worker，
待两者就绪后连接账号；日常通过该管理器正常停止、启动或重启服务。本机和公网账号的桌面凭据分别保存。

- 每次推送 Windows 桌面相关代码到 main，GitHub Actions 的
  [Windows Desktop](../../.github/workflows/desktop-windows.yml) 工作流都会
  编译 Rust/Tauri 生产协议、执行本地 UI 安全检查、构建 **未签名 NSIS
  Windows 预览安装包**，并上传 14 天有效的 Actions artifact。
- 下载：GitHub 仓库 → Actions → Windows Desktop → 最新成功的 main 运行 →
  Artifacts → StepMark-Windows-Local-unsigned-preview。
  安装包 artifact 同时包含 SHA256SUMS.txt 与 stepmark-client.json，可在 Windows PowerShell 通过
  Get-FileHash -Algorithm SHA256 校验下载文件，并核对清单中的源码提交、服务地址和客户端摘要。
  `0.3.2` 版本号本身不能区分不同提交的产物；预览包仅供可信测试者。
  未签名安装包可能被 Windows SmartScreen 拦截，不应要求普通用户绕过警告。
- 本地 release 构建可在 apps/desktop 下设置
  `STEPMARK_API_ORIGIN=http://127.0.0.1:8080` 并运行
  `npx @tauri-apps/cli@2 build`。服务地址是编译期配置，改变运行时环境变量不会切换现成客户端的地址。
  也可指定受支持的 HTTPS origin 重新构建。
  每个 HTTPS origin 独立保存桌面登录凭据。使用旧版公网客户端的用户在升级后需重新连接账号。

正式发行前仍需：DNS/TLS 与生产数据库实际部署、Windows 真机登录/注销、
WebView2 安装验证、代码签名与 SmartScreen 信誉、隐私/数据留存审查、
恢复与回滚演练。GitHub CI 编译通过不等于已完成这些验收。

## 安全边界

桌面工作台通过独立的账号令牌调用受限 StepMark API；所有读写仍受账号归属、授权和服务端校验约束。
模型供应商密钥留在服务器，桌面安装包不包含该密钥。注销会清除本机令牌并尝试撤销服务器会话。
当前认知测验和习惯进度仍属于实验性证据，不能宣称已获心理测量学效度认证。
