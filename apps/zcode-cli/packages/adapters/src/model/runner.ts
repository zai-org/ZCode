import type { ModelRequestSecurityState } from "./request-security.js";
// ============================================================
// Vercel AI SDK model runner
// ============================================================

import {
  ModelErrorCode,
  ModelProtocolError,
  getCurrentModelInvocationContext,
} from "@zcode/contracts";
import type {
  Logger,
  Model,
  ModelOptions,
  ModelRequestAuth,
  ModelRequestDependencies,
  ModelRequestAuthSourceInput,
  ModelStatusSink,
  ModelStreamEvent,
  ModelTextResult,
  ModelToolContract,
} from "@zcode/contracts";
import type { RegistryModelConfig, RegistryProviderConfig } from "@zcode/provider";
import {
  AiSdkModelExecution,
  type AiSdkResolvedModel,
  type AiSdkNetworkConfig,
  type AiSdkModelExecutionConfig,
  type EnvRecord,
} from "./model-execution.js";
import {
  resolveAiSdkModelRetryOptions,
  type AiSdkModelRetryOptions,
  type ResolvedAiSdkModelRetryOptions,
} from "./retry-policy.js";
import { resolveRetryOptionsForBudget } from "./retry-budget.js";
import { DEFAULT_MODEL_STREAM_IDLE_TIMEOUT_MS } from "./stream-idle-timeout.js";
import { runGenerateText } from "./runner-generate.js";
import { runStreamText } from "./runner-stream.js";
import {
  normalizeGoogleReplayHistory,
  normalizeOpenAiReasoningHistory,
  normalizeReasoningHistory,
} from "./reasoning-history-normalization.js";
import {
  defaultRuntime,
  type AiSdkModelRuntime,
  type AiSdkModelTextRequest,
  type ResolvedAiSdkModel,
} from "./runner-runtime.js";
import { resolveModelRequestCapabilities } from "./tool-search.js";
import { createModel, type ModelExecutionRequest } from "./model.js";
import { refreshOffPeakRequestAuth } from "./off-peak-request-auth.js";

export type { AiSdkModelRetryOptions } from "./retry-policy.js";
export type {
  AiSdkGenerateTextOptions,
  AiSdkGenerateTextResult,
  AiSdkModelRuntime,
  AiSdkModelTextRequest,
  AiSdkStreamTextOptions,
  AiSdkStreamTextResult,
} from "./runner-runtime.js";
export { normalizeUsage, toModelStreamEvent } from "./runner-normalization.js";

export interface AiSdkModelAdapterOptions {
  /** 注入请求观测或测试传输，仍经过现有代理、协议及参数映射链。 */
  transport?: typeof globalThis.fetch;
  observeTransport?: (transport: typeof globalThis.fetch) => typeof globalThis.fetch;
  defaultHeaders?: AiSdkModelExecutionConfig["defaultHeaders"];
  requestSecurityState?: ModelRequestSecurityState;
  endpointRoutingPort?: import("@zcode/contracts").ProviderEndpointRoutingPort;
  network?: AiSdkNetworkConfig;
  runtime?: AiSdkModelRuntime;
  env?: EnvRecord;
  debugDir?: string;
  logger?: Logger;
  retry?: AiSdkModelRetryOptions;
  statusSink?: ModelStatusSink;
  streamIdleTimeoutMs?: number;
  modelIoFullRetentionEnabled?: boolean;
}

export interface CreateAiSdkModelOptions {
  providerId: string;
  modelId: string;
  providerConfig: RegistryProviderConfig;
  modelConfig: RegistryModelConfig;
  displayName?: string;
  options?: ModelOptions;
  requestDependencies?: ModelRequestDependencies;
}

export class AiSdkModelAdapter {
  private readonly execution: AiSdkModelExecution;
  private readonly runtime: AiSdkModelRuntime;
  private readonly env: EnvRecord;
  private readonly debugDir?: string;
  private readonly logger?: Logger;
  private readonly retry: ResolvedAiSdkModelRetryOptions;
  private statusSink?: ModelStatusSink;
  private readonly streamIdleTimeoutMs: number;
  private modelIoFullRetentionEnabled: boolean;

