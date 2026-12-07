// 失败轮归因 pending：provider 首 token 前返回带业务 code 的 HTTP 400 时，最终 /event/report 的
// message_completion 带 error_reason / error_status_code / error_provider_code（docs/monitoring/
// conversation-telemetry-v4.md「失败轮归因」）。默认用捕获 helper（net.fetch 记为 204，不出网）；
// ZCODE_E2E_TELEMETRY_REAL_SEND=1 时改为放行真实发送并记录响应，供 Hologres 查回验收。
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { clearAppData } from "#e2e/helpers/desktop-app";
import { resolveE2EHomeDir } from "#e2e/helpers/e2e-runtime-paths";
import { waitForUpstreamNetworkCapture } from "#e2e/helpers/upstream-capture";
import {
  prepareV4ConversationE2E,
  sendV4Prompt,
  waitForV4Pane,
  waitForV4TimelineContaining,
} from "#e2e/helpers/v4-conversation";
import {
  beginConversationTelemetryCapture,
  readAllEventReportRequests,
  type ConversationTelemetryReport,
} from "#e2e/helpers/conversation-telemetry-parity-capture";

const FAIL_MARKER = "E2E_TELEMETRY_FAILURE_ATTRIBUTION";
const REAL_SEND = process.env.ZCODE_E2E_TELEMETRY_REAL_SEND?.trim() === "1";
const EVENT_REPORT_PATH = "/api/v1/event/report";
// 由 fixture 的 HTTP 400 + body.error.code 独立推导：业务码未映射，按 400 归为 invalid_model_request，
// reason=invalid_request；ErrorPayload 的 code 优先取 providerCode，所以 error_type 是业务码本身。
const EXPECTED_FAILURE = {
  status: "fail",
  error_type: "e2e_before_first_token",
  error_reason: "invalid_request",
  error_status_code: "400",
  error_provider_code: "e2e_before_first_token",
  error_msg: "[redacted]",
};

interface ReportSource {
  read(): Promise<ConversationTelemetryReport[]>;
  responses(): Promise<number[]>;
}

describe("失败轮归因：message_completion 拆分失败原因", () => {
  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("首 token 前 HTTP 400 + 业务 code → completion 带 reason / 状态码 / 供应商码", async function () {
    this.timeout(240000);
    await prepareV4ConversationE2E();
    const startedAt = new Date().toISOString();
    const source = REAL_SEND ? await installRealSendRecorder() : await installCaptureSource();

    const runId = Date.now();
    const prompt = `${FAIL_MARKER}_${runId}: fail before the first assistant token.`;
    await sendV4Prompt(prompt);
    const failureRequest = await waitForUpstreamNetworkCapture(FAIL_MARKER);
    expect(failureRequest.statusCode).toBe(400);
    await waitForV4TimelineContaining(FAIL_MARKER, 30000);
    await waitForV4Pane(
      (snapshot) =>
        snapshot.sessionId !== null &&
        snapshot.sessionId !== "draft" &&
        !snapshot.canStop &&
        snapshot.timelineText.includes(FAIL_MARKER),
      "首 token 前 provider failure 没有收口",
      60000,
    );

    let reports: ConversationTelemetryReport[] = [];
    await browser.waitUntil(
      async () => {
        reports = await source.read();
        return completionsOf(reports).length > 0;
      },
      { timeout: 30000, timeoutMsg: "失败轮的 message_completion 没有上报" },
    );
    const completions = completionsOf(reports);
    expect(completions).toHaveLength(1);
    const completion = completions[0]!;
    expect(completion.event_extra_detail).toMatchObject(EXPECTED_FAILURE);
    // 与同轮 send_btn 关联到同一条消息。
    const sendButtons = reports.filter((r) => r.element_name === "send_btn");
    expect(sendButtons.map((r) => r.message_id)).toContain(completion.message_id);
    // 原文不出网：fixture 的报错文案不出现在任何上报里。
    expect(JSON.stringify(reports)).not.toContain("synthetic failure before first assistant token");

    const deviceMid = await readActualDeviceMid();
    expect(completion.device_mid).toBe(deviceMid);
    if (REAL_SEND) {
      const statuses = await source.responses();
      expect(statuses.length).toBeGreaterThan(0);
      expect(statuses.every((status) => status >= 200 && status < 300)).toBe(true);
    }
    await writeRunEvidence({
      mode: REAL_SEND ? "real_send" : "capture",
      startedAt,
      finishedAt: new Date().toISOString(),
      deviceMid,
      completion: {
        event_id: completion.event_id,
        message_id: completion.message_id,
        talk_id: completion.talk_id,
        app_version: completion.app_version,
        fields: pick(completion.event_extra_detail, Object.keys(EXPECTED_FAILURE)),
      },
      responseStatuses: REAL_SEND ? await source.responses() : [],
    });
  });
});

