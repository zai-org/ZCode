# 用 ZCode 打开文件（系统文件关联）

## 行为

- 安装包向系统登记 ZCode 能打开输入框支持的附件类型，登记为备选程序，不抢系统默认打开程序。
  在文件管理器、微信等应用的「打开方式 / 用其他应用打开」里可以选 ZCode。
- 选 ZCode 打开后，文件按本地路径加成**当前聚焦会话输入框**的附件，不自动发送，用户补充文字后自己发送。
- ZCode 没在运行：启动后附件出现在启动时聚焦的会话输入框。ZCode 已在运行：窗口切到前台，附件加进当前输入框。
- 有多个 ZCode 窗口时，附件进**最近一次聚焦的 ZCode 主窗口**：从微信等外部应用打开时 ZCode 不在前台，
  不能按「当前聚焦窗口」取，也不能取窗口列表里的第一个（顺序不代表用户最后在用哪个）。
- 一次打开多个文件按顺序全部加入，受输入框附件数量上限（8 个）约束，超出部分按现有规则提示并丢弃。
- 只在桌面端生效。Web、手机远控没有这个入口；远程工作区的输入框按现有规则处理本地路径附件。
- 强制升级期间忽略打开请求，焦点回到升级窗口。
- 同一次启动参数里既有附件又有 deep link 或打开目录时，两样都处理：先处理 deep link / 目录，再投递附件。
- 被忽略的路径只在日志里记扩展名，不记完整路径。

## 登记的类型

唯一来源是 `packages/desktop/scripts/attachment-file-associations.mjs`，打包配置和主进程共用：

| 类别             | 扩展名                                     |
| ---------------- | ------------------------------------------ |
| PDF              | pdf                                        |
| 图片             | png、jpg、jpeg、gif、webp、svg             |
| 视频             | mp4、m4v、mov、webm                        |
| 文本             | txt、md、json、csv、log                    |
| Office           | docx、xlsx、xls、xlsm、pptx                |
| 网页、配置、数据 | html、xml、yaml、yml、toml、ini、conf、sql |

范围按输入框能识别、能预览的附件类型定（见 [附件](../ui/chat-file-attachments.md)）。代码文件（js、ts、py 等）输入框也能收，但按产品决定不登记，
避免 ZCode 出现在每一种文件的打开方式里。mkv、avi 输入框能收，但内置视频预览放不出来，也不登记。

## 数据流

```text
系统打开方式
  ├─ macOS：app open-file 事件（模块顶层注册，冷启动时早于 ready）
  ├─ Windows / Linux 冷启动：process.argv 里的文件路径
  └─ Windows / Linux 运行中：second-instance 的 additionalData（第二实例预解析）或 argv
        ↓ extractOpenAttachmentPathsFromArgs：跳过 argv[0]、开关参数和 deep link，只认登记扩展名的绝对路径
        ↓ handleOpenAttachmentPaths：异步 stat 只保留本机普通文件，授权本地预览协议（zcode-media）读该文件；
        ↓   窗口 renderer 未就绪时缓存，ready 后投递
  Main ──IPC OpenAttachmentPaths(string[])──▶ preload（没有订阅者时缓存，第一个订阅者注册时回放）
        ↓
  聚焦会话的 composer（listenAddToChatEvents && !disabled 才订阅）
        ↓ createChatComposerPathAttachment → addPreparedAttachments（与文件选择器的路径附件同一流程）
        ↓ 图片、视频、PDF 用 createLocalMediaPreviewUrl 补 objectUrl：输入框靠它显示缩略图、允许点开预览
```

- 只有聚焦会话的输入框订阅，同一时刻只有一个接收方，不会重复添加。
- 缓存只在没有接收方时生效，不用定时器等待界面就绪。
- 目标窗口在打开事件到达时就定下来，异步校验文件期间切换窗口不影响投递目标；窗口未就绪时的缓存按目标窗口分开存，目标窗口关掉后交给下一个就绪的窗口。
- 只有路径、没有预览地址的附件，图片没有缩略图、点开预览失败；所以媒体和 PDF 一定要带本地预览地址。授权 30 分钟过期，和编辑态本地视频一致。
- 附件预览是只读的，这个入口不新增编辑能力。

## 回归

E2E 候选：`packages/desktop/test/e2e/conversation-session/attachments/manual-review/pending/conversation-session-open-file-attachment.test.ts`

- OFA01：运行中第二实例打开 PDF、图片、Markdown，三张卡按类型显示，不发送。
- OFA02：macOS open-file 事件加附件。
- OFA03：不支持的扩展名、不存在的文件、目录不加附件。
- OFA04：登记清单里每种格式各一份真实样例（`test/e2e/fixtures/fs/conversation-session/conversation-session-open-file-attachment/`），逐个打开：卡片类型正确，图片有缩略图并能看大图，其他格式在右侧预览里显示真实内容且只读，每种格式一张截图。
- OFA05：同一次第二实例参数里有支付回调 deep link 和 PDF，deep link 投递给界面，PDF 也进输入框。

冷启动（ZCode 没开时打开文件）和系统登记本身（打开方式列表、微信能否选到）只能装安装包在真机验证：
E2E 经 chromedriver 启动 Electron，不带 `--` 的启动参数会被补成 `--/path`，传不进文件关联的裸路径参数。