  constructor(options: AiSdkModelAdapterOptions) {
    this.execution = new AiSdkModelExecution(
      {
        defaultHeaders: options.defaultHeaders,
        ...(options.endpointRoutingPort
          ? { endpointRoutingPort: options.endpointRoutingPort }
          : {}),
        ...(options.network ? { network: options.network } : {}),
        ...(options.env ? { env: options.env } : {}),
      },
      {
        ...(options.transport ? { transport: options.transport } : {}),
        ...(options.observeTransport ? { observeTransport: options.observeTransport } : {}),
        ...(options.requestSecurityState
          ? { requestSecurityState: options.requestSecurityState }
          : {}),
        ...(options.logger ? { logger: options.logger } : {}),
      },
    );
    this.runtime = options.runtime ?? defaultRuntime;
    this.env = options.env ?? process.env;
    this.debugDir = options.debugDir;
    this.logger = options.logger;
    this.retry = resolveAiSdkModelRetryOptions(options.retry, this.env);
    this.statusSink = options.statusSink;
    this.streamIdleTimeoutMs = options.streamIdleTimeoutMs ?? DEFAULT_MODEL_STREAM_IDLE_TIMEOUT_MS;
    this.modelIoFullRetentionEnabled = options.modelIoFullRetentionEnabled ?? false;
  }

  setModelIoFullRetentionEnabled(enabled: boolean): void {
    this.modelIoFullRetentionEnabled = enabled;
  }

  addStatusSink(sink: ModelStatusSink): void {
    const current = this.statusSink;
    if (!current || current === sink) {
      this.statusSink = sink;
      return;
    }
    this.statusSink = {
      async publish(event) {
        // 多个 sink 必须独立执行：任一 sink 失败不得连带影响其他 sink，
        // 也不能阻塞原有调用链。
        const results = await Promise.allSettled([
          Promise.resolve().then(() => current.publish(event)),
          Promise.resolve().then(() => sink.publish(event)),
        ]);
        const failed = results.find(
          (result): result is PromiseRejectedResult => result.status === "rejected",
        );
        if (failed) throw failed.reason;
      },
    };
  }

