import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createNodeExecutionAdapter } from "@zcode/adapters/exec";
import { createNodeFileSystemAdapter } from "@zcode/adapters/fs";
import { createJimpImageProcessorAdapter } from "@zcode/adapters/image";
import { createPdfProviderFixture } from "./helpers/pdf-provider-fixture.js";
import { createPopplerPdfDocumentAdapter } from "@zcode/adapters/pdf";
import {
  createInMemorySessionEventStore,
  createNodeToolArtifactStore,
  createSqliteSessionStore,
} from "@zcode/adapters/storage";
import {
  createModelId,
  createModelProviderId,
  createSessionId,
  formatPdfReferenceSize,
  type PdfDocumentPort,
} from "@zcode/contracts";
import { AgentRuntime, createToolRegistry } from "@zcode/core";

const CHAT_MODEL = {
  providerId: createModelProviderId("pdf-page-limit-capture"),
  modelId: createModelId("pdf-page-limit-e2e"),
};
const LONG_PDF_PAGES = 12;
const SHORT_PDF_PAGES = 10;
const popplerAvailable =
  (await commandSucceeds("pdfinfo", ["-v"])) && (await commandSucceeds("pdftoppm", ["-v"]));

type SessionStore = Awaited<ReturnType<typeof createSqliteSessionStore>>;
type Capture = Awaited<ReturnType<typeof startCaptureServer>>;

// 清理挂在 afterEach 上：用例超时后 try/finally 不会执行，临时目录、capture 服务和 sqlite 句柄会残留。
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups.length = 0;
});

// 共享附件输入：超过上限的 long.pdf 在前，恰好达到上限的 short.pdf 在后。
const ATTACHMENTS = [
  { type: "pdf" as const, path: "long.pdf" },
  { type: "pdf" as const, path: "short.pdf" },
];

// 这条用例用确定性的页数端口，不依赖本机 Poppler。它守住装配层：执行 turn 时必须把
// PdfDocumentPort 交给附件解析，否则页数永远未知，上限会静默失效。
describe("PDF attachment page limit through a real runtime", () => {
  it("keeps runtime wiring, the outgoing request and cold resume on the same page counts", async () => {
    const root = await mkdtemp(join(tmpdir(), "zcode-pdf-page-limit-e2e-"));
    const longPath = join(root, "long.pdf");
    const shortPath = join(root, "short.pdf");
    const longPdf = "%PDF-1.7\nfixture long document";
    const shortPdf = "%PDF-1.7\nfixture short document";
    const sessionId = createSessionId("pdf-page-limit-e2e");
    const capture = await startCaptureServer();
    const pdfDocumentPort: PdfDocumentPort = {
      async getPageCount({ filePath }) {
        if (filePath === longPath) return LONG_PDF_PAGES;
        return filePath === shortPath ? SHORT_PDF_PAGES : undefined;
      },
      async renderPages() {
        throw new Error("page rendering is not part of this case");
      },
    };
    let liveStore: SessionStore | undefined;
    let liveStoreClosed = false;
    let resumedStore: SessionStore | undefined;
    let liveRuntime: AgentRuntime | undefined;
    let resumedRuntime: AgentRuntime | undefined;
    cleanups.push(async () => {
      liveRuntime?.beginShutdown();
      resumedRuntime?.beginShutdown();
      if (!liveStoreClosed) liveStore?.close();
      resumedStore?.close();
      await closeServer(capture.server);
      await rm(root, { recursive: true, force: true });
    });

    await Promise.all([writeFile(longPath, longPdf), writeFile(shortPath, shortPdf)]);
    liveStore = await createSqliteSessionStore({ dbPath: join(root, "session.sqlite") });
    liveRuntime = createRuntime({ capture, pdfDocumentPort, root, sessionId, store: liveStore });
    await liveRuntime.executeTurn("Summarize both reports.", ATTACHMENTS);

    expect(capture.bodies).toHaveLength(1);
    // 超过上限的 long.pdf 只留下含路径的引用文字，没有单独的路径行；
    // 恰好达到上限的 short.pdf 整份发送，路径行照旧。
    const live = capture.bodies[0]!;
    expect(referencesIn(live)).toEqual([referenceText(longPath, LONG_PDF_PAGES, longPdf)]);
    expect(pathLinesIn(live)).toEqual([`[PDF: source: ${shortPath}]`]);
    expect(carriesPdf(live, longPdf)).toBe(false);
    expect(carriesPdf(live, shortPdf)).toBe(true);

    liveRuntime.beginShutdown();
    liveStore.close();
    liveStoreClosed = true;
    resumedStore = await createSqliteSessionStore({ dbPath: join(root, "session.sqlite") });
    resumedRuntime = createRuntime({
      capture,
      pdfDocumentPort,
      root,
      sessionId,
      store: resumedStore,
    });
    await resumedRuntime.resumeFromStore();
    await resumedRuntime.executeTurn("Continue after cold resume.");

    expect(capture.bodies).toHaveLength(2);
    // 页数随 FilePart 持久化：冷恢复后不再取页数，引用文字只差路径，路径改用 artifact 派生路径。
    const resumed = capture.bodies[1]!;
    const [resumedReference] = referencesIn(resumed);
    expect(referencesIn(resumed)).toHaveLength(1);
    expect(resumedReference!.startsWith(`PDF file: ${join(root, "pdf-cache")}`)).toBe(true);
    expect(resumedReference!.endsWith(referenceSuffix(LONG_PDF_PAGES, longPdf))).toBe(true);
    expect(carriesPdf(resumed, longPdf)).toBe(false);
    expect(carriesPdf(resumed, shortPdf)).toBe(true);
    expect(pathLinesIn(resumed)).toHaveLength(1);
    expect(pathLinesIn(resumed)[0]!.startsWith(`[PDF: source: ${join(root, "pdf-cache")}`)).toBe(
      true,
    );
  }, 30_000);
});

