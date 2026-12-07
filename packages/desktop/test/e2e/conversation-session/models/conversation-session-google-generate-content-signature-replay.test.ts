// P0-21：Google generateContent 工具循环回放 thought signature。
// 规格：docs/testing/desktop-local-model-provider-p0-e2e-cases.md P0-21；
// apps/zcode-cli/docs/design/v2/model/google-gemini-protocols.md §4、§7。
import { writeFile } from "node:fs/promises";
import { clearAppData, DEFAULT_WORKSPACE, waitForWorkspaceApp } from "#e2e/helpers/desktop-app";
import { waitForUpstreamNetworkCaptures } from "#e2e/helpers/upstream-capture";
import {
  E2E_REPLY_TOKEN,
  prepareV4ConversationE2E,
  sendV4Prompt,
  waitForV4AssistantMessageContaining,
  waitForV4ConversationState,
  waitForV4UserMessageContaining,
} from "#e2e/helpers/v4-conversation";
import {
  E2E_READONLY_TOOL_FILE_PATH,
  ensureReadonlyToolFixtureFile,
} from "#e2e/helpers/conversation-session-readonly-tool";
import { resolveE2EToolPath } from "#e2e/helpers/e2e-runtime-paths";
import { startConversationModelProviderReplayServer } from "#e2e/helpers/model-provider-replay";
import {
  asRecords,
  createGoogleProviderAndSelectModel,
  readNestedValue,
} from "#e2e/helpers/google-provider-e2e";

const CASE_NAME = "conversation-session-google-generate-content-signature-replay";
const MODEL_ID = "gemini-4-argon";
const SECOND_FILE_PATH = resolveE2EToolPath("shared", "google-signature-b.txt");
// 与 fixture 首轮响应一致：只有第一个 functionCall 带签名。
const SIG_TEXT = "E2E_GEMINI_SIG_TEXT_opaque";
const SIG_CALL = "E2E_GEMINI_SIG_CALL_opaque";
let replayServer: Awaited<ReturnType<typeof startConversationModelProviderReplayServer>> | null =
  null;

describe("会话区 Google generateContent 签名回放 E2E", () => {
  before(async () => {
    replayServer = await startConversationModelProviderReplayServer(CASE_NAME);
  });

  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
    await replayServer?.stop();
    replayServer = null;
  });

  it("P0-21: 并行工具调用后第二轮原样带回首轮 thoughtSignature", async function () {
    this.timeout(240000);
    await prepareV4ConversationE2E({ skipProvider: true });
    await waitForWorkspaceApp(DEFAULT_WORKSPACE, 30000);
    await ensureReadonlyToolFixtureFile();
    await writeFile(SECOND_FILE_PATH, "google-signature-file-b\n", "utf-8");

    const runId = Date.now();
    await createGoogleProviderAndSelectModel({
      apiFormat: "google-generative-ai",
      modelId: MODEL_ID,
      providerName: `Gemini generateContent E2E ${runId}`,
      thoughtLevel: "high",
    });

    const marker = `E2E_GOOGLE_GENERATE_SIGNATURE_${runId}`;
    await sendV4Prompt(
      `${marker}: Read ${E2E_READONLY_TOOL_FILE_PATH} and ${SECOND_FILE_PATH} in parallel, then reply with exactly "${E2E_REPLY_TOKEN}".`,
    );
    await waitForV4UserMessageContaining(marker);

    const [first, second] = await waitForUpstreamNetworkCaptures(marker, 2);
    // P0-21-B：协议路由与档位映射。
    expect(first!.path).toContain(`/models/${MODEL_ID}:streamGenerateContent`);
    expect(
      readNestedValue(first!.requestJson, ["generationConfig", "thinkingConfig", "thinkingLevel"]),
    ).toBe("high");
    expect(
      readNestedValue(first!.requestJson, ["generationConfig", "thinkingConfig", "thinkingBudget"]),
    ).toBeUndefined();

    // P0-21-C：第二轮的首轮 model 回复带回原始签名，第二个调用不带，也不用 SDK 占位值。
    const contents = asRecords(readNestedValue(second!.requestJson, ["contents"]));
    const modelParts = asRecords(contents.find((content) => content.role === "model")?.parts);
    const calls = modelParts.filter((part) => part.functionCall);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.thoughtSignature).toBe(SIG_CALL);
    expect(calls[1]!.thoughtSignature).toBeUndefined();
    expect(modelParts.find((part) => typeof part.text === "string")?.thoughtSignature).toBe(
      SIG_TEXT,
    );
    expect(JSON.stringify(second!.requestJson)).not.toContain("skip_thought_signature_validator");

    // P0-21-D：两个 functionResponse 与首轮 functionCall.id 配对。
    const responseIds = contents
      .flatMap((content) => asRecords(content.parts))
      .flatMap((part) =>
        part.functionResponse ? [readNestedValue(part, ["functionResponse", "id"])] : [],
      );
    expect(responseIds).toEqual(["e2e_google_call_a", "e2e_google_call_b"]);

    // P0-21-E：回复可见，链路收口。
    await waitForV4AssistantMessageContaining(E2E_REPLY_TOKEN);
    await waitForV4ConversationState(
      (snapshot) => snapshot.state === "idle" && snapshot.queueCount === 0,
      "Gemini generateContent 工具循环完成后没有回到 idle",
      90000,
    );
  });
});
