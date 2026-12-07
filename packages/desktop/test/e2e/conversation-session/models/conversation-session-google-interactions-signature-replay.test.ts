// P0-22：Google Interactions 无状态请求与 thought 签名回放。
// 规格：docs/testing/desktop-local-model-provider-p0-e2e-cases.md P0-22；
// apps/zcode-cli/docs/design/v2/model/google-gemini-protocols.md §2、§4。
import { TID_CHAT_REASONING_TRIGGER } from "@zcode/shared/test-ids";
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
import {
  expandAssistantHistoriesWithContent,
  expandVisibleSummaryGroups,
} from "#e2e/helpers/conversation-session-tool-diagnostics";
import { startConversationModelProviderReplayServer } from "#e2e/helpers/model-provider-replay";
import {
  asRecords,
  createGoogleProviderAndSelectModel,
  readNestedValue,
} from "#e2e/helpers/google-provider-e2e";

const CASE_NAME = "conversation-session-google-interactions-signature-replay";
const MODEL_ID = "gemini-4-neon";
// 最终轮 fixture 的 matcher 要求原始请求体含首轮 thought signature。
const FINAL_FIXTURE_ID = "google-interactions-final-main";
const THOUGHT_SUMMARY = "gemini-thought-summary-visible";
let replayServer: Awaited<ReturnType<typeof startConversationModelProviderReplayServer>> | null =
  null;

describe("会话区 Google Interactions 签名回放 E2E", () => {
  before(async () => {
    replayServer = await startConversationModelProviderReplayServer(CASE_NAME);
  });

  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
    await replayServer?.stop();
    replayServer = null;
  });

  it("P0-22: 请求强制 store=false，第二轮带回 thought signature", async function () {
    this.timeout(240000);
    await prepareV4ConversationE2E({ skipProvider: true });
    await waitForWorkspaceApp(DEFAULT_WORKSPACE, 30000);
    await ensureReadonlyToolFixtureFile();

    const runId = Date.now();
    await createGoogleProviderAndSelectModel({
      apiFormat: "google-interactions",
      modelId: MODEL_ID,
      providerName: `Gemini Interactions E2E ${runId}`,
      thoughtLevel: "xhigh",
    });

    const marker = `E2E_GOOGLE_INTERACTIONS_SIGNATURE_${runId}`;
    await sendV4Prompt(
      `${marker}: Read ${E2E_READONLY_TOOL_FILE_PATH}, then reply with exactly "${E2E_REPLY_TOKEN}".`,
    );
    await waitForV4UserMessageContaining(marker);

    const records = await waitForUpstreamNetworkCaptures(marker, 2);
    for (const record of records) {
      // P0-22-A：强制无状态。
      expect(record.path).toContain("/interactions");
      expect(readNestedValue(record.requestJson, ["model"])).toBe(MODEL_ID);
      expect(readNestedValue(record.requestJson, ["store"])).toBe(false);
      expect(readNestedValue(record.requestJson, ["previous_interaction_id"])).toBeUndefined();
      // P0-22-B：档位映射。
      expect(readNestedValue(record.requestJson, ["generation_config", "thinking_level"])).toBe(
        "xhigh",
      );
      expect(readNestedValue(record.requestJson, ["generation_config", "thinking_summaries"])).toBe(
        "auto",
      );
    }

    // P0-22-D：第二轮带回 thought step。抓包产物按密钥规则把 signature 字段脱敏，
    // 因此真实值由 fixture matcher 在原始请求体上校验：只有带回首轮签名才命中最终轮 fixture。
    const thoughtSteps = asRecords(readNestedValue(records[1]!.requestJson, ["input"])).filter(
      (step) => step.type === "thought",
    );
    expect(thoughtSteps).toHaveLength(1);
    expect(thoughtSteps[0]!.signature).toBeTruthy();
    expect(records[1]!.replay?.fixtureId).toBe(FINAL_FIXTURE_ID);

    // P0-22-E：回复可见，链路收口。
    await waitForV4AssistantMessageContaining(E2E_REPLY_TOKEN);
    await waitForV4ConversationState(
      (snapshot) => snapshot.state === "idle" && snapshot.queueCount === 0,
      "Gemini Interactions 工具循环完成后没有回到 idle",
      90000,
    );

    // P0-22-C：思考摘要以推理内容显示。历史与推理折叠区异步挂载，每轮重新展开再检查。
    const summaryVisible = async () => {
      // 已完成轮次的过程区与摘要组默认收起，子项不挂载，需逐层展开。
      await expandAssistantHistoriesWithContent();
      await expandVisibleSummaryGroups();
      return browser.execute(
        (reasoningTestId, text) => {
          for (const trigger of document.querySelectorAll<HTMLElement>(
            `[data-testid="${reasoningTestId}"]`,
          )) {
            if (trigger.getAttribute("data-state") !== "open") trigger.click();
          }
          return document.body.innerText.includes(text);
        },
        TID_CHAT_REASONING_TRIGGER,
        THOUGHT_SUMMARY,
      );
    };
    await browser
      .waitUntil(summaryVisible, { timeout: 15000, interval: 500 })
      .catch(async (error: unknown) => {
        const diagnostics = await browser.execute((reasoningTestId) => {
          const state = (
            window as Window & {
              __zcodeSessionStoreE2E?: {
                getState?: () => { workspaces?: Record<string, unknown> };
              };
            }
          ).__zcodeSessionStoreE2E?.getState?.();
          return {
            reasoningTriggers: document.querySelectorAll(`[data-testid="${reasoningTestId}"]`)
              .length,
            messages: JSON.stringify(state?.workspaces ?? {})
              .match(/"type":"[a-z_-]+"/g)
              ?.slice(0, 80),
          };
        }, TID_CHAT_REASONING_TRIGGER);
        throw new Error(
          `Interactions 思考摘要没有在推理内容中显示: ${JSON.stringify(diagnostics)}`,
          { cause: error },
        );
      });
  });
});