// 下面三条走首轮 executeTurn 之外的入口或形态：steering 的附件解析是另一个调用点，上传形态
// 没有本地路径，页数未知时不该套用上限。
describe("PDF attachment page limit for other attachment entry points", () => {
  it("counts pages for the PDF carried by an input steered during an active turn", async () => {
    const root = await mkdtemp(join(tmpdir(), "zcode-pdf-page-limit-steer-e2e-"));
    const longPath = join(root, "long.pdf");
    const longPdf = "%PDF-1.7\nfixture steered document";
    const steerPrompt = "STEER_PDF_PAGE_LIMIT";
    const sessionId = createSessionId("pdf-page-limit-steer-e2e");
    const capture = await startCaptureServer({ args: {}, name: "SteerWithPdf" });
    const countedPaths: string[] = [];
    const pdfDocumentPort: PdfDocumentPort = {
      async getPageCount({ filePath }) {
        countedPaths.push(filePath);
        return filePath === longPath ? LONG_PDF_PAGES : undefined;
      },
      async renderPages() {
        throw new Error("page rendering is not part of this case");
      },
    };
    let runtime: AgentRuntime | undefined;
    let store: SessionStore | undefined;
    let steerResult: Awaited<ReturnType<AgentRuntime["steerTurn"]>> | undefined;
    cleanups.push(async () => {
      runtime?.beginShutdown();
      store?.close();
      await closeServer(capture.server);
      await rm(root, { recursive: true, force: true });
    });

    await writeFile(longPath, longPdf);
    store = await createSqliteSessionStore({ dbPath: join(root, "session.sqlite") });
    const registry = createToolRegistry();
    // 工具在 turn 进行中执行，这时 steer 进来的输入由 steering 的附件解析处理。
    registry.register({
      inputSchema: {},
      metadata: {
        concurrentSafe: true,
        destructive: false,
        name: "SteerWithPdf",
        needsApproval: false,
        readOnly: true,
        riskLevel: "low",
        sideEffectScope: "none",
      },
      handler: async () => {
        // 结果留到 turn 结束后断言：断言写在 handler 里会被吞成工具错误，失败信息不直接。
        steerResult = await runtime!.steerTurn({
          attachments: [{ type: "pdf", path: longPath }],
          delivery: "guide",
          input: steerPrompt,
        });
        return "steered";
      },
    });
    runtime = createRuntime({
      capture,
      pdfDocumentPort,
      root,
      sessionId,
      store,
      toolRegistry: registry,
    });
    await runtime.executeTurn("Start, then follow the steer.");

    expect(steerResult?.kind).toBe("queued");
    // 页数端口必须到达 steering 的附件解析；漏传时这里一次都不会被问到。
    expect(countedPaths).toEqual([longPath]);
    expect(capture.bodies).toHaveLength(2);
    const steered = capture.bodies[1]!;
    expect(textsOf(steered)).toContain(steerPrompt);
    expect(referencesIn(steered)).toEqual([referenceText(longPath, LONG_PDF_PAGES, longPdf)]);
    expect(carriesPdf(steered, longPdf)).toBe(false);
  }, 30_000);

  it("counts pages for an uploaded PDF from its artifact and keeps cold resume consistent", async () => {
    const root = await mkdtemp(join(tmpdir(), "zcode-pdf-page-limit-upload-e2e-"));
    const uploadName = "upload.pdf";
    const uploadPdf = "%PDF-1.7\nfixture uploaded document";
    const sessionId = createSessionId("pdf-page-limit-upload-e2e");
    const capture = await startCaptureServer();
    const countedPaths: string[] = [];
    const pdfDocumentPort: PdfDocumentPort = {
      async getPageCount({ filePath }) {
        countedPaths.push(filePath);
        return filePath.includes("pdf-cache") ? LONG_PDF_PAGES : undefined;
      },
      async renderPages() {
        throw new Error("page rendering is not part of this case");
      },
    };
    let liveStore: SessionStore | undefined;
    let liveStoreClosed = false;
    let resumedStore: SessionStore | undefined;
    let liveRuntime: AgentRuntime | undefined;
    let resumedRuntime: AgentRuntime | undefined;
    cleanups.push(async () => {
      liveRuntime?.beginShutdown();
      resumedRuntime?.beginShutdown();
      if (!liveStoreClosed) liveStore?.close();
      resumedStore?.close();
      await closeServer(capture.server);
      await rm(root, { recursive: true, force: true });
    });

    liveStore = await createSqliteSessionStore({ dbPath: join(root, "session.sqlite") });
    liveRuntime = createRuntime({
      capture,
      pdfDocumentPort,
      root,
      sessionId,
      store: liveStore,
    });
    await liveRuntime.executeTurn("Summarize the upload.", [
      {
        content: `data:application/pdf;base64,${pdfPayloadOf(uploadPdf)}`,
        filename: uploadName,
        type: "pdf",
      },
    ]);

    // 上传形态没有本地路径，页数从 artifact 物化出的派生路径取。
    expect(countedPaths).toHaveLength(1);
    expect(countedPaths[0]).toContain("pdf-cache");
    const live = capture.bodies[0]!;
    const [liveReference] = referencesIn(live);
    expect(liveReference!.startsWith(`PDF file: ${join(root, "pdf-cache")}`)).toBe(true);
    expect(liveReference!.endsWith(referenceSuffix(LONG_PDF_PAGES, uploadPdf))).toBe(true);
    expect(carriesPdf(live, uploadPdf)).toBe(false);
    expect(pathLinesIn(live)).toEqual([]);

    liveRuntime.beginShutdown();
    liveStore.close();
    liveStoreClosed = true;
    resumedStore = await createSqliteSessionStore({ dbPath: join(root, "session.sqlite") });
    resumedRuntime = createRuntime({
      capture,
      pdfDocumentPort,
      root,
      sessionId,
      store: resumedStore,
    });
    await resumedRuntime.resumeFromStore();
    await resumedRuntime.executeTurn("Continue after cold resume.");

    // 页数随 FilePart 持久化：冷恢复后不再取页数，请求与热态相同。
    expect(countedPaths).toHaveLength(1);
    const resumed = capture.bodies[1]!;
    expect(referencesIn(resumed)).toEqual([liveReference]);
    expect(carriesPdf(resumed, uploadPdf)).toBe(false);
  }, 30_000);

  it("sends a PDF whole when its page count is unknown", async () => {
    const root = await mkdtemp(join(tmpdir(), "zcode-pdf-page-limit-unknown-e2e-"));
    const unknownPath = join(root, "unknown.pdf");
    const unknownPdf = "%PDF-1.7\nfixture document of unknown length";
    const sessionId = createSessionId("pdf-page-limit-unknown-e2e");
    const capture = await startCaptureServer();
    const pdfDocumentPort: PdfDocumentPort = {
      async getPageCount() {
        return undefined;
      },
      async renderPages() {
        throw new Error("page rendering is not part of this case");
      },
    };
    let runtime: AgentRuntime | undefined;
    let store: SessionStore | undefined;
    cleanups.push(async () => {
      runtime?.beginShutdown();
      store?.close();
      await closeServer(capture.server);
      await rm(root, { recursive: true, force: true });
    });

    await writeFile(unknownPath, unknownPdf);
    store = await createSqliteSessionStore({ dbPath: join(root, "session.sqlite") });
    runtime = createRuntime({ capture, pdfDocumentPort, root, sessionId, store });
    await runtime.executeTurn("Summarize.", [{ path: unknownPath, type: "pdf" }]);

    expect(capture.bodies).toHaveLength(1);
    const sent = capture.bodies[0]!;
    expect(referencesIn(sent)).toEqual([]);
    expect(carriesPdf(sent, unknownPdf)).toBe(true);
    expect(pathLinesIn(sent)).toEqual([`[PDF: source: ${unknownPath}]`]);
  }, 30_000);

  // 修复原因：附件是不是 PDF 由发送方声明的类型决定，Read 却只对 .pdf 后缀进 PDF 分支。路径不以
  // .pdf 结尾的 PDF 换成引用文字后，模型照文字调用 Read 读不到任何页面，而换之前它至少能整份读到。
  it("sends a PDF whole while its path does not end in .pdf, and references it after cold resume", async () => {
    const root = await mkdtemp(join(tmpdir(), "zcode-pdf-page-limit-renamed-e2e-"));
    const renamedPath = join(root, "report.bin");
    const renamedPdf = "%PDF-1.7\nfixture document under a non-pdf name";
    const sessionId = createSessionId("pdf-page-limit-renamed-e2e");
    const capture = await startCaptureServer();
    const pdfDocumentPort: PdfDocumentPort = {
      async getPageCount() {
        return LONG_PDF_PAGES;
      },
      async renderPages() {
        throw new Error("page rendering is not part of this case");
      },
    };
    let liveStore: SessionStore | undefined;
    let liveStoreClosed = false;
    let resumedStore: SessionStore | undefined;
    let liveRuntime: AgentRuntime | undefined;
    let resumedRuntime: AgentRuntime | undefined;
    cleanups.push(async () => {
      liveRuntime?.beginShutdown();
      resumedRuntime?.beginShutdown();
      if (!liveStoreClosed) liveStore?.close();
      resumedStore?.close();
      await closeServer(capture.server);
      await rm(root, { recursive: true, force: true });
    });

    await writeFile(renamedPath, renamedPdf);
    liveStore = await createSqliteSessionStore({ dbPath: join(root, "session.sqlite") });
    liveRuntime = createRuntime({ capture, pdfDocumentPort, root, sessionId, store: liveStore });
    await liveRuntime.executeTurn("Summarize.", [{ path: renamedPath, type: "pdf" }]);

    // 同一进程里引用文字只能写原始路径，Read 读不回：整份发送，保留路径行，不生成引用文字。
    expect(capture.bodies).toHaveLength(1);
    const live = capture.bodies[0]!;
    expect(referencesIn(live)).toEqual([]);
    expect(carriesPdf(live, renamedPdf)).toBe(true);
    expect(pathLinesIn(live)).toEqual([`[PDF: source: ${renamedPath}]`]);

    liveRuntime.beginShutdown();
    liveStore.close();
    liveStoreClosed = true;
    resumedStore = await createSqliteSessionStore({ dbPath: join(root, "session.sqlite") });
    resumedRuntime = createRuntime({
      capture,
      pdfDocumentPort,
      root,
      sessionId,
      store: resumedStore,
    });
    await resumedRuntime.resumeFromStore();
    await resumedRuntime.executeTurn("Continue after cold resume.");

    // 冷恢复后路径投影给出以 .pdf 结尾的 artifact 派生路径，Read 读得回，这时才换成引用文字。
    expect(capture.bodies).toHaveLength(2);
    const resumed = capture.bodies[1]!;
    const [resumedReference] = referencesIn(resumed);
    expect(referencesIn(resumed)).toHaveLength(1);
    const resumedPath = resumedReference!.slice(
      "PDF file: ".length,
      resumedReference!.indexOf(` (${LONG_PDF_PAGES} pages, `),
    );
    expect(resumedPath.startsWith(join(root, "pdf-cache"))).toBe(true);
    expect(resumedPath.toLowerCase().endsWith(".pdf")).toBe(true);
    expect(resumedReference!.endsWith(referenceSuffix(LONG_PDF_PAGES, renamedPdf))).toBe(true);
    expect(carriesPdf(resumed, renamedPdf)).toBe(false);
    expect(pathLinesIn(resumed)).toEqual([]);
  }, 30_000);
});

