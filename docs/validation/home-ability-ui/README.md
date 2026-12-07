# 主页能力概览

AI 工作台的能力概览默认显示思维、语言表达、观察和预测。等级使用现有近期可比表现的 0–4 级结果，分数可能是 0 或小数。缺少当前等级用「—」表示，过时的等级标明「历史表现」。趋势同时用文字说明。 [Apple HIG 布局](https://developer.apple.com/design/human-interface-guidelines/layout) · [Apple HIG 无障碍](https://developer.apple.com/design/human-interface-guidelines/accessibility)

「隐藏」与工具栏「显示设置」使用同一个开关，选择保存在当前设备和服务地址下的账号偏好。Web 从「能力与证据」进入完整详情，Windows 通过系统浏览器打开同一视图，微信首页进入只读能力详情页。主页和详情均使用已有评分结果。Linux 桌面版仅保留延期说明。 [Linux 平台说明](../../../apps/desktop/platforms/linux/README.md)

主页请求走 `GET /api/v1/measurement-evidence?view=summary`，只读当前账号的四项能力。Web 仅在当前区域需要数据时读取，成长证据得到成功回执后重新读取。切离 Web 对话时停止听写并保留草稿，能力表单沿用深浅主题。Windows 将读取失败和服务器确认未配置 AI 显示为不同状态。

共享核心的既有网格测试以独立复算后的预期值恢复，容差保持 `1e-12`。 [定向复算](grid-reference.md)

## 截图

- Windows 工作台 [显示概览](windows-home-ability-overview.png) · [隐藏后从显示设置恢复](windows-home-ability-hidden.png)
- Web 工作台 [390 像素窄屏](web-overview-compact.png) · [深色能力详情](web-ability-detail-dark.png)

截图来自 Edge 实际渲染，使用合成能力证据与回执，Windows 画面使用模拟 Tauri 桥接。

## 验证

- Web 类型检查、模块边界检查、生产构建、助手／目标／能力路由定向测试通过。用合成账号请求实际 summary 路由，核对了当前账号、私有响应、桌面令牌权限和 `0`、小数、空等级及历史表现。Edge 中验证了详情深链、显隐偏好、已隐藏时跳过请求、回执触发一次刷新、读取失败重试，以及切页停止听写并保留草稿。检查了深色训练输入框和 390 像素窄屏输入区。
- Windows `cargo build --offline --release --features custom-protocol` 和桌面现有验证脚本通过。用模拟桥接检查显隐、换号后的迟到响应、证据刷新、重新授权提示、连接失败与确认未配置的区别，以及窄窗口操作。
- 微信修改文件语法检查与布局／传输定向测试通过，覆盖账号偏好、首页及详情等级一致、可见区域刷新和迟到响应。
- 使用合成数据验证。Windows 原生窗口、真实账号和凭据读写、系统麦克风，以及微信开发者工具渲染、真机导航和软键盘未验收。本轮未连接正式数据库或调用真实 AI 供应商。
