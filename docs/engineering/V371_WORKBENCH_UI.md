# StepMark V3.7.1 工作台界面规范

本页的布局与配色记录对应 V3.7.1。现行界面见 [三端工作台与验收截图](../validation/apple-hig-ui/README.md)。下方语音运行条件仍适用。

三个客户端以 AI 对话为主要入口。页面使用实际习惯事件数和待复查数，目标进度来自后端已有记录。能力卡片链接到已有证据，能力图形使用原有评估资料。参考图里的分数、连击和日期是设计示例。

## 配色和组件

| 用途 | 颜色或规则 |
|---|---|
| 主操作、选中导航 | `#1F6F5C`，强调深色 `#13503F` |
| 进度与反馈 | `#34A57A`，已知进度用圆角条形轨道 |
| 浅色底、页面背景、卡片 | `#E8F5EF`、`#F7FAF8`、`#FFFFFF` |
| 正文、次级文字、边框 | `#20352E`、`#526960`、`#DCEAE3` |
| 字体 | Web 使用 Inter 和系统中文字体回退，Windows 使用 Segoe UI 和微软雅黑，微信使用系统字体回退 |
| 导航和操作 | 同一套 24×24 线性图标配文字，主操作实色，次要操作用浅绿或描边，禁用态降低不透明度 |
| 卡片 | Web 面板使用 16 px 圆角、14 至 25 px 内边距和浅阴影。窄屏纵向堆叠，微信在常用模块前提供滚动定位 |
| 听写 | 启动、听写、整理最后一段均有状态提示。听写中使用红色停止态，结束后可编辑 |

## 语音入口与运行

1. Web 打开 `/dashboard`，在 AI 工作台点 **语音**，允许麦克风权限。Web 使用浏览器的 `SpeechRecognition` 或 `webkitSpeechRecognition` 中间结果，需要 HTTPS 或可信本机地址及浏览器语音服务可用。识别服务由浏览器提供。 [Web Speech API 中间结果](https://developer.mozilla.org/en-US/docs/Web/API/SpeechRecognition/interimResults)
2. Windows 打开桌面 **AI 工作台**，连接 StepMark 账号后点 **语音**。Windows 中文听写使用系统的连续识别和中间结果回调。设备需要麦克风权限、可用的中文语音包和联机语音识别设置。系统语音可通过 `Win + H` 直接写入普通输入框。 [Windows 连续听写](https://learn.microsoft.com/en-us/uwp/api/windows.media.speechrecognition.speechcontinuousrecognitionsession)
3. 微信导入小程序目录，使用有权限的正式 AppID，在微信公众平台启用「微信同声传译」，然后按管理后台支持的版本在 `app.json` 的 `plugins.WechatSI` 声明 `provider: "wx069ba97219f66d99"` 和对应 `version`。转写接入 `onRecognize` 和 `onStop`。仓库的游客配置默认使用文字输入，语音按钮会提示手机键盘听写。 [微信同声传译插件接口说明](https://cloud.tencent.com/developer/article/1679987)

转写保留在草稿。点击发送才沿用原有助手接口和对话授权。Web 浏览器和 Windows 系统的语音服务、微信同声传译各自处理麦克风数据。验收截图使用合成数据。

| 端 | 本地运行入口 | 界面截图 |
|---|---|---|
| Web | 配置本地环境后执行 `npm.cmd run dev`，登录并打开工作台 | [工作台](../validation/v371/ui/web-workbench.png) · [中间转写](../validation/v371/ui/web-dictation.png) · [390 px 移动视图](../validation/v371/ui/web-mobile.png) |
| Windows | 按 [桌面构建说明](../../apps/desktop/README.md) 编译并连接本机服务 | [工作台](../validation/v371/ui/windows-preview-workbench.png) · [转写状态](../validation/v371/ui/windows-preview-dictation.png) · [习惯与计划](../validation/v371/ui/windows-preview-growth.png) |
| 微信 | 开发者工具导入 `apps/wechat-miniapp`，配置 AppID 和已登记的 HTTPS 域名 | [工作台](../validation/v371/ui/miniapp-preview-workbench.png) · [转写状态](../validation/v371/ui/miniapp-preview-dictation.png) · [目标与习惯](../validation/v371/ui/miniapp-preview-goals.png) |

Web 截图来自隔离发布副本的 Edge 浏览器。Windows 截图使用实际 HTML、CSS、JS 和合成桌面接口。微信截图使用 WXML、WXSS 及合成数据在 Edge 预览布局。Windows 原生麦克风、NSIS 安装和微信真机列为未执行。