describe.skipIf(!popplerAvailable)("PDF attachment page limit with Poppler", () => {
  it("counts pages with pdfinfo and returns the referenced pages to Read as images", async () => {
    const root = await mkdtemp(join(tmpdir(), "zcode-pdf-page-limit-poppler-e2e-"));
    const longPath = join(root, "long.pdf");
    const shortPath = join(root, "short.pdf");
    const sessionId = createSessionId("pdf-page-limit-poppler-e2e");
    // 模型照引用文字调用 Read 的 pages 参数。
    const capture = await startCaptureServer({
      args: { file_path: longPath, pages: "1-2" },
      name: "Read",
    });
    const executionPort = createNodeExecutionAdapter({
      outputRootDir: join(root, "exec-output"),
      processEnv: process.env,
    });
    let store: SessionStore | undefined;
    let runtime: AgentRuntime | undefined;
    cleanups.push(async () => {
      runtime?.beginShutdown();
      store?.close();
      await executionPort.close?.();
      await closeServer(capture.server);
      await rm(root, { recursive: true, force: true });
    });

    const longPdf = buildPdf(LONG_PDF_PAGES);
    const shortPdf = buildPdf(SHORT_PDF_PAGES);
    await Promise.all([writeFile(longPath, longPdf), writeFile(shortPath, shortPdf)]);
    store = await createSqliteSessionStore({ dbPath: join(root, "session.sqlite") });
    runtime = createRuntime({
      capture,
      pdfDocumentPort: createPopplerPdfDocumentAdapter({ executionPort }),
      root,
      sessionId,
      store,
    });
    await runtime.executeTurn("Summarize both reports.", ATTACHMENTS);

    expect(capture.bodies).toHaveLength(2);
    const first = capture.bodies[0]!;
    expect(referencesIn(first)).toEqual([referenceText(longPath, LONG_PDF_PAGES, longPdf)]);
    expect(pathLinesIn(first)).toEqual([`[PDF: source: ${shortPath}]`]);
    expect(carriesPdf(first, longPdf)).toBe(false);
    expect(carriesPdf(first, shortPdf)).toBe(true);

    // 引用文字指向的文件能被 Read 的 pages 分支真实渲染，页面图片进入下一次请求。
    const second = capture.bodies[1]!;
    expect(
      textsOf(second).some((text) => text.includes("PDF pages extracted: 2 page(s) from")),
    ).toBe(true);
    expect(JSON.stringify(second).match(/"type":"image_url"/gu)).toHaveLength(2);
  }, 30_000);
});

