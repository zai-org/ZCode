import { randomUUID } from "node:crypto";
import type { WebSocket } from "ws";
import {
  CHROME_EXTENSION_PROTOCOL_VERSION,
  chromeExtensionInboundMessageSchema,
  chromeExtensionResultSchemas,
  type ChromeExtensionHello,
  type ChromeExtensionRequestMethod,
  type ChromeExtensionRequestParams,
  type ChromeExtensionRequestResults,
} from "./chromeExtensionProtocol.js";

/** 单条扩展请求的默认预算；与 host→main 的 30s 桥预算对齐，超时后由调用方决定是否标记 uncertain。 */
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** server 侧 WebSocket 心跳：连续两次收不到 pong 判定连接已死（扩展被禁用、Chrome 崩溃）。 */
const HEARTBEAT_INTERVAL_MS = 15_000;

export class ChromeExtensionRequestError extends Error {
  override name = "ChromeExtensionRequestError";
  constructor(
    message: string,
    readonly code: string | undefined,
    /** 请求已经发给扩展、结果未知（超时/断线）；动作类命令要按 uncertain 上报。 */
    readonly dispatched: boolean,
  ) {
    super(message);
  }
}

export interface ChromeExtensionRequestOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

interface PendingRequest {
  method: ChromeExtensionRequestMethod;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanup: () => void;
}

type EventListener = (event: string, params: unknown) => void;
type CloseListener = () => void;

/**
 * 一条已完成 hello 握手的扩展连接（一个 Chrome profile 里的一个扩展实例）。
 *
 * 只负责请求/响应关联、超时、取消与心跳；不理解 tab 或会话语义。
 */
export class ChromeExtensionConnection {
  readonly id = randomUUID();
  readonly #socket: WebSocket;
  readonly #pending = new Map<number, PendingRequest>();
  readonly #eventListeners = new Set<EventListener>();
  readonly #closeListeners = new Set<CloseListener>();
  readonly #heartbeat: ReturnType<typeof setInterval>;
  #nextRequestId = 1;
  #awaitingPong = 0;
  #closed = false;
  #closeReason: string | undefined;