  createModel(options: CreateAiSdkModelOptions): Model {
    const boundResolution = this.execution.bindModel({
      providerId: options.providerId,
      modelId: options.modelId,
      providerConfig: options.providerConfig,
      supportsJsonSchemaOutput: options.modelConfig.properties.supportsJsonSchemaOutput,
      optionSpecs: options.modelConfig.optionSpecs,
    });
    const properties = options.modelConfig.properties;
    const resolved = {
      ...boundResolution.resolved,
      properties,
      ...(options.providerConfig.access.type === "zhipu-account"
        ? { accountAccess: options.providerConfig.access }
        : {}),
    };
    const optionSpecs = options.modelConfig.optionSpecs;
    const toLegacyRequest = (request: ModelExecutionRequest): AiSdkModelTextRequest => {
      const context = getCurrentModelInvocationContext();
      const {
        refreshRuntimeHeadersBeforeAttempt: contextRefreshRuntimeHeadersBeforeAttempt,
        ...invocationContext
      } = context ?? {};
      const shouldAttachReasoningTelemetry = request.options.reasoningLevel !== undefined;
      const selectedReasoningLevel = request.options.reasoningLevel;
      const requestAuthDependency = options.requestDependencies?.requestAuth;
      // Bug 根因：加速卡（highspeed）与 Off-Peak 同为 Coding Plan 派生模式，本轮动态鉴权
      // （zcode JWT + Coding Plan 双 JWT + X-Highspeed-Card-ID，见 docs/highspeed/highspeed-card-spec.md
      // §2.2）经 modelExecution.requestAuth 下发到执行作用域 Source。若门禁只认 off-peak，highspeed
      // 会落到下面的账号 runtime-header 刷新分支，把整包 requestAuth（含卡 ID）丢弃，加速请求因缺卡 ID/
      // 错误鉴权被 /api/v1/highspeed 网关判 401。两种派生免签模式必须同样消费执行作用域 Source。
      const requestAuthRequired =
        options.providerConfig.access.type === "zhipu-account" &&
        (options.providerConfig.access.mode === "off-peak" ||
          options.providerConfig.access.mode === "highspeed");
      // 调用级 runtime header Port 只服务绑定完整 Account Access 的账号型 Model；
      // 普通 API-key Model 若也消费该 Port，会把静态鉴权误送到 Host 刷新并在请求前失败。
      // 派生模式保留执行作用域票据/卡身份；Off-Peak 的 PAT 仍逐请求向原账号 owner 刷新。
      const refreshRuntimeHeadersBeforeAttempt = requestAuthRequired
        ? async (input: ModelRequestAuthSourceInput) => {
            const requestAuth = await requestAuthDependency?.source?.resolve(input);
            if (!hasRequestAuth(requestAuth)) {
              throw new ModelProtocolError(
                ModelErrorCode.ModelRequestAuthMissing,
                `Model request auth is unavailable: ${resolved.providerId}/${resolved.modelId}`,
              );
            }
            const refreshedAuth =
              options.providerConfig.access.type === "zhipu-account" &&
              options.providerConfig.access.mode === "off-peak"
                ? await refreshOffPeakRequestAuth({
                    auth: requestAuth,
                    input,
                    accountAccess: options.providerConfig.access,
                    refresh: contextRefreshRuntimeHeadersBeforeAttempt,
                  })
                : requestAuth;
            return { headersApplied: true, requestAuth: refreshedAuth };
          }
        : options.providerConfig.access.type === "zhipu-account"
          ? (contextRefreshRuntimeHeadersBeforeAttempt ??
            (async () => {
              throw new ModelProtocolError(
                ModelErrorCode.ModelRequestAuthMissing,
                `Account model request auth is unavailable: ${resolved.providerId}/${resolved.modelId}`,
              );
            }))
          : undefined;
      return {
        toolSearchEnabled: request.toolSearchEnabled,
        messages: request.messages,
        tools: request.tools,
        responseJsonSchema: request.responseJsonSchema,
        abortSignal: request.abortSignal,
        maxOutputTokens: request.options.maxOutputTokens,
        ...invocationContext,
        ...(shouldAttachReasoningTelemetry
          ? {
              modelCall: {
                ...invocationContext.modelCall,
                reasoning: {
                  ...invocationContext.modelCall?.reasoning,
                  // 过去按 none/off 等档位名称猜测 enabled/disabled，导致 Telemetry
                  // 把 Provider 方言当成统一语义。这里只记录请求实际选择的公开档位。
                  ...(selectedReasoningLevel ? { requestedLevel: selectedReasoningLevel } : {}),
                },
              },
            }
          : {}),
        ...(refreshRuntimeHeadersBeforeAttempt
          ? {
              refreshRuntimeHeadersBeforeAttempt: (input) =>
                refreshRuntimeHeadersBeforeAttempt({
                  ...input,
                  ...(options.providerConfig.access.type === "zhipu-account"
                    ? { accountAccess: options.providerConfig.access }
                    : {}),
                }),
            }
          : {}),
      };
    };
    const resolveForRequest = (
      request: AiSdkModelTextRequest,
      optionValues: Required<ModelOptions>,
    ): ((requestAuth?: ModelRequestAuth) => ResolvedAiSdkModel) => {
      const maxOutputTokens = requireMaxOutputTokens(optionValues);
      return request.refreshRuntimeHeadersBeforeAttempt
        ? (requestAuth) => ({
            ...assertSameBoundModel(
              resolved,
              boundResolution.resolveRequest({
                options: {
                  maxOutputTokens,
                  reasoningLevel: optionValues.reasoningLevel,
                },
                requestAuth,
              }),
            ),
            properties,
            ...(options.providerConfig.access.type === "zhipu-account"
              ? { accountAccess: options.providerConfig.access }
              : {}),
          })
        : () => ({
            ...boundResolution.resolveRequest({
              options: {
                maxOutputTokens,
                reasoningLevel: optionValues.reasoningLevel,
              },
            }),
            properties,
            ...(options.providerConfig.access.type === "zhipu-account"
              ? { accountAccess: options.providerConfig.access }
              : {}),
          });
    };
    return createModel({
      requestCapabilities: resolveModelRequestCapabilities(
        options.providerConfig.api.type,
        options.providerConfig.access,
      ),
      providerId: resolved.providerId,
      modelId: resolved.modelId,
      displayName: options.displayName,
      properties,
      optionSpecs: {
        maxOutputTokens: optionSpecs.maxOutputTokens,
        reasoningLevel: optionSpecs.reasoningLevel,
      },
      options: options.options,
      executor: {
        generateText: (request) => {
          const legacyRequest = toLegacyRequest(request);
          return this.generateTextWithResolved(
            legacyRequest,
            resolved,
            resolveForRequest(legacyRequest, request.options),
          );
        },
        streamText: (request) => {
          const legacyRequest = toLegacyRequest(request);
          return this.streamTextWithResolved(
            legacyRequest,
            resolved,
            resolveForRequest(legacyRequest, request.options),
          );
        },
      },
    });
  }