function createRuntime(input: {
  capture: Capture;
  pdfDocumentPort: PdfDocumentPort;
  root: string;
  sessionId: ReturnType<typeof createSessionId>;
  store: SessionStore;
  toolRegistry?: ReturnType<typeof createToolRegistry>;
}): AgentRuntime {
  return new AgentRuntime(
    input.sessionId,
    {
      mode: "yolo",
      modelSelection: { ...CHAT_MODEL, options: { reasoningLevel: "disabled" } },
      modelStreaming: "off",
      workingDirectory: input.root,
    },
    {
      artifactStore: createNodeToolArtifactStore({
        imageCacheRootDir: join(input.root, "image-cache"),
        pdfCacheRootDir: join(input.root, "pdf-cache"),
        rootDir: join(input.root, "artifacts"),
        videoCacheRootDir: join(input.root, "video-cache"),
      }),
      eventStore: createInMemorySessionEventStore(),
      fileSystemPort: createNodeFileSystemAdapter(),
      imageProcessorPort: createJimpImageProcessorAdapter(),
      modelFactory: createPdfProviderFixture(input.capture.baseURL, CHAT_MODEL.providerId, [
        { modelId: CHAT_MODEL.modelId, supportsPdf: true },
      ]).modelFactory,
      pdfDocumentPort: input.pdfDocumentPort,
      sessionStore: input.store,
      ...(input.toolRegistry ? { toolRegistry: input.toolRegistry } : {}),
    },
  );
}