  constructor(
    socket: WebSocket,
    readonly hello: ChromeExtensionHello,
  ) {
    this.#socket = socket;
    socket.on("message", (data) => this.#onMessage(data.toString()));
    socket.on("pong", () => {
      this.#awaitingPong = 0;
    });
    socket.on("close", (code, reason) => {
      this.#closeReason = `${code}${reason.length > 0 ? ` ${reason.toString()}` : ""}`;
      this.#onClose();
    });
    socket.on("error", (error) => {
      this.#closeReason = `error ${error.message}`;
      this.#onClose();
    });
    this.#heartbeat = setInterval(() => {
      if (this.#awaitingPong >= 2) {
        this.#closeReason = "heartbeat timeout";
        socket.terminate();
        return;
      }
      this.#awaitingPong += 1;
      try {
        socket.ping();
      } catch {
        socket.terminate();
      }
    }, HEARTBEAT_INTERVAL_MS);
    this.#heartbeat.unref?.();
  }

  get closed(): boolean {
    return this.#closed;
  }

  /** WebSocket 关闭码与原因，只用于日志诊断（扩展被禁用、Chrome 退出、心跳超时）。 */
  get closeReason(): string | undefined {
    return this.#closeReason;
  }

  onEvent(listener: EventListener): () => void {
    this.#eventListeners.add(listener);
    return () => this.#eventListeners.delete(listener);
  }

  onClose(listener: CloseListener): () => void {
    if (this.#closed) {
      listener();
      return () => undefined;
    }
    this.#closeListeners.add(listener);
    return () => this.#closeListeners.delete(listener);
  }

  async request<M extends ChromeExtensionRequestMethod>(
    method: M,
    params: ChromeExtensionRequestParams[M],
    options: ChromeExtensionRequestOptions = {},
  ): Promise<ChromeExtensionRequestResults[M]> {
    if (this.#closed) {
      throw new ChromeExtensionRequestError("Chrome extension is disconnected", undefined, false);
    }
    if (options.signal?.aborted) {
      throw new ChromeExtensionRequestError(
        "Chrome extension request cancelled",
        "cancelled",
        false,
      );
    }
    const id = this.#nextRequestId++;
    const raw = await new Promise<unknown>((resolve, reject) => {
      const onAbort = () => {
        const entry = this.#pending.get(id);
        if (!entry) return;
        this.#pending.delete(id);
        entry.cleanup();
        reject(
          new ChromeExtensionRequestError("Chrome extension request cancelled", "cancelled", true),
        );
      };
      const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
      const timer = setTimeout(() => {
        const entry = this.#pending.get(id);
        if (!entry) return;
        this.#pending.delete(id);
        entry.cleanup();
        reject(
          new ChromeExtensionRequestError(
            `Chrome extension request ${method} timed out after ${timeoutMs}ms`,
            "timeout",
            true,
          ),
        );
      }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
      };
      options.signal?.addEventListener("abort", onAbort, { once: true });
      this.#pending.set(id, { method, resolve, reject, timer, cleanup });
      try {
        this.#socket.send(JSON.stringify({ type: "request", id, method, params }));
      } catch (error) {
        this.#pending.delete(id);
        cleanup();
        reject(
          new ChromeExtensionRequestError(
            error instanceof Error ? error.message : String(error),
            undefined,
            false,
          ),
        );
      }
    });
    const parsed = chromeExtensionResultSchemas[method].safeParse(raw);
    if (!parsed.success) {
      throw new ChromeExtensionRequestError(
        `Chrome extension returned an invalid ${method} result`,
        "invalid_result",
        true,
      );
    }
    return parsed.data as ChromeExtensionRequestResults[M];
  }

  close(): void {
    this.#closeReason ??= "closed by ZCode";
    try {
      this.#socket.close();
    } catch {
      // 关闭失败时 #onClose 仍会在 terminate 后触发；这里只需保证不抛出。
      this.#socket.terminate();
    }
    this.#onClose();
  }

  #onMessage(raw: string): void {
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return;
    }
    const parsed = chromeExtensionInboundMessageSchema.safeParse(json);
    if (!parsed.success) return;
    const message = parsed.data;
    switch (message.type) {
      case "response": {
        const entry = this.#pending.get(message.id);
        if (!entry) return;
        this.#pending.delete(message.id);
        entry.cleanup();
        if (message.error) {
          entry.reject(
            new ChromeExtensionRequestError(message.error.message, message.error.code, true),
          );
        } else {
          entry.resolve(message.result);
        }
        return;
      }
      case "event":
        for (const listener of this.#eventListeners) listener(message.event, message.params);
        return;
      case "ping":
        this.#send({ type: "pong" });
        return;
      default:
        return;
    }
  }

  #send(message: unknown): void {
    if (this.#closed) return;
    try {
      this.#socket.send(JSON.stringify(message));
    } catch {
      // 发送失败由 close/error 事件统一收口。
    }
  }

  #onClose(): void {
    if (this.#closed) return;
    this.#closed = true;
    clearInterval(this.#heartbeat);
    for (const [id, entry] of this.#pending) {
      this.#pending.delete(id);
      entry.cleanup();
      entry.reject(
        new ChromeExtensionRequestError(
          `Chrome extension disconnected during ${entry.method}`,
          "disconnected",
          true,
        ),
      );
    }
    for (const listener of this.#closeListeners) listener();
    this.#closeListeners.clear();
    this.#eventListeners.clear();
  }
}

export function isCompatibleHello(hello: ChromeExtensionHello): boolean {
  return hello.protocolVersion === CHROME_EXTENSION_PROTOCOL_VERSION;
}
