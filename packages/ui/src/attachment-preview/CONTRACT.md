# attachment-preview

右侧面板「附件预览」tab：输入框和已发送消息里右侧文件预览能显示的附件（文本、PDF、视频、
Office/PPTX）在这里显示。行为见 [spec](../../../../docs/ui/chat-file-attachments.md)「附件预览落点」。

不变量：

- 渲染直接复用右侧面板的文件预览组件 `PreviewPane`，本模块不自写文本、视频、PDF 渲染；只经
  `PreviewPane` 的 `readSource` 注入「附件读取来源」。
- tab 只记来源（输入框附件的 Blob 或本机路径，或已发送附件的 session + ref + row target + 序号），
  字节在本模块读取；点击方只发打开意图。
- 已发送附件只经 `attachment/read` 读取，由 Agent 按行、序号、ref 授权；不接受任意路径。
  输入框里只有本机路径的附件（桌面文件选择器）经本机 host 的文件服务读取。
- 卸载或关闭 tab 时取消在途读取并 revoke 本模块创建的 objectUrl；不加超时。
- Markdown 默认显示原文（带高亮），可切到预览；只对附件 tab 生效。
- 读取失败统一显示「附件已无法预览」，原始错误写日志。

与其它模块的交集：tab 的打开、去重、关闭在 `packages/ui/src/lib/workspaceSidePane.ts`；渲染分派在
`app-shell/AnimatedSidePanePanel.tsx`；是否可点由消息行与输入框按 `resolveAttachmentPreviewKind`
（即 `@zcode/shared` 的 `resolveAttachmentSidePanePreviewKind`）决定。
