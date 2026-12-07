import type { LanguageModelUsage, TextStreamPart, ToolSet } from "ai";
import type {
  Logger,
  ModelReasoningContentBlock,
  ModelSource,
  ModelStreamEvent,
  ModelTextContentBlock,
  ModelTextResult,
  ModelToolResult,
  ModelUsage,
} from "@zcode/contracts";
import { normalizeModelToolInput } from "./tool-input-normalization.js";
import type { AiSdkGenerateTextResult } from "./runner-runtime.js";
import { asRecord, isRecord, numberProperty, stringProperty } from "./runner-record.js";
import { normalizeModelToolName } from "./tool-call-validation.js";

export function normalizeUsage(usage?: Partial<LanguageModelUsage>): ModelUsage {
  const rawUsage = isRecord(usage?.raw) ? usage.raw : undefined;
  const rawServerToolUse = isRecord(rawUsage?.server_tool_use)
    ? rawUsage.server_tool_use
    : undefined;
  const webSearchRequests = numberProperty(rawServerToolUse, "web_search_requests");
  const webFetchRequests = numberProperty(rawServerToolUse, "web_fetch_requests");

  return {
    inputTokens: usage?.inputTokens,
    outputTokens: usage?.outputTokens,
    totalTokens: usage?.totalTokens,
    cacheReadTokens: usage?.inputTokenDetails?.cacheReadTokens,
    cacheWriteTokens: usage?.inputTokenDetails?.cacheWriteTokens,
    reasoningTokens: usage?.outputTokenDetails?.reasoningTokens,
    ...(webSearchRequests !== undefined || webFetchRequests !== undefined
      ? {
          serverToolUse: {
            webFetchRequests,
            webSearchRequests,
          },
        }
      : {}),
  };
}

export function normalizeReasoning(
  reasoning?: readonly {
    providerMetadata?: unknown;
    text?: string;
    type?: string;
  }[],
): ModelReasoningContentBlock[] | undefined {
  if (!reasoning || reasoning.length === 0) {
    return undefined;
  }

  return reasoning
    .filter((part) => part.type === "reasoning" && typeof part.text === "string")
    .map((part) => ({
      type: "reasoning",
      text: part.text!,
      providerOptions: isRecord(part.providerMetadata) ? part.providerMetadata : undefined,
    }));
}

/**
 * 非流式结果按 AI SDK `result.content` 的顺序给 reasoning、text、tool-call 编号
 * （docs/design/v2/model/assistant-block-order.md），跳过 tool-result、source、file 等其他类型。
 * 与已规范化的 text / reasoning / toolCalls 对不上时不编号，按旧数据处理。
 */
export function orderGeneratedContent(
  result: AiSdkGenerateTextResult,
  normalized: {
    text: string;
    reasoning?: ModelReasoningContentBlock[];
    toolCalls?: ModelTextResult["toolCalls"];
  },
): ModelTextContentBlock[] | undefined {
  const content = (result as unknown as { content?: unknown[] }).content;
  if (!Array.isArray(content)) return undefined;
  const reasoning = normalized.reasoning ?? [];
  const toolCallById = new Map((normalized.toolCalls ?? []).map((call) => [call.id, call]));
  const textBlocks: ModelTextContentBlock[] = [];
  const reasoningIndices: number[] = [];
  const toolIndices = new Map<string, number>();
  let nextBlockIndex = 0;
  for (const part of content) {
    const record = asRecord(part);
    const type = stringProperty(record, "type");
    if (type === "reasoning" && typeof record?.text === "string") {
      reasoningIndices.push(nextBlockIndex++);
    } else if (type === "text" && typeof record?.text === "string") {
      const providerReplay = extractGoogleProviderReplay(record.providerMetadata);
      textBlocks.push({
        type: "text",
        text: record.text,
        blockIndex: nextBlockIndex++,
        ...(providerReplay ? { providerReplay } : {}),
      });
    } else if (type === "tool-call") {
      const toolCallId = stringProperty(record, "toolCallId");
      if (toolCallId) toolIndices.set(toolCallId, nextBlockIndex);
      nextBlockIndex++;
    }
  }
  if (
    reasoningIndices.length !== reasoning.length ||
    textBlocks.map((block) => block.text).join("") !== normalized.text ||
    toolIndices.size !== toolCallById.size ||
    [...toolCallById.keys()].some((id) => !toolIndices.has(id))
  ) {
    return undefined;
  }
  reasoning.forEach((block, index) => {
    block.blockIndex = reasoningIndices[index];
  });
  for (const [id, blockIndex] of toolIndices) toolCallById.get(id)!.blockIndex = blockIndex;
  return textBlocks;
}