  private generateTextWithResolved(
    request: AiSdkModelTextRequest,
    resolved: ResolvedAiSdkModel,
    resolveModel: () => ResolvedAiSdkModel,
  ): Promise<ModelTextResult> {
    const projectedRequest = this.projectLogicalRequest(request, resolved);
    return runGenerateText({
      debugDir: this.debugDir,
      env: this.env,
      logger: this.logger,
      request: projectedRequest,
      resolveModel,
      resolved,
      retry: resolveRetryOptionsForBudget(this.retry, projectedRequest.modelRetryBudget),
      runtime: this.runtime,
      statusSink: this.statusSink,
      modelIoFullRetentionEnabled: this.modelIoFullRetentionEnabled,
    });
  }

  private async *streamTextWithResolved(
    request: AiSdkModelTextRequest,
    resolved: ResolvedAiSdkModel,
    resolveModel: () => ResolvedAiSdkModel,
  ): AsyncGenerator<ModelStreamEvent> {
    const projectedRequest = this.projectLogicalRequest(request, resolved);
    yield* runStreamText({
      debugDir: this.debugDir,
      env: this.env,
      logger: this.logger,
      request: projectedRequest,
      resolveModel,
      resolved,
      // single-attempt 预算（带 selectionFallback 的执行作用域句柄）把 maxAttempts 收敛为 1。
      retry: resolveRetryOptionsForBudget(this.retry, projectedRequest.modelRetryBudget),
      runtime: this.runtime,
      statusSink: this.statusSink,
      streamIdleTimeoutMs: this.streamIdleTimeoutMs,
      modelIoFullRetentionEnabled: this.modelIoFullRetentionEnabled,
    });
  }

  /** 逻辑请求入口：每次逻辑请求只投影一次，adapter 内的物理重试复用这份结果。 */
  private projectLogicalRequest(
    request: AiSdkModelTextRequest,
    resolved: ResolvedAiSdkModel,
  ): AiSdkModelTextRequest {
    return projectRequestHistory(toWellFormedModelRequest(request, this.logger), resolved);
  }
}

function requireMaxOutputTokens(options: ModelOptions): number {
  if (options.maxOutputTokens === undefined) {
    throw new ModelProtocolError(
      ModelErrorCode.InvalidModelRequest,
      "maxOutputTokens requires an explicit request value",
    );
  }
  return options.maxOutputTokens;
}

function hasRequestAuth(
  requestAuth: ModelRequestAuth | undefined,
): requestAuth is ModelRequestAuth {
  if (requestAuth?.apiKey?.trim()) return true;
  return Object.values(requestAuth?.headers ?? {}).some((value) => value.trim().length > 0);
}

function assertSameBoundModel(
  bound: ResolvedAiSdkModel,
  refreshed: AiSdkResolvedModel,
): AiSdkResolvedModel {
  if (bound.providerId !== refreshed.providerId || bound.modelId !== refreshed.modelId) {
    throw new Error("Runtime header refresh changed the bound model identity.");
  }
  return refreshed;
}