// 首次请求带 `firstToolCall` 时回这个工具调用，其余请求回 "done"。
async function startCaptureServer(firstToolCall?: {
  args: Record<string, unknown>;
  name: string;
}): Promise<{ baseURL: string; bodies: Record<string, unknown>[]; server: Server }> {
  const bodies: Record<string, unknown>[] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk.toString();
    bodies.push(JSON.parse(body) as Record<string, unknown>);
    const toolCall = bodies.length === 1 ? firstToolCall : undefined;
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        choices: [
          {
            finish_reason: toolCall ? "tool_calls" : "stop",
            index: 0,
            message: toolCall
              ? {
                  content: null,
                  role: "assistant",
                  tool_calls: [
                    {
                      function: {
                        arguments: JSON.stringify(toolCall.args),
                        name: toolCall.name,
                      },
                      id: `tool-call-${toolCall.name}`,
                      type: "function",
                    },
                  ],
                }
              : { content: "done", role: "assistant" },
          },
        ],
        created: 0,
        id: `chatcmpl-pdf-page-limit-${bodies.length}`,
        model: String(CHAT_MODEL.modelId),
        object: "chat.completion",
        usage: { completion_tokens: 1, prompt_tokens: 1, total_tokens: 2 },
      }),
    );
  });
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once("error", onError);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", onError);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("capture server has no port");
  return { baseURL: `http://127.0.0.1:${address.port}`, bodies, server };
}

