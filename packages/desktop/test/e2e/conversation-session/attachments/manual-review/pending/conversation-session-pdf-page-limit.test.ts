import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { clearAppData, DEFAULT_WORKSPACE } from "#e2e/helpers/desktop-app";
import { restartWithSeededOpenAIProviders } from "#e2e/helpers/custom-openai-provider";
import { reloadElectronSessionSafely } from "#e2e/helpers/e2e-electron-reload";
import { startConversationModelProviderReplayServer } from "#e2e/helpers/model-provider-replay";
import {
  buildPdfPageLimitFixturePdf,
  PDF_PAGE_LIMIT_FIXTURES,
} from "#e2e/helpers/pdf-page-limit-fixture";
import {
  selectUpstreamProviderModelById,
  waitForUpstreamModelSelected,
} from "#e2e/helpers/upstream-provider";
import {
  assertUpstreamRequestCapture,
  waitForUpstreamNetworkCapture,
} from "#e2e/helpers/upstream-capture";
import {
  clickV4Send,
  getV4ComposerAttachments,
  pickV4ComposerFiles,
  prepareV4ConversationE2E,
  selectV4TaskById,
  sendV4Prompt,
  setV4ComposerText,
  waitForV4AssistantMessageContaining,
  waitForV4Pane,
  waitForV4RowAttachments,
  waitForV4TimelineContaining,
} from "#e2e/helpers/v4-conversation";

const CASE_NAME = "conversation-session-pdf-page-limit";
const PDF_MODEL = "e2e-pdf-page-limit-model";
const PDF_PROVIDER_NAME = "PDF Page Limit E2E";
// 两个模型都用固定 id，回放 fixture 的匹配条件不依赖运行环境的模型配置。
const TEXT_ONLY_MODEL = "e2e-pdf-page-limit-text-only-model";
const TEXT_ONLY_PROVIDER_NAME = "PDF Page Limit Text Only E2E";
const FIRST = "E2E_PDF_PAGE_LIMIT_FIRST";
const FIRST_REPLY = "E2E_PDF_PAGE_LIMIT_FIRST_OK";
const COLD = "E2E_PDF_PAGE_LIMIT_COLD";
const COLD_REPLY = "E2E_PDF_PAGE_LIMIT_COLD_OK";
const TEXT_ONLY = "E2E_PDF_PAGE_LIMIT_TEXT_ONLY";
const TEXT_ONLY_REPLY = "E2E_PDF_PAGE_LIMIT_TEXT_ONLY_OK";
const [LONG, SHORT] = PDF_PAGE_LIMIT_FIXTURES;
const LONG_FILENAME = LONG.name;
const SHORT_FILENAME = SHORT.name;
const PDF_REFERENCE_PREFIX = "PDF file: ";
// 路径后面的括号内容从这串开始。取引用文字里的路径时按它定位，不用 " ("：
// 引用文字后面还有一处 " (e.g., pages"，路径本身也可能带括号。
const REFERENCE_DETAILS = ` (${LONG.pageCount} pages, `;
// 引用文字的后半段逐字固定；前半段是 `PDF file: <path> (<N> pages, <size>).`。
const PDF_REFERENCE_TAIL =
  'This PDF is too large to read all at once. You MUST use the Read tool with the pages parameter to read specific page ranges (e.g., pages: "1-5"). Do NOT call Read without the pages parameter or it will fail. Start by reading the first few pages to understand the structure, then read more as needed. Maximum 20 pages per request.';
const PDF_OMITTED_TEXT =
  "Media omitted from provider request because the selected model does not support PDF input.";
const PDF_DATA_URL_PREFIX = "data:application/pdf;base64,";
const PDF_SOURCE_PREFIX = "[PDF: source: ";
const CASE_ROOT = join(DEFAULT_WORKSPACE, ".zcode-e2e", CASE_NAME);

