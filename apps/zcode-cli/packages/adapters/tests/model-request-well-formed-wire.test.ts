import { afterEach, describe, expect, it, vi } from "vitest";
import type { LogContext, Logger, ModelInputMessage, ModelToolContract } from "@zcode/contracts";
import { TestAiSdkModelAdapter, TestProviderConfigFixture } from "./test-provider-config.js";
import { executeAdapterGenerateText, executeAdapterStreamText } from "./test-adapter-model.js";

// 规格：docs/design/v2/model/README.md §3.3.1。经正式 SDK 发出的 HTTP 请求体验证。
// 回归：node_repl 结果里的半个 emoji 被 JSON.stringify 写成 `\ud83d`，严格网关返回
// 400 "no low surrogate in string"，内容已落盘，之后每轮都失败（ZCT-2124052360760827904 等）。
const CAPTURE_ERROR = "lone surrogate captured";
const SANITIZED_EVENT = "model.request.lone_surrogate_sanitized";
const ROCKET = "🚀";
const LONE_HIGH = ROCKET.slice(0, 1);
const LONE_LOW = ROCKET.slice(1);
const REPLACEMENT = "\uFFFD";
const providerKinds = ["anthropic", "openai", "openai-compatible"] as const;
type ProviderKind = (typeof providerKinds)[number];

afterEach(() => vi.unstubAllGlobals());

describe.each(providerKinds)("%s 出站请求不含孤立代理项", (providerKind) => {
  it.each([false, true])("替换为 U+FFFD，保留成对 emoji，streaming=%s", async (streaming) => {
    const { adapter, requests, warnings } = createCapture(providerKind);
    const messages = poisonedMessages();
    const tools = poisonedTools();

    await captureCall(adapter, streaming, { messages, tools });

    expect(requests).toHaveLength(1);
    const body = JSON.parse(await requests[0]!.text()) as unknown;
    expect(collectStrings(body).filter((text) => !text.isWellFormed())).toEqual([]);
    const serialized = JSON.stringify(body);
    expect(serialized).toContain(`system ${REPLACEMENT}`);
    expect(serialized).toContain(`user ${ROCKET} ${REPLACEMENT}`);
    expect(serialized).toContain(`服务器 ${REPLACEMENT}`);
    expect(serialized).toContain(`run ${REPLACEMENT}`);
    expect(serialized).toContain(`code ${REPLACEMENT}`);
    expect(sanitizedWarnings(warnings)).toEqual([
      { event: SANITIZED_EVENT, querySource: "main_turn", replacedStrings: 5 },
    ]);
    // 只改发送副本：调用方的历史和工具定义保持原样。
    expect(messages).toEqual(poisonedMessages());
    expect(tools).toEqual(poisonedTools());
  });

  it.each([false, true])("重试复用同一份检查结果，streaming=%s", async (streaming) => {
    const { adapter, requests, warnings } = createCapture(providerKind, true);

    await captureCall(adapter, streaming, { messages: poisonedMessages() });

    expect(requests).toHaveLength(2);
    for (const request of requests) {
      const body = JSON.parse(await request.text()) as unknown;
      expect(collectStrings(body).filter((text) => !text.isWellFormed())).toEqual([]);
    }
    expect(sanitizedWarnings(warnings)).toEqual([
      { event: SANITIZED_EVENT, querySource: "main_turn", replacedStrings: 3 },
    ]);
  });

  it("结构化输出 schema 同样清洗", async () => {
    const { adapter, requests, warnings } = createCapture(providerKind);

    await captureCall(adapter, false, {
      messages: [{ role: "user", content: "summarize" }],
      responseJsonSchema: {
        type: "object",
        properties: { title: { type: "string", description: `title ${LONE_LOW}` } },
        required: ["title"],
      },
    });

    const body = JSON.parse(await requests[0]!.text()) as unknown;
    expect(collectStrings(body).filter((text) => !text.isWellFormed())).toEqual([]);
    expect(JSON.stringify(body)).toContain(`title ${REPLACEMENT}`);
    expect(sanitizedWarnings(warnings)).toEqual([
      { event: SANITIZED_EVENT, querySource: "main_turn", replacedStrings: 1 },
    ]);
  });

  it.each([false, true])("合法请求不改写也不记日志，streaming=%s", async (streaming) => {
    const { adapter, requests, warnings } = createCapture(providerKind);

    await captureCall(adapter, streaming, {
      messages: [{ role: "user", content: `deploy ${ROCKET}` }],
    });

    expect(JSON.stringify(JSON.parse(await requests[0]!.text()))).toContain(`deploy ${ROCKET}`);
    expect(sanitizedWarnings(warnings)).toEqual([]);
  });

  it.each([false, true])("工具调用入参同样清洗，streaming=%s", async (streaming) => {
    const { adapter, requests, warnings } = createCapture(providerKind);

    await captureCall(adapter, streaming, {
      messages: [
        { role: "user", content: "run it" },
        {
          role: "assistant",
          content: [{ type: "text", text: "running" }],
          toolCalls: [
            {
              id: "call_1",
              name: "js",
              input: { code: `input ${LONE_HIGH}`, nested: { list: [`item ${LONE_LOW}`] } },
            },
          ],
        },
        { role: "tool", toolCallId: "call_1", toolName: "js", content: "ok" },
      ],
    });

    // `openai`、`openai-compatible` 协议把入参序列化成 `arguments` 字符串，collectStrings 会解析它再检查。
    const body = JSON.parse(await requests[0]!.text()) as unknown;
    expect(collectStrings(body).filter((text) => !text.isWellFormed())).toEqual([]);
    const strings = collectStrings(body);
    expect(strings).toContain(`input ${REPLACEMENT}`);
    expect(strings).toContain(`item ${REPLACEMENT}`);
    expect(sanitizedWarnings(warnings)).toEqual([
      { event: SANITIZED_EVENT, querySource: "main_turn", replacedStrings: 2 },
    ]);
  });
});

