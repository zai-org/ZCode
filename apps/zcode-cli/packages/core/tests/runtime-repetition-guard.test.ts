import { describe, expect, it } from "vitest";
import { SessionEventType, createSessionId, modelMessageContentToText } from "@zcode/contracts";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createToolRegistry } from "../src/tool/registry.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { createTestModelFactory } from "./test-runtime-model.js";

// 规格：docs/design/v2/loop/model-anomaly-fallbacks.md §4.3（相同调用拿到相同结果）与 §5（单轮重复循环）。
const LOOP = "Go. Emit. Now. ";

function joinRequestText(request: any): string {
  return request.messages
    .map((message: { content: unknown }) => modelMessageContentToText(message.content))
    .join("\n---\n");
}

function registerNoop(registry: ReturnType<typeof createToolRegistry>, result: () => string) {
  registry.register({
    inputSchema: {},
    metadata: {
      concurrentSafe: true,
      destructive: false,
      name: "Noop",
      needsApproval: false,
      readOnly: true,
      riskLevel: "low",
      sideEffectScope: "none",
    },
    handler: async () => result(),
  });
}

function toolCallResponse(toolCall: { id: string; name: string; input: unknown }) {
  return {
    finishReason: "tool-calls",
    providerMetadata: undefined,
    text: "",
    toolCalls: [toolCall],
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
  };
}

function stopResponse(text: string) {
  return {
    finishReason: "stop",
    providerMetadata: undefined,
    text,
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
  };
}

async function anomalyEvents(
  eventStore: ReturnType<typeof createTestSessionEventStore>,
  sessionId: any,
) {
  const events = await eventStore.getEvents(sessionId);
  return events.filter((event) => event.type === SessionEventType.ModelAnomalyWarning);
}

describe("AgentRuntime repeated tool result reminder", () => {
  it("reminds on the first repeat of a call that got the same result", async () => {
    const sessionId = createSessionId("runtime-repeated-tool-result");
    const eventStore = createTestSessionEventStore();
    const registry = createToolRegistry();
    const requestContexts: string[] = [];
    let modelCallCount = 0;
    registerNoop(registry, () => "1 failed");

    const runtime = createTestAgentRuntime(
      sessionId,
      { mode: "yolo" },
      {
        eventStore,
        toolRegistry: registry,
        modelFactory: createTestModelFactory({
          async generateText(request: any) {
            modelCallCount += 1;
            requestContexts.push(joinRequestText(request));
            if (modelCallCount === 1) {
              return toolCallResponse({ id: "run-1", name: "Noop", input: { command: "pytest" } });
            }
            if (modelCallCount === 2) {
              return toolCallResponse({ id: "read-1", name: "Noop", input: { path: "a.py" } });
            }
            if (modelCallCount === 3) {
              // 与第 1 次不连续，但参数和结果都相同。
              return toolCallResponse({ id: "run-2", name: "Noop", input: { command: "pytest" } });
            }
            return stopResponse("done");
          },
        } as never),
      },
    );

    const result = await runtime.executeTurn("repeat a call with the same result");
    const warnings = await anomalyEvents(eventStore, sessionId);

    expect(result.response).toBe("done");
    expect(warnings.map((event) => event.payload)).toEqual([
      expect.objectContaining({
        category: "repeated_tool_result",
        observedCount: 2,
        threshold: 2,
        toolCallId: "run-2",
        toolName: "Noop",
        warningInjected: true,
      }),
    ]);
    expect(requestContexts[2]).not.toContain("You just called Noop");
    expect(requestContexts[3]).toContain(
      "You just called Noop with exactly the same input as an earlier call in this turn, and got exactly the same result.",
    );
  });

  it("stays quiet when the same call returns a different result, or when disabled", async () => {
    for (const config of [{}, { modelAnomalyGuard: { repeatedToolResultWarningThreshold: 0 } }]) {
      const sessionId = createSessionId("runtime-repeated-tool-result-quiet");
      const eventStore = createTestSessionEventStore();
      const registry = createToolRegistry();
      let executions = 0;
      let modelCallCount = 0;
      const disabled = "modelAnomalyGuard" in config;
      registerNoop(registry, () => (disabled ? "same" : `attempt ${++executions}`));

      const runtime = createTestAgentRuntime(sessionId, { mode: "yolo", ...config } as never, {
        eventStore,
        toolRegistry: registry,
        modelFactory: createTestModelFactory({
          async generateText() {
            modelCallCount += 1;
            if (modelCallCount <= 2) {
              return toolCallResponse({
                id: `run-${modelCallCount}`,
                name: "Noop",
                input: { command: "pytest" },
              });
            }
            return stopResponse("done");
          },
        } as never),
      });

      await runtime.executeTurn("repeat a call");
      expect(await anomalyEvents(eventStore, sessionId)).toEqual([]);
    }
  });
});

