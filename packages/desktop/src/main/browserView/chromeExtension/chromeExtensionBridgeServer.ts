import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import { ChromeExtensionConnection, isCompatibleHello } from "./chromeExtensionConnection.js";
import type { ChromeExtensionBridgeLogger } from "./contract.js";
import {
  CHROME_EXTENSION_BRIDGE_PATH,
  CHROME_EXTENSION_BRIDGE_PORTS,
  CHROME_EXTENSION_PROTOCOL_VERSION,
  ZCODE_CHROME_EXTENSION_ALLOWED_IDS,
  chromeExtensionHelloSchema,
} from "./chromeExtensionProtocol.js";

const LOOPBACK_HOST = "127.0.0.1";
const HELLO_TIMEOUT_MS = 5_000;
const BRIDGE_APP_ID = "zcode";
/** 握手只交换很小的 JSON；限制单帧大小，防止异常客户端占满内存。截图结果走 response，单独放宽。 */
const MAX_PAYLOAD_BYTES = 64 * 1024 * 1024;

export interface ChromeExtensionBridgeServerOptions {
  appName: string;
  ports?: readonly number[];
  allowedExtensionIds?: readonly string[];
  logger: ChromeExtensionBridgeLogger;
  onConnection(connection: ChromeExtensionConnection): void;
}

/**
 * 本机 Chrome 扩展桥的 server 端（Desktop main 进程单例）。
 *
 * 安全边界：
 * - 只监听 127.0.0.1；
 * - Host 头必须是 127.0.0.1:<port>，挡住 DNS rebinding；
 * - WebSocket 升级要求 Origin 为白名单内的 `chrome-extension://<id>`，网页与其他扩展都无法伪造；
 * - 同一用户下的本机恶意进程不在防护范围内（它同样可以直接读写 Chrome profile），见 spec 安全章节。
 */
export class ChromeExtensionBridgeServer {
  readonly #options: ChromeExtensionBridgeServerOptions;
  readonly #allowedOrigins: Set<string>;
  readonly #wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD_BYTES });
  #server: Server | undefined;
  #port: number | undefined;

  constructor(options: ChromeExtensionBridgeServerOptions) {
    this.#options = options;
    this.#allowedOrigins = new Set(
      (options.allowedExtensionIds ?? ZCODE_CHROME_EXTENSION_ALLOWED_IDS).map(
        (id) => `chrome-extension://${id}`,
      ),
    );
  }

  get port(): number | undefined {
    return this.#port;
  }

  /** 依次尝试候选端口；全部被占用时返回 undefined（例如已有三个以上 ZCode 实例在运行）。 */
  async start(): Promise<number | undefined> {
    if (this.#server) return this.#port;
    for (const port of this.#options.ports ?? CHROME_EXTENSION_BRIDGE_PORTS) {
      const server = createServer((request, response) => this.#handleHttp(request, response));
      server.on("upgrade", (request, socket, head) => this.#handleUpgrade(request, socket, head));
      const bound = await new Promise<boolean>((resolve) => {
        const onError = () => resolve(false);
        server.once("error", onError);
        server.listen(port, LOOPBACK_HOST, () => {
          server.off("error", onError);
          resolve(true);
        });
      });
      if (bound) {
        this.#server = server;
        this.#port = port;
        this.#options.logger.info(`[chrome-extension-bridge] listening port=${port}`);
        return port;
      }
      server.close();
    }
    this.#options.logger.warn("[chrome-extension-bridge] no free bridge port");
    return undefined;
  }

  async close(): Promise<void> {
    for (const client of this.#wss.clients) client.terminate();
    const server = this.#server;
    this.#server = undefined;
    this.#port = undefined;
    if (!server) return;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  #isLoopbackHost(request: IncomingMessage): boolean {
    return request.headers.host === `${LOOPBACK_HOST}:${this.#port}`;
  }

  #handleHttp(request: IncomingMessage, response: ServerResponse): void {
    const origin = request.headers.origin;
    if (
      request.method !== "GET" ||
      request.url !== `${CHROME_EXTENSION_BRIDGE_PATH}/ping` ||
      !this.#isLoopbackHost(request) ||
      (origin !== undefined && !this.#allowedOrigins.has(origin))
    ) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    response.end(
      JSON.stringify({
        app: BRIDGE_APP_ID,
        protocolVersion: CHROME_EXTENSION_PROTOCOL_VERSION,
        appName: this.#options.appName,
      }),
    );
  }

  #handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    const origin = request.headers.origin;
    if (
      request.url !== CHROME_EXTENSION_BRIDGE_PATH ||
      !this.#isLoopbackHost(request) ||
      !origin ||
      !this.#allowedOrigins.has(origin)
    ) {
      this.#options.logger.warn(
        `[chrome-extension-bridge] rejected upgrade path=${request.url ?? ""} origin=${origin ?? "<none>"}`,
      );
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    this.#wss.handleUpgrade(request, socket, head, (ws) => this.#awaitHello(ws));
  }

  #awaitHello(ws: WebSocket): void {
    const timer = setTimeout(() => ws.terminate(), HELLO_TIMEOUT_MS);
    ws.once("message", (data) => {
      clearTimeout(timer);
      let json: unknown;
      try {
        json = JSON.parse(data.toString());
      } catch {
        ws.close(1002, "invalid hello");
        return;
      }
      const parsed = chromeExtensionHelloSchema.safeParse(json);
      if (!parsed.success || !isCompatibleHello(parsed.data)) {
        ws.close(1002, "incompatible hello");
        return;
      }
      ws.send(
        JSON.stringify({
          type: "welcome",
          app: BRIDGE_APP_ID,
          protocolVersion: CHROME_EXTENSION_PROTOCOL_VERSION,
          appName: this.#options.appName,
        }),
      );
      const connection = new ChromeExtensionConnection(ws, parsed.data);
      this.#options.logger.info(
        `[chrome-extension-bridge] connected browser=${parsed.data.browserName ?? "?"} extension=${parsed.data.extensionVersion}`,
      );
      this.#options.onConnection(connection);
    });
    ws.once("close", () => clearTimeout(timer));
  }
}