// 真实的 12 页和 10 页 PDF：Agent 可能用宿主系统的 pdfinfo 取页数，也可能用用例注入的 pdfinfo
// 夹具，两者对同一文件必须给出同一个页数（见 helpers/pdf-page-limit-fixture.ts）。
const LONG_PDF = buildPdfPageLimitFixturePdf(LONG.pageCount);
const SHORT_PDF = buildPdfPageLimitFixturePdf(SHORT.pageCount);
const LONG_PDF_DATA_URL = `${PDF_DATA_URL_PREFIX}${Buffer.from(LONG_PDF).toString("base64")}`;
const SHORT_PDF_DATA_URL = `${PDF_DATA_URL_PREFIX}${Buffer.from(SHORT_PDF).toString("base64")}`;

let modelProviderReplayServer: Awaited<
  ReturnType<typeof startConversationModelProviderReplayServer>
> | null = null;

describe("Composer PDF 附件页数上限 E2E", () => {
  before(async () => {
    modelProviderReplayServer = await startConversationModelProviderReplayServer(CASE_NAME);
  });

  afterEach(async function () {
    if (this.currentTest?.state !== "failed") return;
    const artifacts = process.env.ZCODE_E2E_ARTIFACT_DIR ?? join(process.cwd(), ".e2e-artifacts");
    await browser.saveScreenshot(join(artifacts, "pdf-page-limit-failure.png"));
    console.info(
      "PDF07 failure UI",
      await browser.execute(() => document.body.innerText.slice(-5000)),
    );
  });

  after(async () => {
    await browser.electron.restoreAllMocks();
    await rm(CASE_ROOT, { force: true, recursive: true });
    await clearAppData();
    await modelProviderReplayServer?.stop();
    modelProviderReplayServer = null;
  });

  it("PDF07: 超过 10 页的 PDF 只发页数说明和路径，恰好 10 页整份发送，冷恢复后一致，text-only 用能力省略", async () => {
    await prepareV4ConversationE2E({ skipProvider: true });
    const longPath = join(CASE_ROOT, LONG_FILENAME);
    const shortPath = join(CASE_ROOT, SHORT_FILENAME);
    await mkdir(CASE_ROOT, { recursive: true });
    await Promise.all([writeFile(longPath, LONG_PDF), writeFile(shortPath, SHORT_PDF)]);

    const [pdfProvider, textOnlyProvider] = await restartWithSeededOpenAIProviders([
      {
        inputModalities: ["text", "image", "pdf"],
        modelId: PDF_MODEL,
        providerId: "e2e-pdf-page-limit",
        providerName: PDF_PROVIDER_NAME,
      },
      {
        inputModalities: ["text"],
        modelId: TEXT_ONLY_MODEL,
        providerId: "e2e-pdf-page-limit-text-only",
        providerName: TEXT_ONLY_PROVIDER_NAME,
      },
    ]);
    if (!pdfProvider || !textOnlyProvider) {
      throw new Error("PDF07 没有完成隔离 provider seed");
    }
    await prepareV4ConversationE2E({ skipProvider: true });
    await selectProviderModel(pdfProvider.id, pdfProvider.name, PDF_MODEL);

    await pickV4ComposerFiles([longPath, shortPath]);
    await waitForReadyPdfAttachments();
    const firstPrompt = `${FIRST}: summarize both reports.`;
    await setV4ComposerText(firstPrompt);
    await clickV4Send();

    const firstRecord = await waitForUpstreamNetworkCapture(FIRST);
    assertUpstreamRequestCapture(firstRecord, { expectedText: firstPrompt, model: PDF_MODEL });
    const firstReference = assertPageLimitedProjection(
      firstRecord.requestJson,
      longPath,
      shortPath,
    );
    await waitForV4AssistantMessageContaining(FIRST_REPLY, 60_000);
    const first = await waitForV4Pane(
      (snapshot) =>
        Boolean(snapshot.sessionId && snapshot.sessionId !== "draft") && !snapshot.canStop,
      "PDF07 首轮没有完成",
      60_000,
    );
    expect(await waitForV4RowAttachments(60000, [LONG_FILENAME])).toContain(LONG_FILENAME);

    // 页数随附件持久化。冷重启后不再取页数：若页数没有还原，12 页那份会被整份发送。
    await reloadElectronSessionSafely(browser);
    await selectV4TaskById(first.sessionId!);
    await waitForV4TimelineContaining(FIRST);
    const coldPrompt = `${COLD}: continue with both reports.`;
    await sendV4Prompt(coldPrompt);

    const coldRecord = await waitForUpstreamNetworkCapture(COLD);
    assertUpstreamRequestCapture(coldRecord, { expectedText: coldPrompt, model: PDF_MODEL });
    assertColdResumedProjection(coldRecord.requestJson, firstReference);
    await waitForV4AssistantMessageContaining(COLD_REPLY, 60_000);
    await waitForV4Pane(
      (snapshot) => !snapshot.canStop && snapshot.timelineText.includes(COLD_REPLY),
      "PDF07 冷恢复续聊没有完成",
      60_000,
    );

    await selectProviderModel(textOnlyProvider.id, textOnlyProvider.name, TEXT_ONLY_MODEL);
    const textOnlyPrompt = `${TEXT_ONLY}: list the attached reports.`;
    await sendV4Prompt(textOnlyPrompt);

    const textOnlyRecord = await waitForUpstreamNetworkCapture(TEXT_ONLY);
    assertUpstreamRequestCapture(textOnlyRecord, {
      expectedText: textOnlyPrompt,
      model: TEXT_ONLY_MODEL,
    });
    assertTextOnlyProjection(textOnlyRecord.requestJson);
    await waitForV4AssistantMessageContaining(TEXT_ONLY_REPLY, 60_000);
    await waitForV4Pane(
      (snapshot) => !snapshot.canStop && snapshot.timelineText.includes(TEXT_ONLY_REPLY),
      "PDF07 text-only 续聊没有完成",
      60_000,
    );
  }).timeout(300_000);
});