function projectRequestHistory(
  request: AiSdkModelTextRequest,
  resolved: ResolvedAiSdkModel,
): AiSdkModelTextRequest {
  const targetModel = { providerId: resolved.providerId, modelId: resolved.modelId };
  if (resolved.providerKind === "openai") {
    const messages = normalizeOpenAiReasoningHistory(request.messages, targetModel);
    return messages === request.messages ? request : { ...request, messages };
  }
  if (resolved.providerKind === "google") {
    const messages = normalizeGoogleReplayHistory(request.messages, targetModel);
    return messages === request.messages ? request : { ...request, messages };
  }
  if (resolved.providerKind !== "anthropic") return request;

  // 结构归一化过去位于每次物理请求都会经过的 serializer，签名修复重试
  // 因而会再次删除上一轮刚补出的 assistant 占位并合并 user。逻辑请求入口只投影一次，
  // 后续 attempt 只能复用或从这份 request-local history 派生。
  const messages = normalizeReasoningHistory(request.messages, targetModel);
  return messages === request.messages ? request : { ...request, messages };
}

const LONE_SURROGATE_SANITIZED_EVENT = "model.request.lone_surrogate_sanitized";

interface WellFormedCounter {
  replacedStrings: number;
}

type WellFormedContainer = Record<string | number, unknown>;

interface WellFormedFrame {
  readonly source: WellFormedContainer;
  /** 普通对象的键；数组按下标遍历，不预先生成键。 */
  readonly keys: readonly string[] | undefined;
  readonly size: number;
  /** 本节点在父节点里的键或下标；根节点没有。 */
  readonly keyInParent: string | number | undefined;
  next: number;
  copy: WellFormedContainer | undefined;
}

/**
 * 把出站请求里的孤立 UTF-16 代理项替换为 U+FFFD（docs/design/v2/model/README.md §3.3.1）。
 *
 * 修复原因：网页文本、模型在 node_repl 代码里写的 slice() 等外部输入会把 emoji 切成半个代理对，
 * JSON.stringify 把它写成 `\udXXX`，严格解析的网关整包拒绝（400 "no low surrogate in string"，
 * 不可重试）。这段内容已经落盘，之后每一轮和 compact 都带着它，会话无法继续。
 * 截断点无法穷举（模型写的代码不受控），所以在逻辑请求入口统一处理整份历史。
 * 只生成发送用的副本：没有变化的分支复用原对象，不写回 history；替换结果确定，不破坏缓存前缀。
 *
 * 只供 adapter 内部和测试使用：导出是为了测试引用复用等线上看不到的行为，经 `index.ts` 的
 * `export *` 对外可见，其他包不要直接调用，模型请求统一经过 `AiSdkModelAdapter`。
 */
export function toWellFormedModelRequest(
  request: AiSdkModelTextRequest,
  logger?: Logger,
): AiSdkModelTextRequest {
  const counter: WellFormedCounter = { replacedStrings: 0 };
  const messages = toWellFormedValue(request.messages, counter);
  const tools = toWellFormedTools(request.tools, counter);
  const responseJsonSchema = toWellFormedValue(request.responseJsonSchema, counter);
  if (counter.replacedStrings === 0) return request;

  const querySource = request.metadata?.querySource;
  logger?.warn("Model request contained unpaired UTF-16 surrogates; replaced with U+FFFD", {
    event: LONE_SURROGATE_SANITIZED_EVENT,
    ...(typeof querySource === "string" ? { querySource } : {}),
    replacedStrings: counter.replacedStrings,
  });
  return {
    ...request,
    messages,
    ...(tools === undefined ? {} : { tools }),
    ...(responseJsonSchema === undefined ? {} : { responseJsonSchema }),
  };
}

function toWellFormedTools(
  tools: ModelToolContract[] | undefined,
  counter: WellFormedCounter,
): ModelToolContract[] | undefined {
  if (!tools) return tools;
  let copy: ModelToolContract[] | undefined;
  for (const [index, tool] of tools.entries()) {
    const next = toWellFormedTool(tool, counter);
    if (next !== tool) (copy ??= [...tools])[index] = next;
  }
  return copy ?? tools;
}