function pdfPayloadOf(pdf: string): string {
  return Buffer.from(pdf).toString("base64");
}

// 超限 PDF 的引用文字：`PDF file: <path>` 加上逐字固定的后半段，页数和文件大小写在括号里。
function referenceText(path: string, pageCount: number, pdf: string): string {
  return `PDF file: ${path}` + referenceSuffix(pageCount, pdf);
}

function referenceSuffix(pageCount: number, pdf: string): string {
  return ` (${pageCount} pages, ${formatPdfReferenceSize(Buffer.byteLength(pdf))}). This PDF is too large to read all at once. You MUST use the Read tool with the pages parameter to read specific page ranges (e.g., pages: "1-5"). Do NOT call Read without the pages parameter or it will fail. Start by reading the first few pages to understand the structure, then read more as needed. Maximum 20 pages per request.`;
}

// 请求体里的全部字符串。路径按原样取出来比较，不经过 JSON 转义，Windows 的反斜杠也一致。
function textsOf(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(textsOf);
  if (!value || typeof value !== "object") return [];
  return Object.values(value).flatMap(textsOf);
}

function referencesIn(body: Record<string, unknown>): string[] {
  return textsOf(body).filter((text) => text.startsWith("PDF file: "));
}

function pathLinesIn(body: Record<string, unknown>): string[] {
  return textsOf(body).filter((text) => /^\[(?:PDF|Image|Video): source: /u.test(text));
}

function carriesPdf(body: Record<string, unknown>, pdf: string): boolean {
  return textsOf(body).some((text) => text.includes(pdfPayloadOf(pdf)));
}

async function commandSucceeds(command: string, args: string[]): Promise<boolean> {
  return await new Promise((resolve) => {
    execFile(command, args, { timeout: 5_000 }, (error) => resolve(error === null));
  });
}

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
    server.closeAllConnections();
  });
}

// 带正确 xref 的空白多页 PDF：pdfinfo 读得出页数，pdftoppm 渲染得出页面。
function buildPdf(pageCount: number): string {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${Array.from({ length: pageCount }, (_, index) => `${3 + index} 0 R`).join(" ")}] /Count ${pageCount} >>`,
    ...Array.from(
      { length: pageCount },
      () => "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 240 160] >>",
    ),
  ];
  let source = "%PDF-1.4\n";
  const offsets = [0];
  for (const [index, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(source, "ascii"));
    source += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xrefOffset = Buffer.byteLength(source, "ascii");
  source += `xref\n0 ${objects.length + 1}\n`;
  source += "0000000000 65535 f \n";
  source += offsets
    .slice(1)
    .map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`)
    .join("");
  source += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\n`;
  source += `startxref\n${xrefOffset}\n%%EOF\n`;
  return source;
}
