# StepMark 三端工作台

工作台首屏提供对话和输入，业务记录按目标、习惯、实践与能力分组。浅色页面和内容表面使用 `#F5F5F7` 与 `#FFFFFF`，深色使用 `#151517` 与 `#202023`。绿色集中用于主动作、选中和可交互内容，列表用留白与分隔线组织。三端沿用平台字体、深浅外观和各自的输入方式。布局参考 Apple 对内容层级、渐进展开和尺寸适配的建议。 [Apple HIG Layout](https://developer.apple.com/design/human-interface-guidelines/layout) · [Apple HIG Sidebars](https://developer.apple.com/design/human-interface-guidelines/sidebars)

- **Windows** 保留 AI 工作台、习惯成长和连接设置。习惯与目标在成长页内分段，实践、独立练习和目标的网页操作标明去向。
- **Web** 默认打开 AI 工作台。切换目标、习惯、能力视图时保留聊天组件及草稿。目标深链仍读取对应详情并为讨论准备关联草稿。自主实践、独立练习和设置采用统一页头，技术研究内容按需展开。
- **微信** 首页保留单页和原生输入。授权摘要引用各项实际状态，目标管理使用原生操作菜单，“专项训练”在高级区块完成更新后定位。

语音依赖各平台的麦克风权限和可用的识别服务。 [语音入口与运行](../../engineering/V371_WORKBENCH_UI.md#语音入口与运行)

## 代表截图

截图使用合成数据。Windows 图来自 Chrome 中运行的桌面 HTML、CSS 和 JavaScript，采用模拟 Tauri 命令。Web 图来自 Edge 中运行的 Next.js 生产构建，连接临时 PostgreSQL，AI 与浏览器听写结果使用受控响应。

| 场景 | 截图 |
| --- | --- |
| Windows 空工作台，首屏输入与授权摘要 | [浅色工作台](windows-workbench-light.png) |
| Windows 已有对话，正文、复制与输入区 | [深色对话](windows-conversation-dark.png) |
| Windows 紧凑窗口，习惯与目标切换及阶段详情 | [紧凑目标](windows-goals-compact.png) |
| Web 首次对话授权 | [授权说明](web-first-consent.png) |
| Web 390 CSS px 对话及底部输入 | [窄屏对话](web-mobile-conversation.png) |
| Web 两栏目标及详情 | [目标详情](web-goal-detail.png) |
| Web 深色自主实践编辑和历史列表 | [自主实践](web-growth-dark.png) |

## 验收

- Windows 桌面 JavaScript 语法、7 项现有桌面检查和 Tauri 生产协议 Release 编译通过。桌面布局预览操作覆盖了首次授权、独立开关、模拟听写、中文输入法期间的快捷键保护、回看历史、更多菜单和紧凑窗口。
- Web 类型检查、Next.js 生产构建及现有目标与助手检查通过。浏览器验收覆盖草稿跨视图保留、消息回执与习惯记录保存、目标及证据深链、菜单焦点、模拟听写和深色表单。临时数据库中验证了目标计划需经确认、自主实践可保存。习惯拟合状态的同源读取通过，跨源请求仍被拒绝。
- 微信 JavaScript 语法、17 项布局和传输检查通过，确认“专项训练”在页面更新回调中定位。

Windows 安装器安装、原生窗口上的真实麦克风、微信开发者工具与真机的主题、软键盘和语音插件留待实机复核。截图和浏览器交互均未使用正式账户或调用真实第三方 AI。

任务基线 `5c52e72` 的 GitHub CI 已记录习惯拟合缓存等价断言和桌面 PKCE 篡改断言失败。 [基线 CI](https://github.com/konxing/StepMark/actions/runs/47744146234)
