// Gemini 签名回放端到端：真实 AgentRuntime + SQLite 存储 + AI SDK Adapter，只替换网络层。
// 规格见 docs/design/v2/model/google-gemini-protocols.md §4、§7。
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  InMemorySessionEventStore,
  createModelId,
  createModelProviderId,
  createProjectId,
  createSessionId,
  type SessionId,
} from "@zcode/contracts";
import {
  createRegistryModelConfig,
  createRegistryProviderConfig,
  parseModelConfig,
  parseProviderConfig,
} from "@zcode/provider";
import { createSqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.js";
import { AiSdkModelAdapter } from "../src/model/runner.js";
import { createTestModelProperties } from "./test-model-format.js";
import { AgentRuntime } from "../../core/src/runtime.js";

const BASE_URL = "https://gemini.invalid/v1beta";
const PROVIDER_ID = createModelProviderId("custom:gemini");
const ARGON = createModelId("gemini-4-argon");
const NEON = createModelId("gemini-4-neon");
const SIG_TEXT = "sig-text-opaque";
const SIG_CALL = "sig-call-opaque";
const SIG_DONE = "sig-done-opaque";
const SIG_THOUGHT = "sig-thought-opaque";

type Store = Awaited<ReturnType<typeof createSqliteSessionStore>>;
type GeminiPart = Record<string, unknown>;
type GeminiBody = {
  contents: Array<{ role: string; parts: GeminiPart[] }>;
  generationConfig?: Record<string, unknown>;
};

// 第一轮：文字 + 两个并行工具调用，只有第一个 functionCall 带签名（与 2026-12-01 实测一致）。
const FIRST_TURN_PARTS: GeminiPart[] = [
  { text: "Checking both files.", thoughtSignature: SIG_TEXT },
  {
    functionCall: { id: "call_a", name: "Read", args: { file_path: "a.txt" } },
    thoughtSignature: SIG_CALL,
  },
  { functionCall: { id: "call_b", name: "Read", args: { file_path: "b.txt" } } },
];
const DONE_PARTS: GeminiPart[] = [{ text: "done", thoughtSignature: SIG_DONE }];

describe.each(["off", "on"] as const)(
  "Gemini generateContent signature replay (streaming=%s)",
  (modelStreaming) => {
    it("replays real signatures live, after cold resume, and drops them for another model", async () => {
      const root = await mkdtemp(join(tmpdir(), "zcode-gemini-signature-"));
      const dbPath = join(root, "session.sqlite");
      const sessionID = createSessionId("gemini-signature");
      let store = await createSqliteSessionStore({ dbPath });
      const runtimes: AgentRuntime[] = [];
      const requests: Array<{ url: string; body: GeminiBody }> = [];
      try {
        await writeFile(join(root, "a.txt"), "alpha");
        await writeFile(join(root, "b.txt"), "beta");
        await createSession(store, sessionID, root);
        vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
          const request = new Request(input, init);
          requests.push({ url: request.url, body: await request.json() });
          const parts = requests.length === 1 ? FIRST_TURN_PARTS : DONE_PARTS;
          return geminiResponse(parts, modelStreaming === "on");
        });
        const createRuntime = (modelId = ARGON) => {
          const runtime = createGoogleRuntime({
            root,
            sessionID,
            store,
            modelStreaming,
            apiType: "google-generative-ai",
            modelId,
          });
          runtimes.push(runtime);
          return runtime;
        };

        const live = createRuntime();
        await live.executeTurn("Read a.txt and b.txt");
        await live.executeTurn("Follow up");
        expect(requests).toHaveLength(3);
        const method = modelStreaming === "on" ? "streamGenerateContent?alt=sse" : "generateContent";
        expect(requests[0]!.url).toBe(`${BASE_URL}/models/gemini-4-argon:${method}`);

        // 工具完成后的第二个请求：第一轮 model 回复原样带回真实签名，第二个调用不带。
        const firstModelTurn = (body: GeminiBody) =>
          body.contents.find((content) => content.role === "model")!.parts;
        expect(firstModelTurn(requests[1]!.body)).toEqual([
          { text: "Checking both files.", thoughtSignature: SIG_TEXT },
          {
            functionCall: { id: "call_a", name: "Read", args: { file_path: "a.txt" } },
            thoughtSignature: SIG_CALL,
          },
          { functionCall: { id: "call_b", name: "Read", args: { file_path: "b.txt" } } },
        ]);
        const functionResponses = requests[1]!.body.contents
          .flatMap((content) => content.parts)
          .flatMap((part) => (part.functionResponse ? [part.functionResponse] : []));
        expect(functionResponses.map((response) => (response as { id?: string }).id)).toEqual([
          "call_a",
          "call_b",
        ]);
        // 追问请求：两轮回复的签名都保留。
        const followUpModelParts = requests[2]!.body.contents
          .filter((content) => content.role === "model")
          .flatMap((content) => content.parts);
        expect(followUpModelParts).toContainEqual({ text: "done", thoughtSignature: SIG_DONE });
        expect(JSON.stringify(requests[2]!.body)).not.toContain("skip_thought_signature_validator");

        // 冷恢复：与 live 最后一次请求的前缀字节相同。
        live.beginShutdown();
        store.close();
        store = await createSqliteSessionStore({ dbPath });
        const cold = createRuntime();
        await cold.resumeFromStore();
        await cold.executeTurn("Follow up");
        expect(requests).toHaveLength(4);
        const liveContents = requests[2]!.body.contents;
        expect(requests[3]!.body.contents.slice(0, liveContents.length)).toEqual(liveContents);

        // 签名写在 Part.metadata.providerReplay；公共协议过滤由 bootstrap 的 message-mapper 测试覆盖。
        const persisted = (await store.messages({ sessionID })).flatMap((message) => message.parts);
        expect(JSON.stringify(persisted)).toContain(SIG_CALL);

        // 换成另一个 Gemini 模型：历史签名不再发送。
        cold.beginShutdown();
        const switched = createRuntime(NEON);
        await switched.resumeFromStore();
        await switched.executeTurn("Continue on another model");
        const switchedBody = JSON.stringify(requests.at(-1)!.body);
        for (const signature of [SIG_TEXT, SIG_CALL, SIG_DONE]) {
          expect(switchedBody).not.toContain(signature);
        }
      } finally {
        for (const runtime of runtimes) runtime.beginShutdown();
        vi.unstubAllGlobals();
        store.close();
        await rm(root, { recursive: true, force: true });
      }
    });
  },
);

