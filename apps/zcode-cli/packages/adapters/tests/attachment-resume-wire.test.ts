import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { generateText } from "ai";
import { describe, expect, it } from "vitest";
import {
  createMessageId,
  createProjectId,
  createSessionId,
  READ_PDF_NATIVE_MAX_PAGES,
  type AttachmentStorageMetadata,
  type ExecutionPort,
  type ExecutionRequest,
  type ExecutionResult,
  type ModelInputMessage,
  type TurnAttachment,
} from "@zcode/contracts";
import { MessageHistoryImpl } from "../../core/src/agent/message-history.js";
import { hydrateMessageHistoryFromSession } from "../../core/src/agent/session-history-hydrator.js";
import { resolveTurnAttachments } from "../../core/src/runtime/helpers/attachments.js";
import { resolvedPathReferenceAttachment } from "../../core/src/runtime/helpers/attachment-path-reference.js";
import { buildRuntimeUserEntriesFromTurn } from "../../core/src/runtime/helpers/conversation.js";
import { projectMessagesWithMediaAttachmentPaths } from "../../core/src/runtime/helpers/media-attachment-path.js";
import {
  isPdfPageLimitReference,
  projectMessagesForInputFormat,
} from "../../core/src/runtime/helpers/media-capability.js";
import { buildProviderRequestMessages } from "../../core/src/runtime/helpers/provider-request-messages.js";
import { persistUserPrompt } from "../../core/src/runtime/methods/message-persistence.js";
import type { AgentRuntimeInternal } from "../../core/src/runtime/internal.js";
import { createNodeFileSystemAdapter } from "../src/fs/index.js";
import { toAiSdkMessages } from "../src/model/transform.js";
import { createPopplerPdfDocumentAdapter } from "../src/pdf/index.js";
import { createNodeToolArtifactStore, createSqliteSessionStore } from "../src/storage/index.js";

const png =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aDo0AAAAASUVORK5CYII=";
const pdf = `data:application/pdf;base64,${Buffer.from("%PDF-1.7\nfixture").toString("base64")}`;
const scenarios: Array<{ name: string; attachments: TurnAttachment[] }> = [
  { name: "binary path", attachments: [{ type: "file", path: "bundle.zip" }] },
  {
    name: "clipboard path",
    attachments: [{ type: "file", path: "pasted.txt", sourceKind: "clipboard-text" }],
  },
  { name: "PDF", attachments: [{ type: "pdf", filename: "report.pdf", content: pdf }] },
  {
    name: "mixed media",
    attachments: [
      { type: "image", content: png },
      { type: "pdf", filename: "report.pdf", content: pdf },
      { type: "video", content: "data:video/mp4;base64,dmlkZW8=" },
      { type: "image", content: png },
    ],
  },
  { name: "text file", attachments: [{ type: "file", path: "notes.md" }] },
  { name: "inline text", attachments: [{ type: "file", content: "inline notes" }] },
  { name: "no attachment", attachments: [] },
];

