import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { PROTOCOL_V4_LIMITS } from "@zcode/shared/zcode-protocol-v4";
import { TID_ATTACHMENT_PREVIEW_PANE } from "@zcode/shared/test-ids";
import {
  createAttachmentByteReadSource,
  createBlobAttachmentReader,
  createLocalPathReadSource,
  createSentAttachmentReader,
  createUrlAttachmentReader,
  withAttachmentReadErrors,
} from "@/attachment-preview/attachmentReadSource.js";
import type { AttachmentPreviewSidePaneProps } from "@/attachment-preview/contract.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { resolveAttachmentPreviewKind } from "@/lib/chatAttachmentMetadata.js";
import type { CodeViewerSource } from "@/lib/codeViewer.js";
import type { AttachmentPreviewSidePaneTab } from "@/lib/workspaceSidePane.js";
import { PreviewPane, type PreviewPaneReadSource } from "@/PreviewPane.js";
import type { PaneWorkspaceScope } from "@/v4/paneLayoutStore.js";
import { useV4Conversation, V4PaneConversationProvider } from "@/v4/V4ConversationContext.js";

/**
 * 附件预览 tab（docs/ui/chat-file-attachments.md「附件预览落点」）：直接复用右侧面板的文件预览
 * 组件 PreviewPane，样子、工具栏与打开工作区文件一致；本模块只提供「附件读取来源」。
 *
 * 读取来源随组件挂载创建，卸载或关闭 tab 时 abort 在途读取并 revoke 本 tab 创建的 objectUrl；
 * 点击方只发出打开意图，不持有读取过程。
 */

interface ReadSourceContext {
  signal: AbortSignal;
  trackObjectUrl: (url: string) => void;
}

/**
 * 读取来源放进 effect 创建，而不是 useMemo：StrictMode 会先跑一次 cleanup 再重跑 effect，
 * 放在 useMemo 里会让同一个已 abort 的来源继续被使用。
 */
function useAttachmentReadSource(
  tab: AttachmentPreviewSidePaneTab,
  create: (context: ReadSourceContext) => PreviewPaneReadSource,
): PreviewPaneReadSource | null {
  const { intl } = useZCodeIntl();
  const unavailableMessage = intl.formatMessage({
    id: "chat.attachments.preview.attachmentUnavailable",
  });
  const [readSource, setReadSource] = useState<PreviewPaneReadSource | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    const objectUrls: string[] = [];
    setReadSource(
      withAttachmentReadErrors(
        create({ signal: controller.signal, trackObjectUrl: (url) => objectUrls.push(url) }),
        {
          unavailableMessage,
          signal: controller.signal,
          logContext: { tabId: tab.id, source: tab.source.kind, mediaType: tab.mediaType },
        },
      ),
    );
    return () => {
      controller.abort();
      for (const url of objectUrls) URL.revokeObjectURL(url);
    };
  }, [create, tab.id, tab.mediaType, tab.source.kind, unavailableMessage]);
  return readSource;
}

/** 附件交给 PreviewPane 的来源：路径用本机路径，没有路径的只用文件名（顶部只显示文件名）。 */
function useAttachmentCodeViewerSource(tab: AttachmentPreviewSidePaneTab): CodeViewerSource {
  const { filename, localPath, mediaType } = tab;
  return useMemo<CodeViewerSource>(() => {
    const path = localPath || filename;
    const kind = resolveAttachmentPreviewKind({ filename, mimeType: mediaType });
    // 视频按附件自己的 mime 播放；其它类型（PDF、Office、PPTX、文本）由 PreviewPane 按扩展名分派。
    if (kind === "video") return { type: "media", title: filename, path, kind: "video", mediaType };
    if (kind === "pdf") return { type: "pdf", title: filename, path };
    return { type: "file", title: filename, path };
  }, [filename, localPath, mediaType]);
}