describe("Gemini Interactions stateless request and thought signature replay", () => {
  it("forces store=false and replays the thought signature", async () => {
    const root = await mkdtemp(join(tmpdir(), "zcode-gemini-interactions-"));
    const sessionID = createSessionId("gemini-interactions");
    const store = await createSqliteSessionStore({ dbPath: join(root, "session.sqlite") });
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    let runtime: AgentRuntime | undefined;
    try {
      await writeFile(join(root, "a.txt"), "alpha");
      await createSession(store, sessionID, root);
      vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        requests.push({ url: request.url, body: await request.json() });
        return Response.json(
          requests.length === 1
            ? {
                status: "requires_action",
                steps: [
                  {
                    type: "thought",
                    signature: SIG_THOUGHT,
                    summary: [{ type: "text", text: "Need the file." }],
                  },
                  {
                    type: "function_call",
                    id: "call_a",
                    name: "Read",
                    arguments: { file_path: "a.txt" },
                  },
                ],
                usage: { total_input_tokens: 10, total_output_tokens: 5 },
              }
            : {
                status: "completed",
                steps: [{ type: "model_output", content: [{ type: "text", text: "done" }] }],
                usage: { total_input_tokens: 12, total_output_tokens: 1 },
              },
        );
      });
      runtime = createGoogleRuntime({
        root,
        sessionID,
        store,
        modelStreaming: "off",
        apiType: "google-interactions",
        modelId: NEON,
      });
      await runtime.executeTurn("Read a.txt");

      expect(requests).toHaveLength(2);
      for (const request of requests) {
        expect(request.url).toBe(`${BASE_URL}/interactions`);
        expect(request.body.store).toBe(false);
        expect(request.body).not.toHaveProperty("previous_interaction_id");
        expect(request.body.generation_config).toMatchObject({
          thinking_level: "high",
          thinking_summaries: "auto",
        });
      }
      expect(JSON.stringify(requests[1]!.body.input)).toContain(SIG_THOUGHT);
    } finally {
      runtime?.beginShutdown();
      vi.unstubAllGlobals();
      store.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});

async function createSession(store: Store, sessionID: SessionId, root: string): Promise<void> {
  await store.createSession({
    id: sessionID,
    projectID: createProjectId("gemini"),
    directory: root,
    slug: "gemini",
    title: "Gemini",
    version: "test",
  });
}

function createGoogleRuntime(input: {
  root: string;
  sessionID: SessionId;
  store: Store;
  modelStreaming: "on" | "off";
  apiType: "google-generative-ai" | "google-interactions";
  modelId: ReturnType<typeof createModelId>;
}): AgentRuntime {
  const provider = createRegistryProviderConfig(
    parseProviderConfig({
      group: "standard-personal",
      access: { type: "api-key", apiKey: "fixture-key" },
      api: { type: input.apiType, baseUrl: BASE_URL },
    }),
  );
  const reasoningMap =
    input.apiType === "google-interactions"
      ? '{"generation_config": {"thinking_level": reasoningLevel, "thinking_summaries": "auto"}}'
      : '{"generationConfig": {"thinkingConfig": {"thinkingLevel": reasoningLevel}}}';
  const maxOutputMap =
    input.apiType === "google-interactions"
      ? '{"generation_config": {"max_output_tokens": maxOutputTokens}}'
      : '{"generationConfig": {"maxOutputTokens": maxOutputTokens}}';
  const model = createRegistryModelConfig(
    parseModelConfig({
      enabled: true,
      // 与正式 Gemini 4 规则一致：Google 只接受开头的 system instruction。
      properties: createTestModelProperties({}, { supportsMidConversationSystem: false }),
      optionSpecs: {
        reasoningLevel: { values: ["low", "medium", "high"], map: reasoningMap },
        maxOutputTokens: { max: 65_536, map: maxOutputMap },
      },
    }),
  );
  if (!provider.ok || !model.ok) throw new Error("Invalid Gemini fixture config");
  const adapter = new AiSdkModelAdapter({ env: {}, retry: { maxAttempts: 1 } });
  return new AgentRuntime(
    input.sessionID,
    {
      mode: "build",
      modelStreaming: input.modelStreaming,
      workingDirectory: input.root,
      modelSelection: {
        providerId: PROVIDER_ID,
        modelId: input.modelId,
        options: { reasoningLevel: "high" },
      },
      memory: { enabled: false },
      compact: { enabled: false },
    },
    {
      sessionStore: input.store,
      eventStore: new InMemorySessionEventStore({ retention: "unbounded" }),
      modelFactory: ({ selection }) =>
        adapter.createModel({
          providerId: selection.providerId,
          modelId: selection.modelId,
          providerConfig: provider.config,
          modelConfig: model.config,
          options: { maxOutputTokens: 65_536, ...selection.options },
        }),
    },
  );
}

function geminiResponse(parts: GeminiPart[], streaming: boolean): Response {
  const chunk = {
    candidates: [{ content: { role: "model", parts }, finishReason: "STOP", index: 0 }],
    usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 5, totalTokenCount: 25 },
    modelVersion: "gemini-4-argon",
  };
  if (!streaming) return Response.json(chunk);
  return new Response(`data: ${JSON.stringify(chunk)}\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}