export function toModelStreamEvent(chunk: TextStreamPart<ToolSet>): ModelStreamEvent | undefined {
  switch (chunk.type) {
    case "start":
      return {
        type: "start",
      };

    // 流式下 Gemini 把文字 thoughtSignature 放在 text-start / text-delta 上（text-end 不带），
    // 非流式结果放在文字 part 上；两处都只取 google 签名，其他 Provider 的事件保持原样。
    case "text-start": {
      const providerReplay = extractGoogleProviderReplay(chunk.providerMetadata);
      return {
        type: "text_start",
        id: chunk.id,
        ...(providerReplay ? { providerReplay } : {}),
      };
    }

    case "text-delta": {
      const providerReplay = extractGoogleProviderReplay(chunk.providerMetadata);
      return {
        type: "text_delta",
        id: chunk.id,
        text: chunk.text,
        ...(providerReplay ? { providerReplay } : {}),
      };
    }

    case "text-end": {
      // 只带 google 签名；其他 Provider 的事件保持原样（google-gemini-protocols.md §4）。
      const providerReplay = extractGoogleProviderReplay(chunk.providerMetadata);
      return {
        type: "text_end",
        id: chunk.id,
        ...(providerReplay ? { providerReplay } : {}),
      };
    }

    case "reasoning-start":
      return {
        type: "reasoning_start",
        id: chunk.id,
        providerMetadata: isRecord(chunk.providerMetadata) ? chunk.providerMetadata : undefined,
      };

    case "reasoning-delta":
      return {
        type: "reasoning_delta",
        id: chunk.id,
        text:
          stringProperty(asRecord(chunk), "delta") ?? stringProperty(asRecord(chunk), "text") ?? "",
        providerMetadata: isRecord(chunk.providerMetadata) ? chunk.providerMetadata : undefined,
      };

    case "reasoning-end":
      return {
        type: "reasoning_end",
        id: chunk.id,
        providerMetadata: isRecord(chunk.providerMetadata) ? chunk.providerMetadata : undefined,
      };

    case "tool-input-start": {
      const inputStartToolName = normalizeModelToolName(chunk.toolName, {
        providerExecuted: chunk.providerExecuted,
        source: "streamText",
        streamChunkType: chunk.type,
        toolCallId: chunk.id,
      });
      return {
        type: "tool_input_start",
        id: chunk.id,
        providerExecuted: chunk.providerExecuted,
        toolName: inputStartToolName,
      };
    }

    case "tool-input-delta":
      return {
        type: "tool_input_delta",
        id: chunk.id,
        delta: chunk.delta,
      };

    case "tool-input-end":
      return {
        type: "tool_input_end",
        id: chunk.id,
      };

    case "tool-call": {
      const providerReplay = extractGoogleProviderReplay(chunk.providerMetadata);
      return {
        type: "tool_call",
        toolCall: {
          id: chunk.toolCallId,
          // Final tool-call 的 name/input 由 assembler 统一校验和归一化。
          name: chunk.toolName,
          providerExecuted: chunk.providerExecuted,
          // 执行参数只取 AI SDK final tool-call，避免从展示用 delta 猜测输入，
          // 也避免 stream/model-io 多次解析并重复告警。
          input: chunk.input,
          // Gemini 当前轮 functionCall 缺签名会被 400，签名必须随调用保存并回放。
          ...(providerReplay ? { providerReplay } : {}),
        },
      };
    }

    // 只接 provider 在服务端执行的工具结果；本地工具结果由 core 自己执行产生。
    case "tool-result":
      return chunk.providerExecuted
        ? {
            type: "provider_tool_result",
            toolCallId: chunk.toolCallId,
            toolName: chunk.toolName,
            output: chunk.output,
            isError: false,
          }
        : undefined;

    case "tool-error":
      return chunk.providerExecuted
        ? {
            type: "provider_tool_result",
            toolCallId: chunk.toolCallId,
            toolName: chunk.toolName,
            output: chunk.error,
            isError: true,
          }
        : undefined;

    case "finish":
      return {
        type: "finish",
        finishReason: chunk.finishReason,
        providerMetadata: buildFinishProviderMetadata(chunk),
        usage: normalizeUsage(chunk.totalUsage),
      };

    case "error":
      return {
        type: "error",
        error: chunk.error,
      };

    default:
      return undefined;
  }
}