async function selectProviderModel(providerId: string, providerName: string, modelId: string) {
  await selectUpstreamProviderModelById(modelId, {
    includePlainModelFallback: false,
    providerId,
    providerName,
  });
  await waitForUpstreamModelSelected(modelId, {
    includePlainModelFallback: false,
    providerId,
  });
}

async function waitForReadyPdfAttachments() {
  await browser.waitUntil(
    async () => {
      const attachments = await getV4ComposerAttachments();
      return (
        attachments.length === 2 &&
        attachments.every((attachment) => attachment.kind === "pdf") &&
        attachments.every((attachment) => attachment.uploadStatus === "ready")
      );
    },
    { timeout: 30_000, timeoutMsg: "PDF07 两份 PDF 附件未全部 ready" },
  );
}

// 首发：12 页那份在原位置换成含路径的引用文字，没有单独的路径行；10 页那份整份发送，保留路径行。
// 返回引用文字，供冷恢复后比较。
function assertPageLimitedProjection(
  requestJson: unknown,
  longPath: string,
  shortPath: string,
): string {
  const blocks = findUserContentBlocks(requestJson, FIRST);
  expect(pdfRelatedKinds(blocks)).toEqual(["pdf-reference", "pdf-whole", "pdf-path"]);
  const [reference] = pdfReferenceTexts(blocks);
  expect(reference?.startsWith(`${PDF_REFERENCE_PREFIX}${longPath}${REFERENCE_DETAILS}`)).toBe(
    true,
  );
  expect(reference?.endsWith(`. ${PDF_REFERENCE_TAIL}`)).toBe(true);
  expect(containsText(blocks, SHORT_PDF_DATA_URL)).toBe(true);
  // 整个请求里都不能出现超过上限那份 PDF 的数据，也不能多出它的路径行。
  expect(containsText(requestJson, LONG_PDF_DATA_URL)).toBe(false);
  expect(pathLineCount(requestJson, longPath)).toBe(0);
  expect(pathLineCount(requestJson, shortPath)).toBe(1);
  return reference!;
}