/** 只检查发给 provider 的字段，与 tool-transform.ts 一致；outputSchema 等字段原样保留。 */
function toWellFormedTool(tool: ModelToolContract, counter: WellFormedCounter): ModelToolContract {
  const name = toWellFormedValue(tool.name, counter);
  const description = toWellFormedValue(tool.description, counter);
  const inputSchema = toWellFormedValue(tool.inputSchema, counter);
  if (name === tool.name && description === tool.description && inputSchema === tool.inputSchema) {
    return tool;
  }
  return { ...tool, name, inputSchema, ...(description === undefined ? {} : { description }) };
}

/**
 * 用显式栈做后序遍历。评审发现递归版本在约 2900 层嵌套时栈溢出，迭代后检查本身不受调用栈限制。
 * 写时复制：节点第一次要改时才浅拷贝，子节点处理完再把副本挂到父节点的副本上，所以只有改动路径上的
 * 节点是新对象。不用 structuredClone 复制整份请求：它遇到函数、URL 会抛错，而且要复制全部内容。
 * 当前路径上已出现的对象（循环引用）不再进入，保持原引用，避免死循环；之后的序列化照旧报错。
 * 当前路径用集合记录：评审实测逐层比较栈在 2 万层时要 275 ms，集合只要约 1.5 ms。
 * 不成环的多处引用不在当前路径上，每处都会处理。
 */
function toWellFormedValue<T>(root: T, counter: WellFormedCounter): T {
  if (typeof root === "string") return toWellFormedString(root, counter) as T;
  if (!isWellFormedContainer(root)) return root;
  const stack: WellFormedFrame[] = [createWellFormedFrame(root, undefined)];
  const onPath = new Set<WellFormedContainer>([root]);
  let result: WellFormedContainer = root;
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    if (frame.next < frame.size) {
      const key = frame.keys ? frame.keys[frame.next]! : frame.next;
      frame.next += 1;
      const value = frame.source[key];
      if (typeof value === "string") {
        const next = toWellFormedString(value, counter);
        if (next !== value) ensureWellFormedCopy(frame)[key] = next;
      } else if (isWellFormedContainer(value) && !onPath.has(value)) {
        stack.push(createWellFormedFrame(value, key));
        onPath.add(value);
      }
      continue;
    }
    stack.pop();
    onPath.delete(frame.source);
    if (frame.copy === undefined) continue;
    const parent = stack.at(-1);
    if (parent) ensureWellFormedCopy(parent)[frame.keyInParent!] = frame.copy;
    else result = frame.copy;
  }
  return result as T;
}

function toWellFormedString(value: string, counter: WellFormedCounter): string {
  if (value.isWellFormed()) return value;
  counter.replacedStrings += 1;
  return value.toWellFormed();
}

function createWellFormedFrame(
  source: WellFormedContainer,
  keyInParent: string | number | undefined,
): WellFormedFrame {
  if (Array.isArray(source)) {
    return { source, keys: undefined, size: source.length, keyInParent, next: 0, copy: undefined };
  }
  const keys = Object.keys(source);
  return { source, keys, size: keys.length, keyInParent, next: 0, copy: undefined };
}

function ensureWellFormedCopy(frame: WellFormedFrame): WellFormedContainer {
  if (frame.copy === undefined) {
    // slice 保留数组长度和空位；Object.assign([], …) 会丢掉尾部空位。数组按下标读写，
    // 运行时满足 WellFormedContainer，只是 Array 接口没有字符串索引签名，需要转换类型。
    frame.copy = Array.isArray(frame.source)
      ? (frame.source.slice() as unknown as WellFormedContainer)
      : { ...frame.source };
  }
  return frame.copy;
}

/** 只进入数组和普通对象；Uint8Array 等二进制和其他类实例原样保留，即使实例字段里有孤立代理项。 */
function isWellFormedContainer(value: unknown): value is WellFormedContainer {
  if (Array.isArray(value)) return true;
  if (value === null || typeof value !== "object") return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