export function normalizeToolCalls(
  result: AiSdkGenerateTextResult,
  logger?: Logger,
): ModelTextResult["toolCalls"] {
  const toolCalls = (result as unknown as { toolCalls?: unknown[] }).toolCalls;
  if (!Array.isArray(toolCalls)) return undefined;

  return toolCalls.map((toolCall, index) => {
    const value = toolCall as {
      toolCallId?: string;
      id?: string;
      toolName?: string;
      name?: string;
      input?: unknown;
      args?: unknown;
      providerExecuted?: boolean;
      providerMetadata?: unknown;
    };
    const id = value.toolCallId ?? value.id ?? crypto.randomUUID();
    const providerReplay = extractGoogleProviderReplay(value.providerMetadata);
    const name = normalizeModelToolName(value.toolName ?? value.name, {
      providerExecuted: value.providerExecuted,
      source: "generateText",
      toolCallId: id,
      toolCallIndex: index,
    });

    return {
      id,
      name,
      providerExecuted: value.providerExecuted,
      // 上游会把 JSON "null" 转成原生 null；显式 null 不能被
      // nullish fallback 擦成旧版 args，否则 runtime 与 provider-visible input 漂移。
      input: normalizeModelToolInput(value.input !== undefined ? value.input : value.args, {
        logger,
        source: "generateText",
        toolName: name,
      }),
      ...(providerReplay ? { providerReplay } : {}),
    };
  });
}

export function normalizeToolResults(
  result: AiSdkGenerateTextResult,
  normalizedToolCalls?: ModelTextResult["toolCalls"],
): ModelToolResult[] | undefined {
  const toolResults = (result as unknown as { toolResults?: unknown[] }).toolResults;
  if (!Array.isArray(toolResults)) return undefined;
  const normalizedInputByToolCallId = new Map(
    (normalizedToolCalls ?? []).map((toolCall) => [toolCall.id, toolCall.input]),
  );

  const normalized = toolResults.map((toolResult) => {
    const value = toolResult as {
      toolCallId?: string;
      id?: string;
      toolName?: string;
      name?: string;
      input?: unknown;
      output?: unknown;
      result?: unknown;
      providerExecuted?: boolean;
      providerMetadata?: unknown;
    };

    const id = value.toolCallId ?? value.id ?? crypto.randomUUID();
    return {
      id,
      name: value.toolName ?? value.name ?? "unknown",
      // AI SDK 会为 invalid tool-call 生成携带原始 input 的 tool-error。
      // 复用同 id final call 的归一化结果，避免 malformed string/null 从 toolResults 泄漏。
      input: normalizedInputByToolCallId.has(id)
        ? normalizedInputByToolCallId.get(id)
        : value.input,
      output: value.output ?? value.result,
      providerExecuted: value.providerExecuted,
      providerMetadata: isRecord(value.providerMetadata)
        ? (value.providerMetadata as Record<string, unknown>)
        : undefined,
    };
  });

  return normalized.length > 0 ? normalized : undefined;
}

