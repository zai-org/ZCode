import { describe, expect, it, vi } from "vitest";
import type { ModelInputFormat, ModelInputMessage, ToolArtifactStorePort } from "@zcode/contracts";
import { projectMessagesWithMediaAttachmentPaths } from "../src/runtime/helpers/media-attachment-path.js";
import {
  isPdfPageLimitReference,
  logMediaCapabilityProjection,
  projectMessagesForInputFormat as projectMessages,
} from "../src/runtime/helpers/media-capability.js";
import { projectMessagesForMediaBudget } from "../src/runtime/helpers/media-budget.js";

function projectMessagesForInputFormat(
  messages: ModelInputMessage[],
  override?: Partial<ModelInputFormat>,
) {
  return projectMessages(messages, {
    supportsText: true,
    supportsImage: true,
    supportsVideo: true,
    supportsAudio: false,
    supportsPdf: true,
    ...override,
  });
}

describe("model request media capability projection", () => {
  it("appends ordered image source paths before explicit text-only stripping", async () => {
    const ensureMediaAttachmentPath = vi.fn(async ({ uri }: { uri: string }) => ({
      status: "ready" as const,
      path: uri.endsWith("image-1") ? "/tmp/image-1.png" : "/tmp/image-2.jpg",
    }));
    const artifactStore = {
      ensureMediaAttachmentPath,
    } as unknown as ToolArtifactStorePort;
    const messages: ModelInputMessage[] = [
      {
        role: "user",
        content: [
          { type: "text", text: "compare these" },
          {
            type: "image",
            mediaType: "image/png",
            dataUrl: "data:image/png;base64,b25l",
            source: { id: "image-1", kind: "inline", uri: "zcode-artifact://s/image-1" },
          },
          {
            type: "image",
            mediaType: "image/jpeg",
            dataUrl: "data:image/jpeg;base64,dHdv",
            source: { id: "image-2", kind: "inline", uri: "zcode-artifact://s/image-2" },
          },
        ],
      },
    ];

    const withPaths = await projectMessagesWithMediaAttachmentPaths(messages, artifactStore);

    expect(ensureMediaAttachmentPath).toHaveBeenCalledTimes(2);
    expect(withPaths[0]?.content).toEqual([
      { type: "text", text: "compare these" },
      expect.objectContaining({
        type: "image",
        source: expect.objectContaining({ path: "/tmp/image-1.png" }),
      }),
      expect.objectContaining({
        type: "image",
        source: expect.objectContaining({ path: "/tmp/image-2.jpg" }),
      }),
      { type: "text", text: "[Image: source: /tmp/image-1.png]" },
      { type: "text", text: "[Image: source: /tmp/image-2.jpg]" },
    ]);
    expect(projectMessagesForInputFormat(withPaths, { supportsVideo: undefined }).messages).toBe(
      withPaths,
    );

    const textOnly = projectMessagesForInputFormat(withPaths, {
      supportsImage: false,
    }).messages;
    expect(textOnly[0]?.content).toEqual([
      { type: "text", text: "compare these" },
      expect.objectContaining({ type: "text", text: expect.stringContaining("Media omitted") }),
      expect.objectContaining({ type: "text", text: expect.stringContaining("Media omitted") }),
      { type: "text", text: "[Image: source: /tmp/image-1.png]" },
      { type: "text", text: "[Image: source: /tmp/image-2.jpg]" },
    ]);
    expect(JSON.stringify(textOnly)).not.toContain('"type":"image"');
    expect(JSON.stringify(textOnly)).not.toContain("data:image");
  });

  it("appends a video source path for supported and unsupported models", async () => {
    const ensureMediaAttachmentPath = vi.fn(async () => ({
      status: "ready" as const,
      path: "/tmp/video-1.mp4",
    }));
    const artifactStore = { ensureMediaAttachmentPath } as unknown as ToolArtifactStorePort;
    const messages: ModelInputMessage[] = [
      {
        role: "user",
        content: [
          { type: "text", text: "describe this video" },
          {
            type: "video",
            mediaType: "video/mp4",
            dataUrl: "data:video/mp4;base64,dmlkZW8=",
            source: {
              id: "video-1",
              kind: "inline",
              uri: "zcode-artifact://s/video-1",
            },
          },
        ],
      },
    ];

    const withPaths = await projectMessagesWithMediaAttachmentPaths(messages, artifactStore);

    expect(ensureMediaAttachmentPath).toHaveBeenCalledWith({
      mediaType: "video/mp4",
      uri: "zcode-artifact://s/video-1",
    });
    expect(withPaths[0]?.content).toEqual([
      { type: "text", text: "describe this video" },
      expect.objectContaining({
        type: "video",
        source: expect.objectContaining({ path: "/tmp/video-1.mp4" }),
      }),
      { type: "text", text: "[Video: source: /tmp/video-1.mp4]" },
    ]);
    expect(projectMessagesForInputFormat(withPaths, { supportsVideo: true }).messages).toBe(
      withPaths,
    );

    const textOnly = projectMessagesForInputFormat(withPaths, {
      supportsVideo: false,
    }).messages;
    expect(textOnly[0]?.content).toEqual([
      { type: "text", text: "describe this video" },
      expect.objectContaining({
        type: "text",
        text: expect.stringContaining("does not support video input"),
      }),
      { type: "text", text: "[Video: source: /tmp/video-1.mp4]" },
    ]);
    expect(JSON.stringify(textOnly)).not.toContain('"type":"video"');
    expect(JSON.stringify(textOnly)).not.toContain("data:video");
  });

  it("reuses a local video path without an artifact store", async () => {
    const messages: ModelInputMessage[] = [
      {
        role: "user",
        content: [
          {
            type: "video",
            mediaType: "video/mp4",
            dataUrl: "data:video/mp4;base64,dmlkZW8=",
            source: {
              id: "video-1",
              kind: "local_file",
              path: "/workspace/video-1.mp4",
            },
          },
        ],
      },
    ];

    const projected = await projectMessagesWithMediaAttachmentPaths(messages, undefined);

    expect(projected[0]?.content).toEqual([
      expect.objectContaining({
        type: "video",
        source: expect.objectContaining({ path: "/workspace/video-1.mp4" }),
      }),
      { type: "text", text: "[Video: source: /workspace/video-1.mp4]" },
    ]);
  });

  it("fails before the provider boundary when a durable inline video cannot be materialized", async () => {
    const messages: ModelInputMessage[] = [
      {
        role: "user",
        content: [
          {
            type: "video",
            mediaType: "video/mp4",
            dataUrl: "data:video/mp4;base64,dmlkZW8=",
            source: {
              id: "video-1",
              kind: "inline",
              uri: "zcode-artifact://s/video-1",
            },
          },
        ],
      },
    ];

    await expect(projectMessagesWithMediaAttachmentPaths(messages, undefined)).rejects.toThrow(
      "Unable to materialize video attachment path",
    );
  });

  it("keeps generic inline video on the existing capability path", async () => {
    const ensureMediaAttachmentPath = vi.fn(async () => ({
      status: "ready" as const,
      path: "/tmp/should-not-be-used.mp4",
    }));
    const artifactStore = { ensureMediaAttachmentPath } as unknown as ToolArtifactStorePort;
    const messages: ModelInputMessage[] = [
      {
        role: "user",
        content: [
          {
            type: "video",
            mediaType: "video/mp4",
            dataUrl: "data:video/mp4;base64,dmlkZW8=",
            source: { id: "generic-video", kind: "inline" },
          },
        ],
      },
    ];

    await expect(projectMessagesWithMediaAttachmentPaths(messages, artifactStore)).resolves.toBe(
      messages,
    );
    expect(ensureMediaAttachmentPath).not.toHaveBeenCalled();
  });

  it("fails before the provider boundary when a durable inline image cannot be materialized", async () => {
    const messages: ModelInputMessage[] = [
      {
        role: "user",
        content: [
          {
            type: "image",
            mediaType: "image/png",
            dataUrl: "data:image/png;base64,b25l",
            source: {
              id: "image-1",
              kind: "inline",
              uri: "zcode-artifact://s/image-1",
            },
          },
        ],
      },
    ];

    await expect(projectMessagesWithMediaAttachmentPaths(messages, undefined)).rejects.toThrow(
      "Unable to materialize image attachment path",
    );
  });

  it.each([
    ["without a URI", { id: "generic-image", kind: "inline" as const }],
    [
      "with a data URL URI",
      {
        id: "legacy-inline-image",
        kind: "inline" as const,
        uri: "data:image/png;base64,aW1hZ2U=",
      },
    ],
  ])(
    "keeps generic inline images %s on the existing media-capability path",
    async (_label, source) => {
      const ensureMediaAttachmentPath = vi.fn(async () => ({
        status: "ready" as const,
        path: "/tmp/should-not-be-used.png",
      }));
      const artifactStore = {
        ensureMediaAttachmentPath,
      } as unknown as ToolArtifactStorePort;
      const messages: ModelInputMessage[] = [
        {
          role: "user",
          content: [
            { type: "text", text: "describe this" },
            {
              type: "image",
              mediaType: "image/png",
              dataUrl: "data:image/png;base64,aW1hZ2U=",
              source,
            },
          ],
        },
      ];

      const withPaths = await projectMessagesWithMediaAttachmentPaths(messages, artifactStore);

      expect(withPaths).toBe(messages);
      expect(ensureMediaAttachmentPath).not.toHaveBeenCalled();
      expect(projectMessagesForInputFormat(withPaths, { supportsImage: true }).messages).toBe(
        messages,
      );

      const textOnly = projectMessagesForInputFormat(withPaths, {
        supportsImage: false,
      }).messages;
      expect(textOnly[0]?.content).toEqual([
        { type: "text", text: "describe this" },
        expect.objectContaining({ type: "text", text: expect.stringContaining("Media omitted") }),
      ]);
      expect(JSON.stringify(textOnly)).not.toContain('"type":"image"');
      expect(JSON.stringify(textOnly)).not.toContain("data:image");
    },
  );

  it("revalidates a durable inline image instead of trusting a projected source path", async () => {
    const ensureMediaAttachmentPath = vi.fn(async () => ({
      status: "ready" as const,
      path: "/tmp/rebuilt-image.png",
    }));
    const artifactStore = {
      ensureMediaAttachmentPath,
    } as unknown as ToolArtifactStorePort;
    const messages: ModelInputMessage[] = [
      {
        role: "user",
        content: [
          {
            type: "image",
            mediaType: "image/png",
            dataUrl: "data:image/png;base64,b25l",
            source: {
              id: "image-1",
              kind: "inline",
              path: "/tmp/stale-image.png",
              uri: "zcode-artifact://s/image-1",
            },
          },
        ],
      },
    ];

    const projected = await projectMessagesWithMediaAttachmentPaths(messages, artifactStore);

    expect(ensureMediaAttachmentPath).toHaveBeenCalledWith({
      mediaType: "image/png",
      uri: "zcode-artifact://s/image-1",
    });
    expect(projected[0]?.content).toEqual([
      expect.objectContaining({
        type: "image",
        source: expect.objectContaining({ path: "/tmp/rebuilt-image.png" }),
      }),
      { type: "text", text: "[Image: source: /tmp/rebuilt-image.png]" },
    ]);
  });

  it("skips only unsupported derived paths while preserving image and text-only projection", async () => {
    const ensureMediaAttachmentPath = vi.fn(async ({ mediaType }: { mediaType: string }) =>
      mediaType === "image/bmp"
        ? ({ status: "unsupported" } as const)
        : ({ status: "ready", path: "/tmp/image-1.png" } as const),
    );
    const artifactStore = {
      ensureMediaAttachmentPath,
    } as unknown as ToolArtifactStorePort;
    const png = {
      type: "image" as const,
      mediaType: "image/png",
      dataUrl: "data:image/png;base64,b25l",
      source: { id: "image-1", kind: "inline" as const, uri: "zcode-artifact://s/image-1" },
    };
    const bmp = {
      type: "image" as const,
      mediaType: "image/bmp",
      dataUrl: "data:image/bmp;base64,dHdv",
      source: { id: "image-2", kind: "inline" as const, uri: "zcode-artifact://s/image-2" },
    };
    const messages: ModelInputMessage[] = [
      {
        role: "user",
        content: [{ type: "text", text: "compare these" }, png, bmp],
      },
    ];

    const withPaths = await projectMessagesWithMediaAttachmentPaths(messages, artifactStore);

    expect(ensureMediaAttachmentPath).toHaveBeenCalledTimes(2);
    expect(withPaths[0]?.content).toEqual([
      { type: "text", text: "compare these" },
      expect.objectContaining({
        type: "image",
        source: expect.objectContaining({ path: "/tmp/image-1.png" }),
      }),
      bmp,
      { type: "text", text: "[Image: source: /tmp/image-1.png]" },
    ]);
    const projectedContent = withPaths[0]?.content;
    expect(Array.isArray(projectedContent) ? projectedContent[2] : undefined).toStrictEqual(bmp);

    const textOnly = projectMessagesForInputFormat(withPaths, {
      supportsImage: false,
    }).messages;
    expect(textOnly[0]?.content).toEqual([
      { type: "text", text: "compare these" },
      expect.objectContaining({ type: "text", text: expect.stringContaining("Media omitted") }),
      expect.objectContaining({ type: "text", text: expect.stringContaining("Media omitted") }),
      { type: "text", text: "[Image: source: /tmp/image-1.png]" },
    ]);
    expect(JSON.stringify(textOnly)).not.toContain('"type":"image"');
    expect(JSON.stringify(textOnly)).not.toContain("data:image");
  });

  it("replaces user image blocks when the model explicitly does not support images", () => {
    const messages: ModelInputMessage[] = [
      {
        role: "user",
        content: [
          { type: "text", text: "describe this" },
          {
            type: "image",
            mediaType: "image/png",
            dataUrl: "data:image/png;base64,aW1hZ2U=",
            source: { id: "image-1", kind: "inline", placeholder: "[image #1]" },
          },
        ],
      },
    ];

    const result = projectMessagesForInputFormat(messages, { supportsImage: false });

    expect(result.omittedMediaCount).toBe(1);
    expect(result.omittedImageCount).toBe(1);
    expect(result.retainedMediaCount).toBe(0);
    expect(result.messages).not.toBe(messages);
    expect(result.messages[0]?.content).toEqual([
      { type: "text", text: "describe this" },
      {
        type: "text",
        text: "[Attached image/png: [image #1]]\n[Media omitted from provider request because the selected model does not support image input.]",
      },
    ]);
  });

  it("keeps image blocks when support is enabled", () => {
    const image = {
      type: "image" as const,
      mediaType: "image/png",
      dataUrl: "data:image/png;base64,aW1hZ2U=",
    };
    const messages: ModelInputMessage[] = [{ role: "user", content: [image] }];

    expect(projectMessagesForInputFormat(messages, { supportsImage: true }).messages).toBe(
      messages,
    );
  });

  it("replaces PDF file data when PDF support is explicitly false", () => {
    const messages: ModelInputMessage[] = [
      {
        role: "user",
        content: [
          {
            type: "file",
            mediaType: "application/pdf",
            name: "report.pdf",
            dataUrl: "data:application/pdf;base64,cGRm",
          },
        ],
      },
    ];

    const result = projectMessagesForInputFormat(messages, { supportsPdf: false });

    expect(result.omittedPdfCount).toBe(1);
    expect(result.messages[0]?.content).toEqual([
      {
        type: "text",
        text: "[Attached application/pdf: report.pdf]\n[Media omitted from provider request because the selected model does not support PDF input.]",
      },
    ]);
  });

  it("replaces video file data when video support is explicitly false", () => {
    const messages: ModelInputMessage[] = [
      {
        role: "user",
        content: [
          {
            type: "file",
            mediaType: "video/mp4",
            name: "demo.mp4",
            dataUrl: "data:video/mp4;base64,dmlkZW8=",
          },
        ],
      },
    ];

    const result = projectMessagesForInputFormat(messages, { supportsVideo: false });

    expect(result.omittedMediaCount).toBe(1);
    expect(result.retainedMediaCount).toBe(0);
    expect(result.messages[0]?.content).toEqual([
      {
        type: "text",
        text: "[Attached video/mp4: demo.mp4]\n[Media omitted from provider request because the selected model does not support video input.]",
      },
    ]);
  });

  it("replaces PDF file data when extracted PDF text is empty", () => {
    const messages: ModelInputMessage[] = [
      {
        role: "user",
        content: [
          {
            type: "file",
            mediaType: "application/pdf",
            name: "empty-text.pdf",
            dataUrl: "data:application/pdf;base64,cGRm",
            text: "",
          },
        ],
      },
    ];

    const result = projectMessagesForInputFormat(messages, { supportsPdf: false });

    expect(result.omittedPdfCount).toBe(1);
    expect(result.retainedMediaCount).toBe(0);
    expect(result.messages[0]?.content).toEqual([
      {
        type: "text",
        text: "[Attached application/pdf: empty-text.pdf]\n[Media omitted from provider request because the selected model does not support PDF input.]",
      },
    ]);
  });

  it("counts stripped video blocks in capability observability", () => {
    const messages: ModelInputMessage[] = [
      {
        role: "user",
        content: [
          {
            type: "video",
            mediaType: "video/mp4",
            dataUrl: "data:video/mp4;base64,dmlkZW8=",
          },
        ],
      },
    ];

    const result = projectMessagesForInputFormat(messages, { supportsVideo: false });

    expect(result.omittedMediaCount).toBe(1);
    expect(result.omittedVideoCount).toBe(1);
    expect(result.retainedMediaCount).toBe(0);
    expect(JSON.stringify(result.messages)).not.toContain('"type":"video"');
  });

  describe("PDF whole-input page limit", () => {
    const pdfDataUrl = "data:application/pdf;base64,cGRm";

    const pdfInputFormat: ModelInputFormat = {
      supportsText: true,
      supportsImage: true,
      supportsVideo: true,
      supportsAudio: false,
      supportsPdf: true,
    };

    // 引用文字逐字固定。路径没有解析出来时写附件文件名；cGRm 是 3 个字节。
    function referenceText(pageCount: number, path = "report.pdf"): string {
      return `PDF file: ${path} (${pageCount} pages, 3 bytes). This PDF is too large to read all at once. You MUST use the Read tool with the pages parameter to read specific page ranges (e.g., pages: "1-5"). Do NOT call Read without the pages parameter or it will fail. Start by reading the first few pages to understand the structure, then read more as needed. Maximum 20 pages per request.`;
    }

    // 与请求组装相同的两步：先解析路径，再做能力投影。
    async function projectRequest(
      messages: ModelInputMessage[],
      inputFormat: ModelInputFormat,
      store: ToolArtifactStorePort,
    ) {
      const withPaths = await projectMessagesWithMediaAttachmentPaths(messages, store, {
        omitPathTextFor: (block) => isPdfPageLimitReference(block, inputFormat),
      });
      return projectMessages(withPaths, inputFormat);
    }

    function pdfMessages(source?: Record<string, unknown>): ModelInputMessage[] {
      return [
        {
          role: "user",
          content: [
            { type: "text", text: "summarize the report" },
            {
              type: "file",
              mediaType: "application/pdf",
              name: "report.pdf",
              dataUrl: pdfDataUrl,
              ...(source === undefined
                ? {}
                : { source: { id: "pdf-1", kind: "inline" as const, ...source } }),
            },
          ],
        },
      ];
    }

    it("replaces PDF data when the page count exceeds the whole-input limit", () => {
      for (const pageCount of [11, 23]) {
        const result = projectMessagesForInputFormat(pdfMessages({ pageCount }));

        expect(result.messages[0]?.content).toEqual([
          { type: "text", text: "summarize the report" },
          { type: "text", text: referenceText(pageCount) },
        ]);
        expect(result.omittedMediaCount).toBe(1);
        expect(result.omittedPdfCount).toBe(1);
        expect(result.omittedPdfPageLimitCount).toBe(1);
        expect(result.retainedMediaCount).toBe(0);
        expect(JSON.stringify(result.messages)).not.toContain('"type":"file"');
        expect(JSON.stringify(result.messages)).not.toContain("cGRm");
      }
    });

    it("keeps PDF data when the page count is at or below the whole-input limit", () => {
      for (const pageCount of [1, 10]) {
        const messages = pdfMessages({ pageCount });
        const result = projectMessagesForInputFormat(messages);

        expect(result.messages).toBe(messages);
        expect(result.omittedMediaCount).toBe(0);
        expect(result.omittedPdfPageLimitCount).toBe(0);
        expect(result.retainedMediaCount).toBe(1);
      }
    });

    it("keeps PDF blocks that carry no page count", () => {
      // 升级前持久化的附件、Read 工具返回的 PDF 块和 MCP 结果里的 PDF 块都没有页数信息。
      const toolResultPdf: ModelInputMessage = {
        role: "tool",
        content: [{ type: "file", mediaType: "application/pdf", dataUrl: pdfDataUrl }],
      };
      for (const messages of [
        pdfMessages(),
        pdfMessages({ id: "pdf-legacy" }),
        pdfMessages({ pageCount: undefined }),
        [toolResultPdf],
      ]) {
        const result = projectMessagesForInputFormat(messages);

        expect(result.messages).toBe(messages);
        expect(result.omittedPdfPageLimitCount).toBe(0);
        expect(JSON.stringify(result.messages)).toContain("cGRm");
      }
    });

    it("applies the page limit when another medium is not fully supported", () => {
      const result = projectMessagesForInputFormat(pdfMessages({ pageCount: 23 }), {
        supportsVideo: undefined,
      });

      expect(result.messages[0]?.content).toEqual([
        { type: "text", text: "summarize the report" },
        { type: "text", text: referenceText(23) },
      ]);
      expect(result.omittedPdfPageLimitCount).toBe(1);
    });

    it("prefers the unsupported-PDF text when PDF support is explicitly false", () => {
      const result = projectMessagesForInputFormat(pdfMessages({ pageCount: 23 }), {
        supportsPdf: false,
      });

      expect(result.messages[0]?.content).toEqual([
        { type: "text", text: "summarize the report" },
        {
          type: "text",
          text: "[Attached application/pdf: report.pdf]\n[Media omitted from provider request because the selected model does not support PDF input.]",
        },
      ]);
      expect(result.omittedPdfCount).toBe(1);
      expect(result.omittedPdfPageLimitCount).toBe(0);
    });

    it("keeps PDF data whole when the model cannot read PDF pages as images", () => {
      // Read 的 pages 把页面渲染成图片；这类模型收不到按页读取的出路，不能把它引到失败的调用上。
      const messages = pdfMessages({ pageCount: 23 });
      const result = projectMessagesForInputFormat(messages, { supportsImage: false });

      expect(result.messages[0]?.content).toEqual(messages[0]?.content);
      expect(result.omittedPdfPageLimitCount).toBe(0);
      expect(result.retainedMediaCount).toBe(1);
    });

    it("falls back to the unsupported-PDF text when PDF support is undeclared", () => {
      // Read 只在 supportsPdf 为 true 时提供 pages；能力未声明沿用既有的能力省略，不计入页数上限。
      const result = projectMessagesForInputFormat(pdfMessages({ pageCount: 23 }), {
        supportsPdf: undefined,
      });

      expect(result.messages[0]?.content).toEqual([
        { type: "text", text: "summarize the report" },
        {
          type: "text",
          text: "[Attached application/pdf: report.pdf]\n[Media omitted from provider request because the selected model does not support PDF input.]",
        },
      ]);
      expect(result.omittedPdfCount).toBe(1);
      expect(result.omittedPdfPageLimitCount).toBe(0);
    });

    it("puts the resolved path into the reference text and drops its separate path line", async () => {
      const derivedPath = "/tmp/zcode-pdf-cache/report.pdf";
      const artifactStore = {
        ensureMediaAttachmentPath: vi.fn(async () => ({
          path: derivedPath,
          status: "ready" as const,
        })),
      } as unknown as ToolArtifactStorePort;

      const result = await projectRequest(
        pdfMessages({ pageCount: 23, uri: "zcode-artifact://session/pdf-1" }),
        pdfInputFormat,
        artifactStore,
      );

      expect(result.messages[0]?.content).toEqual([
        { type: "text", text: "summarize the report" },
        { type: "text", text: referenceText(23, derivedPath) },
      ]);
      // 引用文字不是媒体，不再占用请求媒体预算。
      expect(projectMessagesForMediaBudget(result.messages, { maxMediaBytes: 1 })).toMatchObject({
        omittedMediaCount: 0,
        totalMediaBytes: 0,
      });
    });

    it("keeps the path lines of the media that stay in the request", async () => {
      const derivedPath = "/tmp/zcode-pdf-cache/long.pdf";
      const shortPath = "/tmp/report/short.pdf";
      const artifactStore = {
        ensureMediaAttachmentPath: vi.fn(async () => ({
          path: derivedPath,
          status: "ready" as const,
        })),
      } as unknown as ToolArtifactStorePort;
      const messages: ModelInputMessage[] = [
        {
          role: "user",
          content: [
            { type: "text", text: "summarize both reports" },
            {
              type: "file",
              mediaType: "application/pdf",
              name: "long.pdf",
              dataUrl: pdfDataUrl,
              source: {
                id: "pdf-long",
                kind: "inline",
                uri: "zcode-artifact://s/pdf-long",
                pageCount: 23,
              },
            },
            {
              type: "file",
              mediaType: "application/pdf",
              name: "short.pdf",
              dataUrl: pdfDataUrl,
              source: { id: "pdf-short", kind: "local_file", path: shortPath, pageCount: 10 },
            },
          ],
        },
      ];

      const result = await projectRequest(messages, pdfInputFormat, artifactStore);

      // 超限的 long.pdf 换成含路径的引用文字；恰好 10 页的 short.pdf 整份发送，路径行照旧保留。
      expect(result.messages[0]?.content).toEqual([
        { type: "text", text: "summarize both reports" },
        { type: "text", text: referenceText(23, derivedPath) },
        expect.objectContaining({
          type: "file",
          source: expect.objectContaining({ pageCount: 10 }),
        }),
        { type: "text", text: `[PDF: source: ${shortPath}]` },
      ]);
      expect(result.retainedMediaCount).toBe(1);
    });

    it("keeps the path line when the model cannot read PDF at all", async () => {
      const path = "/tmp/report.pdf";
      const result = await projectRequest(
        pdfMessages({ pageCount: 23, kind: "local_file", path }),
        { ...pdfInputFormat, supportsPdf: false },
        { ensureMediaAttachmentPath: vi.fn() } as unknown as ToolArtifactStorePort,
      );

      // 读不了 PDF 的模型不会得到引用文字，沿用既有的能力省略文本和路径行。
      expect(result.messages[0]?.content).toEqual([
        { type: "text", text: "summarize the report" },
        {
          type: "text",
          text: "[Attached application/pdf: report.pdf]\n[Media omitted from provider request because the selected model does not support PDF input.]",
        },
        { type: "text", text: `[PDF: source: ${path}]` },
      ]);
      expect(result.omittedPdfPageLimitCount).toBe(0);
    });

    // 修复原因：附件类型来自发送方声明，Read 却只对 .pdf 后缀进 PDF 分支。路径不以 .pdf 结尾时换成
    // 引用文字，模型照文字调用 Read 读不到页面，而换之前它至少能整份读到。
    it("keeps PDF data whole when its path does not end in .pdf", async () => {
      const upperPath = "/tmp/report/REPORT.PDF";
      const renamedPath = "/tmp/download/report.bin";
      const messages: ModelInputMessage[] = [
        {
          role: "user",
          content: [
            { type: "text", text: "summarize both reports" },
            {
              type: "file",
              mediaType: "application/pdf",
              name: "REPORT.PDF",
              dataUrl: pdfDataUrl,
              source: { id: "pdf-upper", kind: "local_file", path: upperPath, pageCount: 23 },
            },
            {
              type: "file",
              mediaType: "application/pdf",
              name: "report.bin",
              dataUrl: pdfDataUrl,
              source: { id: "pdf-renamed", kind: "local_file", path: renamedPath, pageCount: 23 },
            },
          ],
        },
      ];

      const result = await projectRequest(messages, pdfInputFormat, {
        ensureMediaAttachmentPath: vi.fn(),
      } as unknown as ToolArtifactStorePort);

      // 后缀不分大小写，REPORT.PDF 照常换成引用文字；report.bin 整份发送，保留路径行。
      expect(result.messages[0]?.content).toEqual([
        { type: "text", text: "summarize both reports" },
        { type: "text", text: referenceText(23, upperPath) },
        expect.objectContaining({
          type: "file",
          source: expect.objectContaining({ path: renamedPath }),
        }),
        { type: "text", text: `[PDF: source: ${renamedPath}]` },
      ]);
      expect(result.omittedPdfPageLimitCount).toBe(1);
      expect(result.retainedMediaCount).toBe(1);
    });

    it("logs how many PDF blocks the page limit removed", () => {
      const logger = { debug: vi.fn() };

      logMediaCapabilityProjection(
        logger as never,
        { traceId: "trace_pdf_page_limit" } as never,
        projectMessagesForInputFormat(pdfMessages({ pageCount: 23 })),
        {
          event: "model.request.media_capability_projection",
          message: "Model request media capability projection",
          model: "provider/model",
        },
      );

      expect(logger.debug).toHaveBeenCalledWith(
        "Model request media capability projection",
        expect.objectContaining({ omittedPdfCount: 1, omittedPdfPageLimitCount: 1 }),
      );
    });
  });
});
