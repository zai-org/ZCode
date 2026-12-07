/**
 * attachment-preview 标准调用示例：右侧面板按 tab 类型分派时渲染附件预览。
 */
import { createElement } from "react";
import type { AttachmentPreviewSidePaneProps } from "@/attachment-preview/contract.js";
import { AttachmentPreviewSidePane } from "@/attachment-preview/index.js";

export function exampleAttachmentPreview(props: AttachmentPreviewSidePaneProps) {
  return createElement(AttachmentPreviewSidePane, { key: props.tab.id, tab: props.tab });
}
