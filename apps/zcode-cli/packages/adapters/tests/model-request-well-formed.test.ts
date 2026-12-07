import { describe, expect, it } from "vitest";
import type { LogContext, Logger, ModelInputMessage, ModelToolContract } from "@zcode/contracts";
import { toWellFormedModelRequest } from "../src/model/runner.js";
import type { AiSdkModelTextRequest } from "../src/model/runner-runtime.js";

// 规格：docs/design/v2/model/README.md §3.3.1。线上请求体见 model-request-well-formed-wire.test.ts；
// 这里验证线上看不到的部分：副本的引用复用、多处引用、类实例、数组空位、不发送的工具字段、
// 深层嵌套和循环引用。
const SANITIZED_EVENT = "model.request.lone_surrogate_sanitized";
const LONE_HIGH = "🚀".slice(0, 1);
const REPLACEMENT = "\uFFFD";
// 递归实现约 2900–4400 层就会栈溢出；JSON.stringify 约 6000 层溢出，取两者之间，仍可被 `JSON.stringify` 序列化。
const DEEP_NESTING_LEVELS = 5_000;

/** 字段里带孤立代理项的类实例：只进入普通对象，所以它应原样保留。 */
class Payload {
  text = `payload ${LONE_HIGH}`;
}

describe("toWellFormedModelRequest", () => {
  it("合法请求原样返回同一个对象，不记日志", () => {
    const { logger, warnings } = captureLogger();
    const request = createRequest({
      messages: [{ role: "user", content: "deploy 🚀" }],
      tools: [jsTool()],
    });

    expect(toWellFormedModelRequest(request, logger)).toBe(request);
    expect(warnings).toEqual([]);
  });

  it("只复制改动的路径，其余分支复用原对象，调用方对象不变", () => {
    const untouched: ModelInputMessage = { role: "user", content: [{ type: "text", text: "ok" }] };
    const cleanBlock = { type: "text" as const, text: "clean" };
    const dirty: ModelInputMessage = {
      role: "tool",
      toolCallId: "call_1",
      toolName: "js",
      content: [cleanBlock, { type: "text", text: `bad ${LONE_HIGH}` }],
    };
    const request = createRequest({ messages: [untouched, dirty] });

    const result = toWellFormedModelRequest(request);

    expect(result).not.toBe(request);
    expect(result.messages[0]).toBe(untouched);
    expect(result.messages[1]).not.toBe(dirty);
    const content = result.messages[1]!.content as Array<{ type: string; text: string }>;
    expect(content[0]).toBe(cleanBlock);
    expect(content[1]!.text).toBe(`bad ${REPLACEMENT}`);
    expect((dirty.content as Array<{ text: string }>)[1]!.text).toBe(`bad ${LONE_HIGH}`);
    // 运行时字段随浅拷贝保留，原本没有的键不会被补出来。
    expect(result.abortSignal).toBe(request.abortSignal);
    expect(Object.hasOwn(result, "tools")).toBe(false);
    expect(Object.hasOwn(result, "responseJsonSchema")).toBe(false);
  });

  it("二进制和类实例原样保留，即使实例字段里有孤立代理项", () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const at = new Date(0);
    const url = new URL("https://example.com/a");
    const payload = new Payload();
    const request = createRequest({
      messages: [
        {
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: "call_1",
              name: "js",
              input: { bytes, at, url, payload, note: `x ${LONE_HIGH}` },
            },
          ],
        },
      ],
    });

    const input = toWellFormedModelRequest(request).messages[0]!.toolCalls![0]!.input as Record<
      string,
      unknown
    >;

    expect(input.bytes).toBe(bytes);
    expect(input.at).toBe(at);
    expect(input.url).toBe(url);
    expect(input.payload).toBe(payload);
    expect(input.payload).toBeInstanceOf(Payload);
    expect(payload.text).toBe(`payload ${LONE_HIGH}`);
    expect(input.note).toBe(`x ${REPLACEMENT}`);
  });

  it("同一个对象被多处引用（不成环）时，每处都替换并各自计数", () => {
    const { logger, warnings } = captureLogger();
    const shared = { type: "text" as const, text: `shared ${LONE_HIGH}` };
    const request = createRequest({
      messages: [
        { role: "user", content: [shared] },
        { role: "user", content: [shared] },
      ],
    });

    const result = toWellFormedModelRequest(request, logger);

    for (const message of result.messages) {
      expect((message.content as Array<{ text: string }>)[0]!.text).toBe(`shared ${REPLACEMENT}`);
    }
    expect(shared.text).toBe(`shared ${LONE_HIGH}`);
    expect(warnings).toEqual([
      { event: SANITIZED_EVENT, querySource: "main_turn", replacedStrings: 2 },
    ]);
  });

  it("数组副本保留原长度和空位", () => {
    // oxlint-disable-next-line no-sparse-arrays -- 用例需要尾部空位
    const sparse = [`a ${LONE_HIGH}`, , ,];
    const request = createRequest({
      messages: [
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "call_1", name: "js", input: sparse }],
        },
      ],
    });

    const input = toWellFormedModelRequest(request).messages[0]!.toolCalls![0]!.input as unknown[];

    expect(input).not.toBe(sparse);
    expect(input).toHaveLength(3);
    expect(input[0]).toBe(`a ${REPLACEMENT}`);
    expect(1 in input).toBe(false);
  });

  it("工具只检查 name、description、inputSchema，其余字段原样保留且不计数", () => {
    const { logger, warnings } = captureLogger();
    const outputSchema = { type: "string", description: `output ${LONE_HIGH}` };
    const onlyUnsent: ModelToolContract = { ...jsTool(), outputSchema };
    const withoutDescription: ModelToolContract = {
      name: "plain",
      inputSchema: {
        type: "object",
        properties: { q: { type: "string", title: `q ${LONE_HIGH}` } },
      },
    };
    const request = createRequest({
      messages: [{ role: "user", content: "hi" }],
      tools: [onlyUnsent, withoutDescription],
    });

    const result = toWellFormedModelRequest(request, logger);

    expect(result.tools![0]).toBe(onlyUnsent);
    expect(result.tools![0]!.outputSchema).toBe(outputSchema);
    expect(result.tools![1]).not.toBe(withoutDescription);
    expect(Object.hasOwn(result.tools![1]!, "description")).toBe(false);
    expect(JSON.stringify(result.tools![1]!.inputSchema)).toContain(`q ${REPLACEMENT}`);
    expect(warnings).toEqual([
      { event: SANITIZED_EVENT, querySource: "main_turn", replacedStrings: 1 },
    ]);
  });

  it("深层嵌套不会栈溢出", () => {
    let nested: Record<string, unknown> = { leaf: `deep ${LONE_HIGH}` };
    for (let level = 0; level < DEEP_NESTING_LEVELS; level += 1) nested = { child: nested };
    const request = createRequest({
      messages: [
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "call_1", name: "js", input: nested }],
        },
      ],
    });

    let current = toWellFormedModelRequest(request).messages[0]!.toolCalls![0]!.input as Record<
      string,
      unknown
    >;
    while (current.child) current = current.child as Record<string, unknown>;

    expect(current.leaf).toBe(`deep ${REPLACEMENT}`);
  });

  it("循环引用不进入也不死循环，保持原引用", () => {
    const cyclic: Record<string, unknown> = { note: `loop ${LONE_HIGH}` };
    cyclic.self = cyclic;
    cyclic.list = [cyclic, { back: cyclic }];
    const request = createRequest({
      messages: [
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "call_1", name: "js", input: cyclic }],
        },
      ],
    });

    const input = toWellFormedModelRequest(request).messages[0]!.toolCalls![0]!.input as Record<
      string,
      unknown
    >;

    expect(input.note).toBe(`loop ${REPLACEMENT}`);
    expect(input.self).toBe(cyclic);
  });

  it("只替换字符串值，不处理对象的键", () => {
    const key = `key ${LONE_HIGH}`;
    const request = createRequest({
      messages: [
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "call_1", name: "js", input: { [key]: `value ${LONE_HIGH}` } }],
        },
      ],
    });

    const input = toWellFormedModelRequest(request).messages[0]!.toolCalls![0]!.input;

    expect(input).toEqual({ [key]: `value ${REPLACEMENT}` });
  });
});

function createRequest(
  fields: Pick<AiSdkModelTextRequest, "messages"> & Partial<AiSdkModelTextRequest>,
): AiSdkModelTextRequest {
  return {
    abortSignal: new AbortController().signal,
    metadata: { querySource: "main_turn" },
    ...fields,
  };
}

function jsTool(): ModelToolContract {
  return {
    name: "js",
    description: "run",
    inputSchema: { type: "object", properties: { code: { type: "string" } } },
  };
}

function captureLogger() {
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
  return { logger, warnings };
}
