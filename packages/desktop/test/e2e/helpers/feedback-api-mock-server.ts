/**
 * 反馈平台接口的本地替身，只给「反馈单带当前模型」用例使用。
 *
 * 目的：让真实应用走完整的提交链路（Renderer 表单 → Host feedbackService → HTTP），
 * 但请求落在本机，不向线上反馈平台创建工单。必须在 Electron 启动前通过
 * `ZCODE_FEEDBACK_API_BASE` 改写接口基址，因为 Host 创建 feedbackService 时只读一次。
 * spec 通过 `/__e2e/feedback/state` 读取实际收到的创建工单请求体。
 */
import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";

export const FEEDBACK_API_MOCK_URL_ENV = "ZCODE_E2E_FEEDBACK_API_MOCK_URL";
export const FEEDBACK_CURRENT_MODEL_SPEC = "conversation-session-feedback-current-model.test.ts";

export interface FeedbackApiMockTicketRequest {
  title?: string;
  content?: { description?: string; category?: string; function?: string; severity?: string };
  contact?: string;
  environment?: Record<string, unknown>;
}

export interface FeedbackApiMockState {
  tickets: FeedbackApiMockTicketRequest[];
  /** 替身不实现附件接口；这里记录任何落到附件路径的请求，用例据此断言没有上传。 */
  unexpectedRequests: string[];
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let body = "";
    request.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
    request.on("end", () => resolve(body));
  });
}

const MOCK_TICKET_TIME = "2026-01-01T00:00:00.000Z";

function toTicketResponse(ticket: FeedbackApiMockTicketRequest, index: number) {
  return {
    ticket_id: `E2E-FEEDBACK-${index + 1}`,
    title: ticket.title,
    status: "submitted",
    created_at: MOCK_TICKET_TIME,
    updated_at: MOCK_TICKET_TIME,
    content: ticket.content,
    environment: ticket.environment,
  };
}

export async function startFeedbackApiMockServer() {
  const state: FeedbackApiMockState = { tickets: [], unexpectedRequests: [] };
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    response.setHeader("Content-Type", "application/json");
    if (url.pathname === "/__e2e/feedback/state") {
      response.end(JSON.stringify(state));
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/v1/feedback/access-token") {
      response.end(
        JSON.stringify({ code: 0, data: { access_token: "e2e-feedback-access-token" } }),
      );
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/v1/feedback/ticket") {
      let ticket: FeedbackApiMockTicketRequest;
      try {
        ticket = JSON.parse(await readBody(request)) as FeedbackApiMockTicketRequest;
      } catch {
        state.unexpectedRequests.push("POST /api/v1/feedback/ticket (invalid JSON)");
        response.statusCode = 400;
        response.end(JSON.stringify({ code: 400, msg: "invalid json" }));
        return;
      }
      state.tickets.push(ticket);
      const index = state.tickets.length - 1;
      response.end(
        JSON.stringify({ code: 0, data: toTicketResponse(state.tickets[index]!, index) }),
      );
      return;
    }
    // 提交成功后表单会跳到「我的反馈」并读取列表和详情；用已收到的请求回放，保持链路闭合。
    if (request.method === "GET" && url.pathname === "/api/v1/feedback/ticket") {
      response.end(
        JSON.stringify({ code: 0, data: { items: state.tickets.map(toTicketResponse) } }),
      );
      return;
    }
    const detailMatch = /^\/api\/v1\/feedback\/ticket\/E2E-FEEDBACK-(\d+)$/.exec(url.pathname);
    const detailIndex = detailMatch ? Number(detailMatch[1]) - 1 : -1;
    const detailTicket = state.tickets[detailIndex];
    if (request.method === "GET" && detailTicket) {
      response.end(JSON.stringify({ code: 0, data: toTicketResponse(detailTicket, detailIndex) }));
      return;
    }
    state.unexpectedRequests.push(`${request.method} ${url.pathname}`);
    response.statusCode = 404;
    response.end(JSON.stringify({ code: 404, msg: "not mocked" }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No feedback API mock listener");
  return {
    origin: `http://127.0.0.1:${address.port}`,
    state,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolveClose, reject) =>
        server.close((error) => (error ? reject(error) : resolveClose())),
      );
    },
  };
}

/** WDIO 在 Electron 启动前调用：只有目标 spec 才起替身并改写反馈接口基址。 */
export async function prepareFeedbackApiFixture(
  specs: string[],
): Promise<(() => Promise<void>) | null> {
  if (!specs.some((spec) => spec.replaceAll("\\", "/").endsWith(`/${FEEDBACK_CURRENT_MODEL_SPEC}`)))
    return null;
  const mock = await startFeedbackApiMockServer();
  const envPatch = {
    [FEEDBACK_API_MOCK_URL_ENV]: mock.origin,
    ZCODE_FEEDBACK_API_BASE: `${mock.origin}/api/v1`,
  };
  const previous = Object.fromEntries(Object.keys(envPatch).map((key) => [key, process.env[key]]));
  Object.assign(process.env, envPatch);
  return async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await mock.close();
  };
}

/** spec 侧读取替身收到的请求。 */
export async function readFeedbackApiMockState(): Promise<FeedbackApiMockState> {
  const origin = process.env[FEEDBACK_API_MOCK_URL_ENV]?.trim();
  if (!origin) throw new Error(`${FEEDBACK_API_MOCK_URL_ENV} 未设置，反馈接口替身没有启动`);
  const response = await fetch(`${origin}/__e2e/feedback/state`);
  return (await response.json()) as FeedbackApiMockState;
}
