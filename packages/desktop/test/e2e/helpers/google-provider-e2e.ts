// Google 两种协议 E2E（P0-21 / P0-22）共用的建 provider、选模型与抓包读取。
// 规格见 docs/testing/desktop-local-model-provider-p0-e2e-cases.md P0-21、P0-22。
import { TID_SETTINGS_BACK_BUTTON } from "@zcode/shared/test-ids";
import {
  DEFAULT_WORKSPACE,
  clickTestIdByDom,
  waitForWorkspaceApp,
  type E2EModelProviderSnapshot,
} from "./desktop-app.js";
import { createCustomOpenAIChatCompletionsProvider } from "./custom-openai-provider.js";
import {
  getSelectedUpstreamThoughtLevelLabel,
  selectUpstreamProviderModelById,
  selectUpstreamThoughtLevelValue,
} from "./upstream-provider.js";

export async function createGoogleProviderAndSelectModel(input: {
  apiFormat: "google-generative-ai" | "google-interactions";
  modelId: string;
  providerName: string;
  thoughtLevel: string;
}): Promise<E2EModelProviderSnapshot> {
  // P0-21-A：经设置页下拉框选择 Google 格式；helper 读取 provider store 确认 api.type。
  const provider = await createCustomOpenAIChatCompletionsProvider({
    apiFormat: input.apiFormat,
    modelId: input.modelId,
    providerName: input.providerName,
  });
  expect(provider.apiFormat).toBe(input.apiFormat);
  await clickTestIdByDom(TID_SETTINGS_BACK_BUTTON, {
    timeout: 15000,
    timeoutMsg: "设置页返回按钮没有出现",
  });
  await waitForWorkspaceApp(DEFAULT_WORKSPACE, 30000);
  await selectUpstreamProviderModelById(input.modelId, {
    includePlainModelFallback: false,
    providerId: provider.id,
    providerName: input.providerName,
  });
  await selectUpstreamThoughtLevelValue(input.thoughtLevel);
  const label = await getSelectedUpstreamThoughtLevelLabel();
  const candidates = [label.currentValue, label.ariaLabel, label.text, label.title].map((value) =>
    value.replace(/\s+/g, " ").trim().toLowerCase(),
  );
  if (!candidates.includes(input.thoughtLevel)) {
    throw new Error(
      `Gemini 当前思考档位不是 ${input.thoughtLevel}: ${JSON.stringify({ candidates, label })}`,
    );
  }
  return provider;
}

export function readNestedValue(value: unknown, path: readonly string[]): unknown {
  let current: unknown = value;
  for (const key of path) {
    if (!current || typeof current !== "object" || Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

export function asRecords(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter(
        (item): item is Record<string, unknown> =>
          Boolean(item) && typeof item === "object" && !Array.isArray(item),
      )
    : [];
}