async function captureWire(messages: ModelInputMessage[], kind: "anthropic" | "openai") {
  let captured: unknown;
  const fetch = async (_input: unknown, init?: RequestInit) => {
    captured = JSON.parse(String(init?.body));
    return Response.json(
      kind === "anthropic"
        ? {
            id: "fixture",
            type: "message",
            role: "assistant",
            model: "fixture",
            content: [{ type: "text", text: "done" }],
            stop_reason: "end_turn",
            stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 1 },
          }
        : {
            id: "fixture",
            object: "chat.completion",
            created: 1,
            model: "fixture",
            choices: [
              { index: 0, message: { role: "assistant", content: "done" }, finish_reason: "stop" },
            ],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          },
    );
  };
  const options = { apiKey: "fixture-key", baseURL: "https://provider.example/v1", fetch };
  const model =
    kind === "anthropic"
      ? createAnthropic(options)("fixture")
      : createOpenAICompatible({ ...options, name: "fixture" })("fixture");
  await generateText({
    model,
    maxRetries: 0,
    messages: toAiSdkMessages(messages, {
      inputFormat: { supportsImage: true, supportsPdf: true, supportsVideo: true },
    }),
  });
  expect(captured).toBeDefined();
  return captured;
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "attachment-resume-"));
  const dbPath = join(root, "session.sqlite");
  const sessionId = createSessionId("attachment-resume");
  let store = await createSqliteSessionStore({ dbPath });
  await store.createSession({
    id: sessionId,
    projectID: createProjectId("fixture"),
    slug: "fixture",
    directory: root,
    title: "fixture",
    version: "1",
  });
  await Promise.all([
    writeFile(join(root, "bundle.zip"), "binary fixture"),
    writeFile(join(root, "pasted.txt"), "clipboard text"),
    writeFile(join(root, "notes.md"), "# Notes\nKeep exact text."),
    writeFile(join(root, "local.png"), Buffer.from(png.split(",")[1]!, "base64")),
  ]);
  const artifactStore = createNodeToolArtifactStore({
    rootDir: join(root, "artifacts"),
    imageCacheRootDir: join(root, "images"),
    videoCacheRootDir: join(root, "videos"),
  });
  const history = new MessageHistoryImpl();
  history.init("system fixture");
  const runtime = {
    sessionId,
    sessionStore: store,
    messageHistory: history,
    artifactStore,
    fileSystemPort: createNodeFileSystemAdapter(),
    workingDirectory: root,
    config: { agentName: "fixture", systemPrompt: "system fixture" },
    getTools: () => [],
    getSessionModelSelection: () => undefined,
    persistMessage: (message: Parameters<typeof store.saveMessage>[0]) =>
      store.saveMessage(message),
    persistPart: (part: Parameters<typeof store.savePart>[0]) => store.savePart(part),
  } as unknown as AgentRuntimeInternal;
  runtime.persistUserPrompt = persistUserPrompt.bind(runtime);
  return {
    root,
    runtime,
    history,
    artifactStore,
    async cold() {
      store.close();
      store = await createSqliteSessionStore({ dbPath });
      const messages = await store.messages({ sessionID: sessionId });
      const cold = new MessageHistoryImpl();
      cold.init("system fixture");
      await hydrateMessageHistoryFromSession({ history: cold, messages, artifactStore });
      return { history: cold, messages };
    },
    async close() {
      store.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

describe("attachment history across durable cold resume", () => {
  for (const scenario of scenarios) {
    it.each(scenario.attachments.length ? ["Summarize the attachment.", ""] : ["Text only."])(
      `${scenario.name}, prompt=%j: preserves final SDK request`,
      async (prompt) => {
        const f = await fixture();
        try {
          const resolved = await resolveTurnAttachments(scenario.attachments, {
            ...f.runtime,
            traceContext: { traceId: "fixture" },
          });
          f.history.addEntries(buildRuntimeUserEntriesFromTurn(prompt, resolved));
          await f.runtime.persistUserPrompt(createMessageId("first"), prompt, resolved, {
            traceId: "fixture",
          });
          const cold = await f.cold();
          for (const attachment of resolved.filter((a) => a.metadata.storageKind === "local_ref")) {
            const part = cold.messages[0]!.parts.find(
              (p) => p.type === "file" && p.url === attachment.url,
            );
            expect(part).toMatchObject({
              metadata: {
                pathReferenceText:
                  attachment.contentBlock.type === "text"
                    ? attachment.contentBlock.text
                    : undefined,
              },
            });
          }
          for (const useMidConversationSystem of [false, true]) {
            const requests = await Promise.all(
              [f.history, cold.history].map(async (history) => {
                const entries = [
                  ...history.toRuntimeEntries(),
                  { message: { role: "assistant" as const, content: "done" } },
                  {
                    message: { role: "user" as const, content: "Continue." },
                    metadata: { source: "real_user" as const },
                  },
                ];
                const { messages } = buildProviderRequestMessages({
                  entries,
                  useMidConversationSystem,
                  applyCacheControl: true,
                });
                return projectMessagesWithMediaAttachmentPaths(messages, f.artifactStore);
              }),
            );
            for (const provider of ["anthropic", "openai"] as const) {
              expect(await captureWire(requests[1]!, provider)).toEqual(
                await captureWire(requests[0]!, provider),
              );
            }
          }
          expect((await f.cold()).history.toRuntimeEntries()).toEqual(
            cold.history.toRuntimeEntries(),
          );
        } finally {
          await f.close();
        }
      },
    );
  }

  it.each([
    ["image/png", "image_too_large"],
    ["application/pdf", "pdf_too_large"],
    ["video/mp4", "video_too_large"],
    ["text/plain", "text_too_large"],
    ["text/plain", "deferred_topic_history"],
  ] as const)("restores %s path text for %s without preview or source IO", async (mime, reason) => {
    const f = await fixture();
    try {
      const path = join(f.root, "missing-attachment");
      const attachment = resolvedPathReferenceAttachment({ type: "file", path }, path, {
        mime,
        reason,
        source: { type: "file", path, text: { value: path, start: 0, end: path.length } },
      });
      expect(attachment.metadata.preview).toBeUndefined();
      f.history.addEntries(buildRuntimeUserEntriesFromTurn("Inspect.", [attachment]));
      await f.runtime.persistUserPrompt(createMessageId("path-text"), "Inspect.", [attachment], {
        traceId: "fixture",
      });
      expect((await f.cold()).history.toRuntimeEntries()).toEqual(f.history.toRuntimeEntries());
    } finally {
      await f.close();
    }
  });

  it("keeps local images in submission order even when hydration rebuilds their media source as inline", async () => {
    const f = await fixture();
    try {
      const resolved = await resolveTurnAttachments(
        [
          { type: "image", content: png },
          { type: "image", path: "local.png" },
          { type: "pdf", content: pdf, filename: "report.pdf" },
        ],
        { ...f.runtime, traceContext: { traceId: "fixture" } },
      );
      f.history.addEntries(buildRuntimeUserEntriesFromTurn("Compare.", resolved));
      await f.runtime.persistUserPrompt(createMessageId("mixed-local"), "Compare.", resolved, {
        traceId: "fixture",
      });
      const cold = await f.cold();
      // 这里只比较媒体与正文合同；local path 到 artifact 派生 path 的既有投影单独测试。
      const requests = [f.history, cold.history].map(
        (h) => buildProviderRequestMessages({ entries: h.toRuntimeEntries() }).messages,
      );
      const transformOptions = {
        inputFormat: { supportsImage: true, supportsPdf: true, supportsVideo: true },
      };
      const first = toAiSdkMessages(requests[0]!, transformOptions);
      expect(toAiSdkMessages(requests[1]!, transformOptions)).toEqual(first);
      const user = requests[0]!.find((m) => m.role === "user")!;
      expect(Array.isArray(user.content) && user.content.map((b) => b.type)).toEqual([
        "text",
        "image",
        "file",
        "image",
      ]);
    } finally {
      await f.close();
    }
  });

  it.each([undefined, 42, { text: "invalid" }])(
    "keeps the legacy placeholder when saved path text is %j",
    async (pathReferenceText) => {
      const f = await fixture();
      try {
        const resolved = await resolveTurnAttachments([{ type: "file", path: "bundle.zip" }], {
          ...f.runtime,
          traceContext: { traceId: "fixture" },
        });
        resolved[0]!.metadata = {
          ...resolved[0]!.metadata,
          pathReferenceText,
        } as AttachmentStorageMetadata;
        await f.runtime.persistUserPrompt(createMessageId("legacy"), "Prompt", resolved, {
          traceId: "fixture",
        });
        const cold = await f.cold();
        expect(
          buildProviderRequestMessages({ entries: cold.history.toRuntimeEntries() }).messages.at(-1)
            ?.content,
        ).toEqual([
          { type: "text", text: "Prompt" },
          { type: "text", text: "[Attached application/octet-stream: bundle.zip]" },
        ]);
      } finally {
        await f.close();
      }
    },
  );
});

describe("PDF attachment page limit across durable cold resume", () => {
  const pdfBytes = "%PDF-1.7\nfixture";
  const pdfPayload = pdf.slice(pdf.indexOf(",") + 1);
  const inputFormat = { supportsImage: true, supportsPdf: true, supportsVideo: true };

  // pdfinfo 由假的执行端口回答，测试不依赖本机是否安装 Poppler。
  function pdfExecutionPort(pageCountOf: (filePath: string) => number): ExecutionPort {
    return {
      async run(request: ExecutionRequest): Promise<ExecutionResult> {
        const now = new Date();
        const filePath = request.command.mode === "argv" ? (request.command.args?.[0] ?? "") : "";
        const text = `Pages:          ${pageCountOf(filePath)}\n`;
        return {
          cancelled: false,
          completedAt: now,
          durationMs: 1,
          exitCode: 0,
          startedAt: now,
          status: "completed",
          stderr: { bytes: 0, text: "", truncated: false },
          stdout: { bytes: Buffer.byteLength(text), text, truncated: false },
          timedOut: false,
        };
      },
    } as unknown as ExecutionPort;
  }

  type Fixture = Awaited<ReturnType<typeof fixture>>;

  // 超限 PDF 的引用文字：前半段是 `PDF file: <path> (<N> pages, <size>).`，后半段逐字固定。
  const REFERENCE_HEAD = /^PDF file: (.+) \(\d+ pages?, [^)]+\)\. /u;
  const REFERENCE_TAIL =
    'This PDF is too large to read all at once. You MUST use the Read tool with the pages parameter to read specific page ranges (e.g., pages: "1-5"). Do NOT call Read without the pages parameter or it will fail. Start by reading the first few pages to understand the structure, then read more as needed. Maximum 20 pages per request.';
  const EXPECTED_REFERENCE_END = `(12 pages, ${Buffer.byteLength(pdfBytes)} bytes). ${REFERENCE_TAIL}`;

  async function providerRequest(f: Fixture, history: MessageHistoryImpl) {
    const { messages } = buildProviderRequestMessages({
      applyCacheControl: true,
      entries: history.toRuntimeEntries(),
    });
    const withPaths = await projectMessagesWithMediaAttachmentPaths(
      messages,
      f.artifactStore,
      // 与请求组装相同：超限 PDF 的路径写在引用文字里，不追加路径行。
      { omitPathTextFor: (block) => isPdfPageLimitReference(block, inputFormat) },
    );
    return projectMessagesForInputFormat(withPaths, inputFormat).messages;
  }

  function userTexts(request: ModelInputMessage[]): string[] {
    const content = request.at(-1)?.content;
    return Array.isArray(content)
      ? content.flatMap((block) => (block.type === "text" ? [block.text] : []))
      : [];
  }

  function pdfSourcePaths(request: ModelInputMessage[]): string[] {
    return userTexts(request).flatMap((text) => /\[PDF: source: (.+)\]/u.exec(text)?.[1] ?? []);
  }

  function pdfReferences(request: ModelInputMessage[]): string[] {
    return userTexts(request).filter((text) => text.startsWith("PDF file: "));
  }

  function referencePath(reference: string): string {
    return REFERENCE_HEAD.exec(reference)?.[1]!;
  }

  function stringValues(value: unknown): string[] {
    if (typeof value === "string") return [value];
    if (Array.isArray(value)) return value.flatMap(stringValues);
    if (!value || typeof value !== "object") return [];
    return Object.values(value).flatMap(stringValues);
  }

  async function expectMaterializedPdf(path: string) {
    expect(await readFile(path, "utf8")).toBe(pdfBytes);
  }

  it("sends a PDF over the limit as text on the wire, identically live and after cold resume", async () => {
    const f = await fixture();
    try {
      const pdfDocumentPort = createPopplerPdfDocumentAdapter({
        executionPort: pdfExecutionPort(() => 12),
      });

      const resolved = await resolveTurnAttachments(
        [{ type: "pdf", filename: "long.pdf", content: pdf }],
        { ...f.runtime, pdfDocumentPort, traceContext: { traceId: "fixture" } },
      );

      // inline data URL 先落到 durable artifact，页数取自该 artifact 物化出的派生路径。
      expect(resolved[0]?.metadata).toMatchObject({ pageCount: 12, storageKind: "artifact" });
      f.history.addEntries(buildRuntimeUserEntriesFromTurn("Summarize the report.", resolved));
      await f.runtime.persistUserPrompt(
        createMessageId("pdf-page-limit"),
        "Summarize the report.",
        resolved,
        {
          traceId: "fixture",
        },
      );
      const cold = await f.cold();
      expect(cold.messages[0]?.parts.filter((part) => part.type === "file")).toEqual([
        expect.objectContaining({ metadata: expect.objectContaining({ pageCount: 12 }) }),
      ]);
      const requests = await Promise.all(
        [f.history, cold.history].map((history) => providerRequest(f, history)),
      );

      for (const provider of ["anthropic", "openai"] as const) {
        const live = await captureWire(requests[0]!, provider);

        expect(await captureWire(requests[1]!, provider)).toEqual(live);
        const values = stringValues(live);
        expect(values.filter((text) => text.includes(pdfPayload))).toEqual([]);
        expect(values.filter((text) => text.startsWith("PDF file: "))).toEqual(
          pdfReferences(requests[0]!),
        );
      }
      // 路径写在引用文字里，指向真实物化出的 PDF，模型可以用 Read 的 pages 按页读取；
      // 这个 PDF 没有单独的路径行。
      const references = pdfReferences(requests[0]!);
      expect(references).toHaveLength(1);
      expect(references[0]!.endsWith(EXPECTED_REFERENCE_END)).toBe(true);
      expect(pdfReferences(requests[1]!)).toEqual(references);
      expect(requests.map(pdfSourcePaths)).toEqual([[], []]);
      await expectMaterializedPdf(referencePath(references[0]!));
    } finally {
      await f.close();
    }
  });

  it("keeps a local PDF at the limit whole and sends a longer one as text, live and after cold resume", async () => {
    const f = await fixture();
    try {
      const shortPath = join(f.root, "short.pdf");
      const longPath = join(f.root, "long.pdf");
      await Promise.all([writeFile(shortPath, pdfBytes), writeFile(longPath, pdfBytes)]);
      const pdfDocumentPort = createPopplerPdfDocumentAdapter({
        executionPort: pdfExecutionPort((filePath) =>
          filePath === longPath ? 12 : READ_PDF_NATIVE_MAX_PAGES,
        ),
      });

      const resolved = await resolveTurnAttachments(
        [
          { type: "pdf", path: "long.pdf" },
          { type: "pdf", path: "short.pdf" },
        ],
        { ...f.runtime, pdfDocumentPort, traceContext: { traceId: "fixture" } },
      );

      expect(resolved.map((attachment) => attachment.metadata.pageCount)).toEqual([
        12,
        READ_PDF_NATIVE_MAX_PAGES,
      ]);
      f.history.addEntries(buildRuntimeUserEntriesFromTurn("Summarize both reports.", resolved));
      await f.runtime.persistUserPrompt(
        createMessageId("pdf-page-limit-local"),
        "Summarize both reports.",
        resolved,
        { traceId: "fixture" },
      );
      const cold = await f.cold();
      expect(
        cold.messages[0]?.parts
          .filter((part) => part.type === "file")
          .map((part) => part.metadata.pageCount),
      ).toEqual([12, READ_PDF_NATIVE_MAX_PAGES]);

      for (const [label, history] of [
        ["live", f.history],
        ["cold", cold.history],
      ] as const) {
        const request = await providerRequest(f, history);
        const userContent = request.at(-1)?.content;
        if (!Array.isArray(userContent)) throw new Error(`${label} user content is not structured`);

        // 请求数据里只留下一份 PDF：恰好达到上限的 short.pdf。
        const retainedPdf = userContent.filter((block) => block.type === "file");
        expect(retainedPdf).toMatchObject([{ name: "short.pdf", dataUrl: pdf }]);
        const documentWire = (await captureWire(request, "anthropic")) as {
          messages: Array<{ content: unknown }>;
        };
        const documentBlocks = documentWire.messages.flatMap((message) =>
          Array.isArray(message.content)
            ? message.content.filter((block) => (block as { type?: string }).type === "document")
            : [],
        );
        expect(documentBlocks).toHaveLength(1);
        const openaiValues = stringValues(await captureWire(request, "openai"));
        expect(openaiValues.filter((text) => text.includes(pdfPayload))).toHaveLength(1);

        // long.pdf 只剩引用文字和它的路径；short.pdf 整份发送并保留路径行。
        const references = pdfReferences(request);
        expect(references).toHaveLength(1);
        expect(references[0]!.endsWith(EXPECTED_REFERENCE_END)).toBe(true);
        const sourcePaths = pdfSourcePaths(request);
        expect(sourcePaths).toHaveLength(1);
        if (label === "live") {
          expect(referencePath(references[0]!)).toBe(longPath);
          expect(sourcePaths).toEqual([shortPath]);
        }
        await expectMaterializedPdf(referencePath(references[0]!));
        for (const path of sourcePaths) await expectMaterializedPdf(path);
      }
    } finally {
      await f.close();
    }
  });
});
