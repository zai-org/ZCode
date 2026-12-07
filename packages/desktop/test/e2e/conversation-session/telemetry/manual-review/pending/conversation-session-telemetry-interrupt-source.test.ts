// 中断来源 pending：运行中的轮被用户打断时，/event/report 的 message_completion 带 interrupt_source
// （docs/monitoring/business-monitoring.md 的 message_completion 节）。三种打断方式各跑一轮：
// 停止按钮、Esc、队列项「立即」、Ctrl+Enter 立即发送、编辑重发。默认用捕获 helper（net.fetch 记为 204，不出网）。
import { TID_V4_COMPOSER_INPUT } from "@zcode/shared/test-ids";
import { clearAppData, clickTestIdByDom } from "#e2e/helpers/desktop-app";
import {
  clickV4QueueItemSendNow,
  clickV4Stop,
  editFirstV4UserQuery,
  getV4QueueItems,
  prepareV4ConversationE2E,
  sendV4Prompt,
  setV4ComposerText,
  waitForV4Pane,
  waitForV4QueueCount,
  waitForV4TimelineContaining,
} from "#e2e/helpers/v4-conversation";
import {
  beginConversationTelemetryCapture,
  readAllEventReportRequests,
  type ConversationTelemetryReport,
} from "#e2e/helpers/conversation-telemetry-parity-capture";

const SLOW = "E2E_INTR_SRC_SLOW";
const NOW = "E2E_INTR_SRC_NOW";

type Capture = Awaited<ReturnType<typeof beginConversationTelemetryCapture>>;

function interrupted(reports: ConversationTelemetryReport[]): Record<string, string>[] {
  return reports
    .filter((r) => r.element_name === "message_completion")
    .map((r) => (r.event_extra_detail ?? {}) as Record<string, string>)
    .filter((detail) => detail.status === "user_interrupt");
}

async function startSlowTurn(label: string) {
  await sendV4Prompt(`${SLOW} ${label}：慢慢回答`);
  await waitForV4TimelineContaining("INTR_SRC_STREAMING", 45000);
  await waitForV4Pane(
    (s) => s.canStop && s.sessionId !== "draft" && s.sessionId !== null,
    `${label}：慢流没有进入 running`,
    45000,
  );
}

async function waitInterrupted(capture: Capture, count: number) {
  let found: Record<string, string>[] = [];
  await browser.waitUntil(
    async () => {
      found = interrupted(await readAllEventReportRequests(capture));
      return found.length >= count;
    },
    { timeout: 30000, timeoutMsg: `没有收到第 ${count} 条 user_interrupt 的 message_completion` },
  );
  return found;
}

describe("中断来源：message_completion.interrupt_source", () => {
  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("停止按钮、Esc、队列项「立即」、立即发送、编辑重发各记成对应的 interrupt_source", async function () {
    this.timeout(300000);
    await prepareV4ConversationE2E();
    const capture = await beginConversationTelemetryCapture();

    // 1. 停止按钮
    await startSlowTurn("按钮");
    await clickV4Stop();
    await waitForV4Pane((s) => !s.canStop, "停止按钮后没有退出 running", 30000);
    expect((await waitInterrupted(capture, 1))[0]).toMatchObject({
      interrupt_source: "stop_button",
    });

    // 2. Esc（焦点在输入框外也由当前对话区接收）
    await startSlowTurn("Esc");
    await browser.keys("Escape");
    await waitForV4Pane((s) => !s.canStop, "Esc 后没有退出 running", 30000);
    expect((await waitInterrupted(capture, 2))[1]).toMatchObject({
      interrupt_source: "stop_escape",
    });

    // 3. 运行中入队，再点队列项「立即」：先停掉慢流，再执行这一项。
    await startSlowTurn("立即");
    await sendV4Prompt(`${NOW} 插入的一句`);
    await waitForV4QueueCount(1, 30000);
    const [item] = await getV4QueueItems();
    await clickV4QueueItemSendNow(item!.queueItemId);
    await waitForV4TimelineContaining("INTR_SRC_NOW_REPLY", 45000);
    await waitForV4Pane((s) => !s.canStop, "立即发送的那一项没有跑完", 30000);
    expect((await waitInterrupted(capture, 3))[2]).toMatchObject({
      interrupt_source: "queue_send_now",
    });

    // 4. 运行中 Ctrl+Enter（队列模式下的「立即发送」）：CLI 原子 stop + start。
    await startSlowTurn("Ctrl+Enter");
    await setV4ComposerText(`${NOW} 立即发送的一句`);
    await clickTestIdByDom(TID_V4_COMPOSER_INPUT);
    await browser.keys(["Control", "Enter"]);
    expect((await waitInterrupted(capture, 4))[3]).toMatchObject({ interrupt_source: "send_now" });
    await waitForV4Pane((s) => !s.canStop, "立即发送的那一轮没有跑完", 45000);

    // 5. 运行中编辑之前的消息重发：先打断当前轮。
    await startSlowTurn("编辑");
    await editFirstV4UserQuery(`${NOW} 编辑后的问题`);
    const all = await waitInterrupted(capture, 5);
    expect(all[4]).toMatchObject({ interrupt_source: "edit_resend" });
    await waitForV4Pane((s) => !s.canStop, "编辑重发的那一轮没有跑完", 45000);

    // 成功的轮不带中断来源；五轮被打断的各只报一次。
    const reports = await readAllEventReportRequests(capture);
    const completions = reports
      .filter((r) => r.element_name === "message_completion")
      .map((r) => (r.event_extra_detail ?? {}) as Record<string, string>);
    expect(
      completions.filter((d) => d.status === "success").every((d) => d.interrupt_source === ""),
    ).toBe(true);
    expect(interrupted(reports)).toHaveLength(5);
  });
});