describe("AgentRuntime repetition loop guard", () => {
  it("discards a looping streamed reply and re-issues the request", async () => {
    const sessionId = createSessionId("runtime-repetition-loop-resend");
    const eventStore = createTestSessionEventStore();
    const requestTexts: string[] = [];
    let yieldedLoopChars = 0;

    const runtime = createTestAgentRuntime(
      sessionId,
      { modelStreaming: "on" },
      {
        eventStore,
        modelFactory: createTestModelFactory({
          async generateText() {
            throw new Error("streaming path expected");
          },
          async *streamText(request: any) {
            requestTexts.push(joinRequestText(request));
            if (requestTexts.length === 1) {
              yield { type: "reasoning_delta", text: "Let me write the file. " };
              for (let index = 0; index < 4_000; index += 1) {
                yieldedLoopChars += LOOP.length;
                yield { type: "text_delta", text: LOOP };
              }
              yield {
                type: "finish",
                finishReason: "length",
                usage: { inputTokens: 1, outputTokens: 128_000, totalTokens: 128_001 },
              };
              return;
            }
            yield { type: "text_delta", text: "done" };
            yield {
              type: "finish",
              finishReason: "stop",
              usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 },
            };
          },
        } as never),
      },
    );

    const result = await runtime.executeTurn("write the file");
    const events = await eventStore.getEvents(sessionId);
    const warnings = await anomalyEvents(eventStore, sessionId);

    expect(result.response).toBe("done");
    expect(requestTexts).toHaveLength(2);
    // 检测在循环写到约一个窗口时触发：上游流不再被读完（原本会写 60,000 字）。
    expect(yieldedLoopChars).toBeLessThan(10_000);
    expect(requestTexts[1]).not.toContain("Go. Emit.");
    expect(requestTexts[1]).not.toContain("Output token limit hit");
    expect(warnings.map((event) => event.payload)).toEqual([
      expect.objectContaining({
        category: "repetition_loop",
        observedCount: 1,
        warningInjected: false,
      }),
    ]);
    expect(events.some((event) => event.type === SessionEventType.StreamRecoveryRetryStarted)).toBe(
      true,
    );
    expect(events.some((event) => event.type === SessionEventType.TurnError)).toBe(false);
  });

  it("detects a loop inside streamed tool arguments with no visible text", async () => {
    const sessionId = createSessionId("runtime-repetition-loop-tool-input");
    const eventStore = createTestSessionEventStore();
    let requestCount = 0;

    const runtime = createTestAgentRuntime(
      sessionId,
      { modelStreaming: "on" },
      {
        eventStore,
        modelFactory: createTestModelFactory({
          async generateText() {
            throw new Error("streaming path expected");
          },
          async *streamText() {
            requestCount += 1;
            if (requestCount === 1) {
              yield { type: "tool_input_start", id: "write-1", toolName: "Write" };
              yield {
                type: "tool_input_delta",
                id: "write-1",
                delta: '{"file_path":"a.py","content":"',
              };
              for (let index = 0; index < 4_000; index += 1) {
                yield { type: "tool_input_delta", id: "write-1", delta: LOOP };
              }
              return;
            }
            yield { type: "text_delta", text: "done" };
            yield {
              type: "finish",
              finishReason: "stop",
              usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 },
            };
          },
        } as never),
      },
    );

    const result = await runtime.executeTurn("write the file");

    expect(result.response).toBe("done");
    expect(requestCount).toBe(2);
    expect((await anomalyEvents(eventStore, sessionId))[0]?.payload).toMatchObject({
      category: "repetition_loop",
    });
  });

  it("stops re-issuing after the resend budget and lets the reply finish", async () => {
    const sessionId = createSessionId("runtime-repetition-loop-budget");
    const eventStore = createTestSessionEventStore();
    let requestCount = 0;

    const runtime = createTestAgentRuntime(
      sessionId,
      { modelStreaming: "on", modelAnomalyGuard: { repetitionLoopMaxResends: 1 } } as never,
      {
        eventStore,
        modelFactory: createTestModelFactory({
          async generateText() {
            throw new Error("streaming path expected");
          },
          async *streamText() {
            requestCount += 1;
            for (let index = 0; index < 1_000; index += 1) {
              yield { type: "text_delta", text: LOOP };
            }
            yield {
              type: "finish",
              finishReason: "stop",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            };
          },
        } as never),
      },
    );

    const result = await runtime.executeTurn("loop every time");

    // 第 1 次被截断重发；第 2 次预算已用完，不再检测，回复按原样结束。
    expect(requestCount).toBe(2);
    expect(result.response).toContain("Go. Emit. Now.");
    expect(await anomalyEvents(eventStore, sessionId)).toHaveLength(1);
  });

  it("is off when the resend budget is configured as 0", async () => {
    const sessionId = createSessionId("runtime-repetition-loop-off");
    const eventStore = createTestSessionEventStore();
    let requestCount = 0;

    const runtime = createTestAgentRuntime(
      sessionId,
      { modelStreaming: "on", modelAnomalyGuard: { repetitionLoopMaxResends: 0 } } as never,
      {
        eventStore,
        modelFactory: createTestModelFactory({
          async generateText() {
            throw new Error("streaming path expected");
          },
          async *streamText() {
            requestCount += 1;
            for (let index = 0; index < 1_000; index += 1) {
              yield { type: "text_delta", text: LOOP };
            }
            yield {
              type: "finish",
              finishReason: "stop",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            };
          },
        } as never),
      },
    );

    await runtime.executeTurn("loop once");

    expect(requestCount).toBe(1);
    expect(await anomalyEvents(eventStore, sessionId)).toEqual([]);
  });
});
