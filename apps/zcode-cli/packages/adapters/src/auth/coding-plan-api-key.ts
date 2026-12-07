import { AsyncLocalStorage } from "node:async_hooks";
import {
  isHttpClientPortError,
  type HttpClientPort,
  type HttpClientRunOptions,
  type TraceContext,
} from "@zcode/contracts";
import {
  ProjectAccessTokenClient,
  ProjectAccessTokenError,
  ProjectAccessTokenHttpStatusError,
  ProjectAccessTokenTransientError,
  projectAccessTokenRetryAfterMs,
  resolveBigModelApiOrigin,
  type ProjectAccessTokenMaterial,
} from "@zcode/shared";

const PROJECT_TOKEN_REQUEST_TIMEOUT_MS = 15_000;
const ZAI_API_HOST = "https://api.z.ai";
export type CodingPlanFamily = "bigmodel" | "zai";
export interface CodingPlanApiKeyResolverOptions {
  httpClient: HttpClientPort;
  trace?: TraceContext;
  locationStore?: {
    load(key: string): Promise<string | null>;
    save(key: string, value: string): Promise<void>;
    delete(key: string): Promise<void>;
  };
  observe?(event: { family: string; stage: "resolve"; code: string }): void;
}
export interface ResolveCodingPlanApiKeyInput {
  accessToken: string;
  family: CodingPlanFamily;
  accountIdentity?: string;
  rejectedProjectTokenFingerprint?: string;
  trace?: TraceContext;
}
export interface CodingPlanApiKeyResolver {
  resolve(input: ResolveCodingPlanApiKeyInput, options?: HttpClientRunOptions): Promise<string>;
  resolveMaterial(
    input: ResolveCodingPlanApiKeyInput,
    options?: HttpClientRunOptions,
  ): Promise<ProjectAccessTokenMaterial>;
  clear(): void;
}
export class CodingPlanApiKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CodingPlanApiKeyError";
  }
}

async function requestTokenJson(
  httpClient: HttpClientPort,
  url: string,
  init: RequestInit,
  runOptions?: HttpClientRunOptions,
  trace?: TraceContext,
): Promise<unknown> {
  const response = await httpClient
    .request(
      {
        url,
        method: init.method === "POST" ? "POST" : "GET",
        headers: Object.fromEntries(new Headers(init.headers)),
        ...(typeof init.body === "string" ? { body: new TextEncoder().encode(init.body) } : {}),
        maxResponseBytes: 64 * 1024,
        timeoutMs: PROJECT_TOKEN_REQUEST_TIMEOUT_MS,
        trace,
      },
      runOptions,
    )
    .catch((error: unknown) => {
      if (isHttpClientPortError(error) && error.code === "network_error")
        throw new ProjectAccessTokenTransientError({ kind: "network" });
      if (isHttpClientPortError(error) && error.code === "timeout")
        throw new ProjectAccessTokenTransientError({ kind: "timeout" });
      throw error;
    });
  if (response.status === 404) return { code: 404 };
  if (response.status === 429 || (response.status >= 500 && response.status < 600))
    throw new ProjectAccessTokenTransientError({
      kind: "http",
      status: response.status,
      ...(response.status === 429
        ? {
            retryAfterMs: projectAccessTokenRetryAfterMs(
              new Headers(response.headers).get("retry-after"),
            ),
          }
        : {}),
    });
  // Bug 原因（ZCT-2111046389485834240）：非临时状态与 2xx 非 JSON 过去都落成
  // project_token_request_failed，无法区分鉴权拒绝与响应损坏。只保留状态码/固定码，不带响应体。
  if (response.status < 200 || response.status >= 300)
    throw new ProjectAccessTokenHttpStatusError(response.status);
  try {
    return JSON.parse(new TextDecoder().decode(response.body)) as unknown;
  } catch {
    throw new ProjectAccessTokenError("project_token_invalid_response");
  }
}

/** 只由主动登录调用。业务 token 与桌面端共用同一个加密存储字段。 */
export async function exchangeZaiBusinessToken(
  httpClient: HttpClientPort,
  oauthToken: string,
  signal?: AbortSignal,
): Promise<string> {
  try {
    signal?.throwIfAborted();
    const response = (await requestTokenJson(
      httpClient,
      `${ZAI_API_HOST}/api/auth/z/login`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: oauthToken }),
      },
      { signal },
    )) as {
      code?: unknown;
      success?: boolean;
      data?: { access_token?: unknown; accessToken?: unknown };
    } | null;
    signal?.throwIfAborted();
    const data = response?.data;
    const token = [data?.access_token, data?.accessToken]
      .find((value): value is string => typeof value === "string" && Boolean(value.trim()))
      ?.trim();
    if (
      response?.success !== false &&
      (response?.code == null ||
        ([0, 200, "0", "200"] as readonly unknown[]).includes(response.code)) &&
      token
    )
      return token;
  } catch {
    signal?.throwIfAborted();
  }
  // 上游登录响应可能包含凭据，只暴露固定错误。
  throw new CodingPlanApiKeyError("project_token_login_failed");
}

/** 运行时只签发 PAT。Z.AI 的 accessToken 是已保存的业务凭据。 */
export function createCodingPlanApiKeyResolver(
  options: CodingPlanApiKeyResolverOptions,
): CodingPlanApiKeyResolver {
  const execution = new AsyncLocalStorage<{
    context?: HttpClientRunOptions["context"];
    trace?: TraceContext;
  }>();
  const client = new ProjectAccessTokenClient({
    request: (url, init) =>
      requestTokenJson(
        options.httpClient,
        url,
        init,
        { context: execution.getStore()?.context },
        execution.getStore()?.trace ?? options.trace,
      ),
    observe: options.observe,
    locationStore: options.locationStore,
  });
  const resolveForCaller = (
    input: ResolveCodingPlanApiKeyInput,
    runOptions?: HttpClientRunOptions,
  ) =>
    waitForProjectToken(
      () =>
        execution.run(
          {
            // 单飞属于鉴权 owner，不继承会话信号；只保留观测上下文。
            context: runOptions?.context
              ? { trace: runOptions.context.trace, logger: runOptions.context.logger }
              : undefined,
            trace: input.trace ?? runOptions?.context?.trace,
          },
          () =>
            client.resolve({
              origin: input.family === "zai" ? ZAI_API_HOST : resolveBigModelApiOrigin(process.env),
              family: input.family,
              loginToken: input.accessToken,
              accountId: input.accountIdentity ?? input.family,
              personalProjectSelection: "default",
              rejectedProjectTokenFingerprint: input.rejectedProjectTokenFingerprint,
            }),
        ),
      runOptions?.signal,
    );
  return {
    resolveMaterial: resolveForCaller,
    async resolve(input, runOptions) {
      const value = await resolveForCaller(input, runOptions);
      return value.token;
    },
    clear() {
      client.clear();
    },
  };
}

/** 仅取消当前调用方的等待；底层 Promise 始终有拒绝处理器，不误伤共享换证。 */
async function waitForProjectToken<T>(run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return run();
  signal.throwIfAborted();
  const value = await new Promise<T>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    const onAbort = () => {
      cleanup();
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve()
      .then(() => {
        signal.throwIfAborted();
        return run();
      })
      .then(
        (result) => {
          cleanup();
          resolve(result);
        },
        (error: unknown) => {
          cleanup();
          reject(error);
        },
      );
  });
  signal.throwIfAborted();
  return value;
}