function assertColdResumedProjection(requestJson: unknown, firstReference: string) {
  const blocks = findUserContentBlocks(requestJson, FIRST);
  expect(pdfRelatedKinds(blocks)).toEqual(["pdf-reference", "pdf-whole", "pdf-path"]);
  const [reference] = pdfReferenceTexts(blocks);
  expect(reference?.endsWith(`. ${PDF_REFERENCE_TAIL}`)).toBe(true);
  // 冷恢复后引用文字只差路径：页数、文件大小和后半段与首轮逐字相同。
  expect(reference!.slice(reference!.indexOf(REFERENCE_DETAILS))).toBe(
    firstReference.slice(firstReference.indexOf(REFERENCE_DETAILS)),
  );
  expect(containsText(blocks, SHORT_PDF_DATA_URL)).toBe(true);
  expect(containsText(requestJson, LONG_PDF_DATA_URL)).toBe(false);
  // 冷恢复后可读取的路径来自 artifact 派生的 pdf-cache，不再是首轮的本地文件：
  // 引用文字里的路径和剩下那条路径行都是这样。
  const referencePath = reference!.slice(
    PDF_REFERENCE_PREFIX.length,
    reference!.indexOf(REFERENCE_DETAILS),
  );
  const pathTexts = readPdfPathTexts(blocks);
  expect(pathTexts).toHaveLength(1);
  for (const path of [referencePath, ...pathTexts]) {
    expect(path.replaceAll("\\", "/")).toContain("/pdf-cache/");
  }
}

// 能力省略优先于页数上限：模型读不了 PDF 时只留既有的省略文本和路径行，不提示它去读页。
function assertTextOnlyProjection(requestJson: unknown) {
  const blocks = findUserContentBlocks(requestJson, FIRST);
  expect(pdfRelatedKinds(blocks)).toEqual(["pdf-omitted", "pdf-omitted", "pdf-path", "pdf-path"]);
  expect(containsText(blocks, PDF_OMITTED_TEXT)).toBe(true);
  expect(containsText(requestJson, PDF_REFERENCE_PREFIX)).toBe(false);
  expect(containsText(requestJson, "data:application/pdf")).toBe(false);
}

function pdfRelatedKinds(blocks: Record<string, unknown>[]): string[] {
  return blocks.map(classifyContentBlock).filter((kind) => kind !== "query");
}

function classifyContentBlock(block: Record<string, unknown>): string {
  const text = readBlockText(block);
  if (text?.startsWith(PDF_SOURCE_PREFIX) && text.endsWith("]")) return "pdf-path";
  if (text?.startsWith(PDF_REFERENCE_PREFIX)) return "pdf-reference";
  if (text?.includes(PDF_OMITTED_TEXT)) return "pdf-omitted";
  if (containsText(block, PDF_DATA_URL_PREFIX)) return "pdf-whole";
  return "query";
}

function pdfReferenceTexts(blocks: Record<string, unknown>[]): string[] {
  return blocks
    .map(readBlockText)
    .filter((text): text is string => text?.startsWith(PDF_REFERENCE_PREFIX) ?? false);
}

function readPdfPathTexts(blocks: Record<string, unknown>[]): string[] {
  return blocks
    .map(readBlockText)
    .filter((text): text is string => text?.startsWith(PDF_SOURCE_PREFIX) ?? false);
}

function pathLineCount(requestJson: unknown, path: string): number {
  const expectedText = `${PDF_SOURCE_PREFIX}${path}]`;
  return collectStrings(requestJson).filter((text) => text === expectedText).length;
}

// 取包含 marker 的 user message。SDK 可能把同轮的 reminder 合并进这条 message，
// 调用方只对与 PDF 有关的块断言顺序，不受这些 reminder 文本块影响。
function findUserContentBlocks(requestJson: unknown, marker: string): Record<string, unknown>[] {
  const request = readRecord(requestJson);
  const messages = readRecordArray(request.messages);
  const message = messages.find(
    (candidate) =>
      candidate.role === "user" &&
      Array.isArray(candidate.content) &&
      containsText(candidate.content, marker),
  );
  if (!message) throw new Error(`没有找到包含 ${marker} 的 provider-visible user message`);
  return readRecordArray(message.content);
}

function readBlockText(block: Record<string, unknown>): string | undefined {
  return typeof block.text === "string" ? block.text : undefined;
}

function readRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`期望 object，实际为 ${JSON.stringify(value)}`);
  }
  return value as Record<string, unknown>;
}

function readRecordArray(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw new Error(`期望 array，实际为 ${JSON.stringify(value)}`);
  return value.map(readRecord);
}

function containsText(value: unknown, expected: string): boolean {
  return collectStrings(value).some((text) => text.includes(expected));
}

function collectStrings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(collectStrings);
  if (!value || typeof value !== "object") return [];
  return Object.values(value).flatMap(collectStrings);
}