function completionsOf(reports: ConversationTelemetryReport[]): ConversationTelemetryReport[] {
  return reports.filter(
    (r) =>
      r.element_name === "message_completion" &&
      (r.event_extra_detail as Record<string, string> | undefined)?.status === "fail",
  );
}

async function installCaptureSource(): Promise<ReportSource> {
  const handle = await beginConversationTelemetryCapture();
  return { read: () => readAllEventReportRequests(handle), responses: async () => [] };
}

/** 放行真实 /event/report：先交给原始 net.fetch 发出，再记录请求体与响应状态。只记本用例开始后的请求。 */
async function installRealSendRecorder(): Promise<ReportSource> {
  await browser.electron.execute((electron, reportPath) => {
    type Recorded = { url: string; body: string; status: number };
    type PassThroughFetch = ((input: unknown, init?: { body?: unknown }) => Promise<unknown>) & {
      __zcodeRealSendRecorder?: true;
    };
    const host = globalThis as typeof globalThis & {
      __zcodeTelemetryRealSendE2E?: { calls: Recorded[] };
    };
    const recorder = (host.__zcodeTelemetryRealSendE2E ??= { calls: [] });
    recorder.calls.length = 0;
    const net = electron.net as unknown as { fetch: PassThroughFetch };
    if (net.fetch.__zcodeRealSendRecorder) return;
    const original = net.fetch.bind(electron.net);
    const passThrough: PassThroughFetch = async (input, init) => {
      const response = (await original(input, init)) as { status: number };
      const url = String(input);
      if (url.includes(reportPath) && typeof init?.body === "string")
        recorder.calls.push({ url, body: init.body, status: response.status });
      return response;
    };
    passThrough.__zcodeRealSendRecorder = true;
    net.fetch = passThrough;
  }, EVENT_REPORT_PATH);
  const calls = () =>
    browser.electron.execute(
      () =>
        (
          globalThis as typeof globalThis & {
            __zcodeTelemetryRealSendE2E?: {
              calls: Array<{ url: string; body: string; status: number }>;
            };
          }
        ).__zcodeTelemetryRealSendE2E?.calls ?? [],
    );
  return {
    async read() {
      return (await calls()).flatMap((call) => {
        try {
          const parsed: unknown = JSON.parse(call.body);
          return parsed && typeof parsed === "object"
            ? [parsed as ConversationTelemetryReport]
            : [];
        } catch {
          return [];
        }
      });
    },
    async responses() {
      return (await calls()).map((call) => call.status);
    },
  };
}

/** 设备身份取实际 Electron 实例目录下的 telemetry-state.json，不用查询进程的 HOME。 */
async function readActualDeviceMid(): Promise<string> {
  const statePath = join(resolveE2EHomeDir(), ".zcode", "v2", "telemetry-state.json");
  const state = JSON.parse(await readFile(statePath, "utf8")) as { deviceMid?: unknown };
  if (typeof state.deviceMid !== "string" || !state.deviceMid.trim()) {
    throw new Error("实际应用状态文件缺少有效 deviceMid");
  }
  return state.deviceMid;
}

/** 只写最小 run 元数据（设备、事件关联、时间、字段值），供本机或集中端 Hologres 查回。 */
async function writeRunEvidence(evidence: Record<string, unknown>): Promise<void> {
  const dir = process.env.ZCODE_E2E_ARTIFACT_DIR?.trim();
  if (!dir) return;
  await writeFile(
    join(dir, "telemetry-failure-attribution-run.json"),
    `${JSON.stringify(evidence, null, 2)}\n`,
    "utf8",
  );
}

function pick(value: unknown, keys: string[]): Record<string, unknown> {
  const record = (value ?? {}) as Record<string, unknown>;
  return Object.fromEntries(keys.map((key) => [key, record[key]]));
}
