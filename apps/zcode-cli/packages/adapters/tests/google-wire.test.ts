// Google 两个协议在正式内置配置下的最终请求：路径、Header、每个档位的 Body 与错误提示。
// 只截获请求，不调用真实服务；规格见 docs/design/v2/model/google-gemini-protocols.md §2、§3、§5、§6。
import { readFile } from "node:fs/promises";
import { generateText } from "ai";
import { beforeAll, describe, expect, it } from "vitest";
import {
  createRegistryModelConfig,
  createRegistryProviderConfig,
  parseProviderConfig,
  parseZCodeBuiltinModelConfigRules,
  type ModelConfigRules,
} from "@zcode/provider";
import { AiSdkModelExecution } from "../src/model/model-execution.js";
import { createGenerateTextOptions } from "../src/model/runner-options.js";
import { createStatusContext } from "../src/model/runner-status.js";
import type { AiSdkModelTextRequest } from "../src/model/runner-runtime.js";

const CAPTURED = "E2E_GOOGLE_CAPTURED";
const SESSION_ID = "google-wire-session";

let rules: ModelConfigRules;
beforeAll(async () => {
  const release = JSON.parse(
    await readFile(
      new URL("../../../../../config/provider/zcode-builtin.json", import.meta.url),
      "utf8",
    ),
  );
  rules = parseZCodeBuiltinModelConfigRules(release.config.modelConfigRules);
});

type ApiType = "google-generative-ai" | "google-interactions";

async function capture(input: {
  apiType: ApiType;
  baseUrl: string;
  modelId: string;
  reasoningLevel: string;
  respond?: () => Response;
}): Promise<{ request: Request; body: Record<string, unknown>; error: unknown }> {
  const config = rules.resolve({
    providerId: "google",
    modelId: input.modelId,
    apiType: input.apiType,
    baseUrl: input.baseUrl,
  });
  const modelConfig = createRegistryModelConfig(config);
  const provider = createRegistryProviderConfig(
    parseProviderConfig({
      group: "standard-personal",
      access: { type: "api-key", apiKey: "E2E_GOOGLE_FAKE_KEY" },
      api: { type: input.apiType, baseUrl: input.baseUrl },
    }),
  );
  if (!provider.ok || !modelConfig.ok) throw new Error("Invalid Google fixture");
  const requests: Request[] = [];
  const execution = new AiSdkModelExecution(
    { env: {} },
    {
      transport: async (request, init) => {
        requests.push(new Request(request, init));
        return (
          input.respond?.() ??
          Response.json(
            { error: { code: 400, status: "INVALID_ARGUMENT", message: CAPTURED } },
            { status: 400 },
          )
        );
      },
    },
  );
  const bound = execution.bindModel({
    providerId: "google",
    modelId: input.modelId,
    providerConfig: provider.config,
    supportsJsonSchemaOutput: true,
    optionSpecs: {
      reasoningLevel: { map: config.optionSpecs!.reasoningLevel!.map! },
      maxOutputTokens: { map: config.optionSpecs!.maxOutputTokens!.map! },
    },
  });
  const resolved = bound.resolveRequest({
    options: { reasoningLevel: input.reasoningLevel, maxOutputTokens: 4096 },
  });
  const ready = { ...resolved, properties: modelConfig.config.properties };
  const request: AiSdkModelTextRequest = {
    messages: [{ role: "user", content: CAPTURED }],
    metadata: { sessionId: SESSION_ID, requestId: "google-wire-request" },
  };
  let error: unknown;
  try {
    await generateText(
      createGenerateTextOptions({
        includeModelIO: false,
        resolved: ready,
        request,
        statusContext: createStatusContext({
          maxAttempts: 1,
          request,
          resolved: ready,
          transport: "http",
        }),
      }),
    );
  } catch (caught) {
    error = caught;
  }
  const captured = requests.at(-1)!;
  return { request: captured, body: await captured.clone().json(), error };
}

describe("Google generateContent on OpenCode Go", () => {
  const baseUrl = "https://opencode.ai/inference/go/google/v1beta";
  it.each(["low", "medium", "high"])("sends level %s with Go session and Google key headers", async (level) => {
    const { request, body } = await capture({
      apiType: "google-generative-ai",
      baseUrl,
      modelId: "gemini-4-argon",
      reasoningLevel: level,
    });
    expect(request.url).toBe(`${baseUrl}/models/gemini-4-argon:generateContent`);
    expect(request.headers.get("x-goog-api-key")).toBe("E2E_GOOGLE_FAKE_KEY");
    expect(request.headers.get("x-opencode-session")).toBe(SESSION_ID);
    expect(body.generationConfig).toEqual({
      maxOutputTokens: 4096,
      thinkingConfig: { thinkingLevel: level },
    });
    // 不发 thinkingBudget：Gemini 4 上与 thinkingLevel 同时出现会 400。
    expect(JSON.stringify(body)).not.toContain("thinkingBudget");
  });

  it("does not send the Go session header to Zen's Google path", async () => {
    const { request } = await capture({
      apiType: "google-generative-ai",
      baseUrl: "https://opencode.ai/inference/google/v1beta",
      modelId: "gemini-4-neon",
      reasoningLevel: "xhigh",
    });
    expect(request.headers.get("x-opencode-session")).toBeNull();
  });
});

describe("Google Interactions on the official endpoint", () => {
  const baseUrl = "https://generativelanguage.googleapis.com/v1beta";
  it.each(["low", "medium", "high", "xhigh"])("sends level %s statelessly", async (level) => {
    const { request, body } = await capture({
      apiType: "google-interactions",
      baseUrl,
      modelId: "gemini-4-hydrogen",
      reasoningLevel: level,
    });
    expect(request.url).toBe(`${baseUrl}/interactions`);
    expect(body.store).toBe(false);
    expect(body).not.toHaveProperty("previous_interaction_id");
    expect(body.generation_config).toEqual({
      max_output_tokens: 4096,
      thinking_level: level,
      thinking_summaries: "auto",
    });
  });
});

describe("Google error bodies reach the user", () => {
  it.each([
    [
      "Google format",
      { error: { code: 400, status: "INVALID_ARGUMENT", message: "Function call is missing a thought_signature" } },
      "Function call is missing a thought_signature",
    ],
    [
      "OpenCode format",
      { type: "error", error: { type: "MissingSessionID", message: "Request is missing x-opencode-session" } },
      "Request is missing x-opencode-session",
    ],
  ] as const)("surfaces the provider message for the %s", async (_label, errorBody, message) => {
    const { error } = await capture({
      apiType: "google-generative-ai",
      baseUrl: "https://opencode.ai/inference/go/google/v1beta",
      modelId: "gemini-4-argon",
      reasoningLevel: "low",
      respond: () => Response.json(errorBody, { status: 400 }),
    });
    expect(String((error as Error)?.message ?? error) + JSON.stringify(error)).toContain(message);
  });
});
