/**
 * attachment-preview 对外契约：右侧面板「附件预览」tab 的渲染入口。
 *
 * - 输入：一个已打开的 `attachment-preview` tab（身份、来源由 `workspaceSidePane` 的
 *   `openAttachmentPreviewSidePane` 生成并去重）。
 * - 渲染复用右侧面板的文件预览组件 PreviewPane；本模块只提供「附件读取来源」：输入框来源用
 *   tab 持有的 Blob（只有本机路径的按本机 host 文件服务读取），已发送来源经当前 workspace 的
 *   `attachment/read` 按 row target + 附件序号读取。卸载即取消在途读取并 revoke objectUrl。
 * - 不打开、不关闭 tab，不写入 side pane 状态；读取失败只显示不可用文案。
 */
import type { AttachmentPreviewSidePaneTab } from "@/lib/workspaceSidePane.js";

export interface AttachmentPreviewSidePaneProps {
  tab: AttachmentPreviewSidePaneTab;
  /** 与文件 tab 相同：非激活、窄条或 resize 中不渲染重内容，缺省渲染。 */
  renderHeavyContent?: boolean;
  /** Office/PPTX 文档里的链接在内置浏览器打开。 */
  onOpenBrowserUrl?: (url: string) => void;
}