function poisonedMessages(): ModelInputMessage[] {
  return [
    { role: "system", content: `system ${LONE_HIGH}` },
    { role: "user", content: [{ type: "text", text: `user ${ROCKET} ${LONE_LOW}` }] },
    {
      role: "assistant",
      content: [{ type: "text", text: "reading" }],
      toolCalls: [{ id: "call_1", name: "js", input: { code: "await tab.read()" } }],
    },
    {
      role: "tool",
      toolCallId: "call_1",
      toolName: "js",
      content: [{ type: "text", text: `服务器 ${LONE_HIGH}` }],
    },
  ];
}

function poisonedTools(): ModelToolContract[] {
  return [
    {
      name: "js",
      description: `run ${LONE_HIGH}`,
      inputSchema: {
        type: "object",
        properties: { code: { type: "string", description: `code ${LONE_LOW}` } },
        required: ["code"],
      },
      // 不发给 provider 的字段不检查、不计数（与 tool-transform.ts 一致）。
      outputSchema: { type: "string", description: `output ${LONE_HIGH}` },
    },
  ];
}

function createCapture(providerKind: ProviderKind, retry = false) {
  const requests: Request[] = [];
  const transport: typeof fetch = async (input, init) => {
    requests.push(new Request(input, init));
    // 重试场景：第一次返回 503，第二次返回不可重试的 400。
    const retryable = retry && requests.length === 1;
    return Response.json(
      { type: "error", error: { type: "invalid_request_error", message: CAPTURE_ERROR } },
      { status: retryable ? 503 : 400 },
    );
  };
  vi.stubGlobal("fetch", transport);
  const warnings: Array<LogContext | undefined> = [];
  const logger: Logger = {
    debug() {},
    info() {},
    warn(_message, context) {
      warnings.push(context);
    },
    error() {},
    child: () => logger,
  };
  const adapter = new TestAiSdkModelAdapter({
    logger,
    registry: new TestProviderConfigFixture({
      env: {},
      providers: {
        fixture: {
          kind: providerKind,
          apiKey: "fake-key",
          baseURL: "https://provider.example.test/v1",
        },
      },
    }),
    retry: { baseDelayMs: 0, maxDelayMs: 0, jitter: false, maxAttempts: retry ? 2 : 1 },
  });
  return { adapter, requests, warnings };
}

async function captureCall(
  adapter: TestAiSdkModelAdapter,
  streaming: boolean,
  input: Pick<
    Parameters<typeof executeAdapterGenerateText>[1],
    "messages" | "tools" | "responseJsonSchema"
  >,
) {
  const request = {
    providerId: "fixture" as never,
    modelId: "model-a" as never,
    ...input,
    metadata: { querySource: "main_turn", sessionId: "sess_lone_surrogate" },
  };
  const send = async () => {
    if (streaming) {
      for await (const _event of executeAdapterStreamText(adapter, request)) {
        // 消费到 transport 返回的预期捕获错误。
      }
    } else {
      await executeAdapterGenerateText(adapter, request);
    }
  };
  await expect(send()).rejects.toThrow("Provider rejected the model request.");
}

function sanitizedWarnings(warnings: Array<LogContext | undefined>) {
  return warnings.filter((context) => context?.event === SANITIZED_EVENT);
}

/** 收集请求体里的全部字符串；JSON 形式的字符串（如工具调用的 `arguments`）解析后继续展开。 */
function collectStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") {
    out.push(value);
    const nested = parseJsonContainer(value);
    if (nested !== undefined) collectStrings(nested, out);
  } else if (Array.isArray(value)) for (const item of value) collectStrings(item, out);
  else if (value && typeof value === "object") {
    for (const item of Object.values(value)) collectStrings(item, out);
  }
  return out;
}

function parseJsonContainer(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return undefined;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}