export function normalizeSources(result: AiSdkGenerateTextResult): ModelSource[] | undefined {
  const sources = (result as unknown as { sources?: unknown[] }).sources;
  if (!Array.isArray(sources)) return undefined;

  const normalized = sources
    .map((source): ModelSource | undefined => {
      if (!isRecord(source)) return undefined;
      const sourceType = stringProperty(source, "sourceType");
      if (sourceType !== "url" && sourceType !== "document") return undefined;

      return {
        type: "source",
        sourceType,
        id: stringProperty(source, "id"),
        url: stringProperty(source, "url"),
        title: stringProperty(source, "title"),
        mediaType: stringProperty(source, "mediaType"),
        filename: stringProperty(source, "filename"),
        providerMetadata: isRecord(source.providerMetadata)
          ? (source.providerMetadata as Record<string, unknown>)
          : undefined,
      };
    })
    .filter((source): source is ModelSource => source !== undefined);

  return normalized.length > 0 ? normalized : undefined;
}

function buildFinishProviderMetadata(
  chunk: TextStreamPart<ToolSet>,
): Record<string, unknown> | undefined {
  if (chunk.type !== "finish") return undefined;

  const record = asRecord(chunk);
  const providerMetadata = isRecord(record.providerMetadata) ? { ...record.providerMetadata } : {};
  const response = isRecord(record.response) ? record.response : undefined;
  const responseBody = response && isRecord(response.body) ? response.body : undefined;

  const merged = {
    ...providerMetadata,
    ...(response ? { response } : {}),
    ...(responseBody ?? {}),
    ...(record.rawFinishReason === undefined ? {} : { rawFinishReason: record.rawFinishReason }),
  };

  return Object.keys(merged).length > 0 ? merged : undefined;
}

/**
 * Gemini 签名回放（docs/design/v2/model/google-gemini-protocols.md §4）。
 *
 * 根因：Gemini generateContent 把 thoughtSignature 挂在 functionCall / 文字 part 上，当前轮 functionCall
 * 缺签名会被 400 拒绝（2026-12-01 实测）；Interactions 把 signature 挂在 thought / function_call step 上。
 * AI SDK 只负责放进 providerMetadata.google、再从 providerOptions.google 读回，中间的保存由我们负责。
 *
 * 只搬运 google 命名空间里的两个签名字段：其他 Provider 的 metadata（例如 Responses 的 itemId）
 * 若一起回放，会改变已有协议的请求。
 */
const GOOGLE_NAMESPACE = "google";
const GOOGLE_SIGNATURE_KEYS = ["thoughtSignature", "signature"] as const;

export type GoogleProviderReplay = { readonly google: Readonly<Record<string, string>> };

/** 从 AI SDK part 的 providerMetadata 中取出需要回放的 Google 签名；没有时返回 undefined。 */
export function extractGoogleProviderReplay(
  providerMetadata: unknown,
): GoogleProviderReplay | undefined {
  const google = isRecord(providerMetadata) ? providerMetadata[GOOGLE_NAMESPACE] : undefined;
  if (!isRecord(google)) return undefined;
  const signatures: Record<string, string> = {};
  for (const key of GOOGLE_SIGNATURE_KEYS) {
    const value = google[key];
    if (typeof value === "string" && value.length > 0) signatures[key] = value;
  }
  return Object.keys(signatures).length > 0 ? { google: signatures } : undefined;
}

/** 回放数据或推理 providerOptions 中是否含 Google 签名；用于跨模型清理。 */
export function hasGoogleSignature(providerOptions: unknown): boolean {
  return extractGoogleProviderReplay(providerOptions) !== undefined;
}

/** 删除 providerOptions 中的 Google 签名字段；其余命名空间与字段保持原样。 */
export function withoutGoogleSignature(
  providerOptions: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const google = providerOptions[GOOGLE_NAMESPACE];
  if (!isRecord(google)) return providerOptions;
  const rest = { ...google };
  for (const key of GOOGLE_SIGNATURE_KEYS) delete rest[key];
  const next: Record<string, unknown> = { ...providerOptions };
  if (Object.keys(rest).length > 0) next[GOOGLE_NAMESPACE] = rest;
  else delete next[GOOGLE_NAMESPACE];
  return Object.keys(next).length > 0 ? next : undefined;
}