function AttachmentPreviewBody({
  tab,
  readSource,
  renderHeavyContent,
  onOpenBrowserUrl,
}: AttachmentPreviewSidePaneProps & { readSource: PreviewPaneReadSource | null }) {
  const source = useAttachmentCodeViewerSource(tab);
  const kind = resolveAttachmentPreviewKind({ filename: tab.filename, mimeType: tab.mediaType });
  // 与文件管理器的预览同一套外壳：顶部 h-10 工具栏（面包屑 + 视图菜单）在上，正文在下。
  const [headerContainer, setHeaderContainer] = useState<HTMLDivElement | null>(null);
  return (
    <div
      className="flex h-full min-h-0 min-w-0 flex-col bg-background"
      data-testid={TID_ATTACHMENT_PREVIEW_PANE}
      data-attachment-preview-kind={kind ?? undefined}
      data-attachment-preview-filename={tab.filename}
      data-attachment-preview-path={source.path}
    >
      <div
        ref={setHeaderContainer}
        className="flex h-10 shrink-0 items-center border-b border-border bg-surface/30"
      />
      <div className="min-h-0 flex-1">
        {readSource && headerContainer ? (
          <PreviewPane
            source={source}
            onClose={() => undefined}
            headerContainer={headerContainer}
            readSource={readSource}
            defaultMarkdownViewMode="code"
            {...(renderHeavyContent === undefined ? {} : { renderHeavyContent })}
            {...(onOpenBrowserUrl ? { onOpenBrowserUrl } : {})}
          />
        ) : null}
      </div>
    </div>
  );
}

function ComposerAttachmentPreview(props: AttachmentPreviewSidePaneProps) {
  const { tab } = props;
  const baseServices = useBaseWorkspaceServices();
  const { source, mediaType } = tab;
  const create = useCallback(
    (context: ReadSourceContext): PreviewPaneReadSource => {
      if (source.kind !== "composer") throw new Error("unexpected attachment source");
      if ("localPath" in source) {
        // 路径来自本机文件选择器，始终属于本机；远程工作区下也用本机 host 读取。
        return createLocalPathReadSource({
          fileService: baseServices.fileService,
          mediaPreviewService: baseServices.mediaPreviewService ?? null,
        });
      }
      const reader =
        "blob" in source
          ? createBlobAttachmentReader({ blob: source.blob, mediaType, ...context })
          : createUrlAttachmentReader(source.url);
      return createAttachmentByteReadSource(reader, mediaType);
    },
    [baseServices, mediaType, source],
  );
  return <AttachmentPreviewBody {...props} readSource={useAttachmentReadSource(tab, create)} />;
}

function SentAttachmentPreview(props: AttachmentPreviewSidePaneProps) {
  const { tab } = props;
  const { attachmentRead, attachmentReadRange } = useV4Conversation();
  const { source, mediaType } = tab;
  const create = useCallback(
    (context: ReadSourceContext): PreviewPaneReadSource => {
      if (source.kind !== "sent") throw new Error("unexpected attachment source");
      const reader = createSentAttachmentReader({
        // 沿用原消息行的授权读取：精确 session + ref，新 row 再带稳定 target 与原始序号。
        params: {
          sessionId: source.sessionId,
          ref: source.ref,
          ...(source.target
            ? { target: source.target, attachmentIndex: source.attachmentIndex }
            : {}),
          signal: context.signal,
        },
        mediaType,
        chunkMaxBytes: PROTOCOL_V4_LIMITS.attachmentChunkMaxBytes,
        attachmentRead,
        attachmentReadRange,
        trackObjectUrl: context.trackObjectUrl,
      });
      return createAttachmentByteReadSource(reader, mediaType);
    },
    [attachmentRead, attachmentReadRange, mediaType, source],
  );
  return <AttachmentPreviewBody {...props} readSource={useAttachmentReadSource(tab, create)} />;
}

export const AttachmentPreviewSidePane = memo(function AttachmentPreviewSidePane(
  props: AttachmentPreviewSidePaneProps,
) {
  const { tab } = props;
  const scope = useMemo<PaneWorkspaceScope>(
    () => ({
      workspacePath: tab.workspacePath,
      ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
      ...(tab.remoteSessionId ? { remoteSessionId: tab.remoteSessionId } : {}),
    }),
    [tab.remoteSessionId, tab.workspaceIdentity, tab.workspacePath],
  );
  if (tab.source.kind === "composer") return <ComposerAttachmentPreview {...props} />;
  return (
    <V4PaneConversationProvider scope={scope}>
      <SentAttachmentPreview {...props} />
    </V4PaneConversationProvider>
  );
});
