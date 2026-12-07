import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  TID_SETTINGS_BACK_BUTTON,
  TID_SETTINGS_PAGE,
  TID_SETTINGS_SECTION_NAV,
  TID_TASK_SETTINGS_BUTTON,
  testId,
} from "@zcode/shared/test-ids";
import { selectTaskById } from "#e2e/helpers/conversation-session";
import { clickTestIdByDom, readSettings } from "#e2e/helpers/desktop-app";
import {
  prepareV4ConversationE2E,
  sendV4Prompt,
  waitForV4Pane,
  startNewV4Draft,
} from "#e2e/helpers/v4-conversation";

const MOBILE_PUSH_SWITCH = "settings-mobile-push-switch";
// packages/ui/src/v4/commandFactory.ts 的 clientId 持久化键；模块内另有缓存，改写后必须刷新渲染进程。
const V4_CLIENT_ID_STORAGE_KEY = "zcode-v4-client-id:v1";
const ZBOT_CLIENT_ID = "zworker-dispatch-e2e-mp14";
const USER_CLIENT_ID = "client-e2e-mp14-user";

interface PushEvidence {
  queries: number;
  notifications: Array<{
    device_sid: string;
    event: { kind: string; run_id: string; event_id: string; session_id: string };
  }>;
}
/** E2E 的 Main 日志有独立目录，不能用生产配置目录推测测试日志位置。 */
async function readPushLogLines(): Promise<
  Array<{ line: string; fields: Record<string, string> }>
> {
  const logDir = await browser.electron.execute(() => process.env.ZCODE_E2E_RUNTIME_LOG_DIR);
  if (!logDir) throw new Error("missing E2E runtime log directory");
  const logFiles = (await readdir(logDir)).filter((name) => name.endsWith(".log"));
  const logs = (
    await Promise.all(logFiles.map((name) => readFile(join(logDir, name), "utf8")))
  ).join("\n");
  return logs
    .split("\n")
    .filter((line) => line.includes("[mobile-push]"))
    .map((line) => {
      const json = line.slice(line.indexOf("{"));
      try {
        return { line, fields: JSON.parse(json) as Record<string, string> };
      } catch {
        return { line, fields: {} };
      }
    });
}
/** 真实设置页切换开关；返回切换后设置文件里的值，证明写入的是唯一数据源。 */
async function setMobilePushSwitch(enabled: boolean) {
  await clickTestIdByDom(TID_TASK_SETTINGS_BUTTON, { timeout: 15_000 });
  await $(`[data-testid="${TID_SETTINGS_PAGE}"]`).waitForDisplayed({ timeout: 15_000 });
  await clickTestIdByDom(testId(TID_SETTINGS_SECTION_NAV, "general"), { timeout: 15_000 });
  const toggle = $(`[data-testid="${MOBILE_PUSH_SWITCH}"]`);
  await toggle.waitForDisplayed({ timeout: 15_000 });
  const target = enabled ? "checked" : "unchecked";
  if ((await toggle.getAttribute("data-state")) !== target)
    await clickTestIdByDom(MOBILE_PUSH_SWITCH, { timeout: 15_000 });
  await browser.waitUntil(async () => (await toggle.getAttribute("data-state")) === target, {
    timeout: 15_000,
    timeoutMsg: `手机推送开关没有切到 ${target}`,
  });
  await browser.waitUntil(async () => (await readSettings()).mobilePushEnabled === enabled, {
    timeout: 15_000,
    timeoutMsg: `设置文件没有写入 mobilePushEnabled=${enabled}`,
  });
  await clickTestIdByDom(TID_SETTINGS_BACK_BUTTON, { timeout: 15_000 });
}
/** 发送一条 prompt 并等待该轮完成；回复文本固定，标识当前轮已落到 timeline。 */
async function sendAndWaitComplete(prompt: string) {
  await sendV4Prompt(prompt);
  await waitForV4Pane(
    (pane) =>
      pane.sessionId !== "draft" && !pane.canStop && pane.timelineText.includes("mobile-push-ok"),
    `该轮没有完成: ${prompt}`,
    60_000,
  );
}

/**
 * 以指定 clientId 作为提交端：真实 Renderer → Host → CLI 链路，与 ZBot 经远控发出的信封同构
 * （Desktop 原样转发 clientId）。刷新后重新准备草稿与模型。
 */
async function switchCommandClientId(clientId: string) {
  await browser.execute(
    (key, value) => localStorage.setItem(key, value),
    V4_CLIENT_ID_STORAGE_KEY,
    clientId,
  );
  await browser.refresh();
  await prepareV4ConversationE2E();
}
/** 发送并等待本轮完成；同一会话续轮时按固定回复出现次数判断，返回会话 ID。 */
async function sendAndWaitReplies(prompt: string, replies: number): Promise<string> {
  await sendV4Prompt(prompt);
  const pane = await waitForV4Pane(
    (snapshot) =>
      snapshot.sessionId !== "draft" &&
      !snapshot.canStop &&
      snapshot.timelineText.includes(prompt) &&
      snapshot.timelineText.split("mobile-push-ok").length - 1 >= replies,
    `该轮没有完成: ${prompt}`,
    60_000,
  );
  return pane.sessionId!;
}

/** MP01/MP02：真实 Electron Main/凭据/HTTP/WS，只替换外部 server。MP13：本机推送开关。MP14：ZBot 派发不推。 */
describe("移动端事件通知连接", () => {
  it("自动 HTTP 资格查询不连接远控，关闭远控后释放连接且仍有通知资格", async function () {
    this.timeout(120_000);
    const origin = process.env.ZCODE_E2E_REMOTE_AUTH_GATE_URL,
      artifacts = process.env.ZCODE_E2E_ARTIFACT_DIR;
    if (!origin || !artifacts) throw new Error("missing mobile push fixture");
    const evidence = async () =>
      (await (await fetch(`${origin}/__e2e/push`)).json()) as {
        queries: number;
        messages: Array<{
          message: { type: string; device_sid?: string };
        }>;
      };
    const devices = async () =>
      (
        await (
          await fetch(`${origin}/api/v1/remote/device`, {
            headers: { Authorization: "Bearer mock-token" },
          })
        ).json()
      ).data as Array<{ device_sid: string; online: boolean }>;
    await browser.waitUntil(async () => (await evidence()).queries > 0, {
      timeout: 45_000,
      timeoutMsg: "未查询 HTTP 通知资格",
    });
    expect((await devices()).filter((d) => d.online)).toHaveLength(0);
    expect((await evidence()).messages.some((m) => m.message.type === "auth_init")).toBe(false);
    await browser.waitUntil(
      async () => {
        if (await $('[data-testid="onboarding-page"]').isDisplayed()) await browser.keys("Escape");
        for (const button of await $$(
          'button[aria-label="Mobile remote control"],button[aria-label="移动端远程控制"]',
        ))
          if (await button.isDisplayed()) {
            await button.click();
            return true;
          }
        return false;
      },
      { timeout: 60_000 },
    );
    // 由真实远控弹窗启用控制，不直接调用内部 manager。
    const card = $('[data-testid="web-remote-control-connection-card"]');
    await card.waitForDisplayed({ timeout: 40_000 });
    await browser.waitUntil(async () => (await devices()).some((d) => d.online), {
      timeout: 40_000,
    });
    expect((await devices()).filter((d) => d.online)).toHaveLength(1);
    await card.$("button").waitForEnabled({ timeout: 40_000 });
    await card.$("button").click();
    await browser.waitUntil(async () => (await devices()).every((d) => !d.online), {
      timeout: 10_000,
    });
    const pushLogs = (await readPushLogLines()).map((entry) => entry.line).join("\n");
    expect(pushLogs).toContain("eligibility");
    expect(pushLogs).toContain('"status":"available"');
    expect(pushLogs).not.toContain("mock-token");
    expect(pushLogs).not.toContain("x-auth-sign");
    await writeFile(join(artifacts, "mobile-push-logs.txt"), pushLogs);
    await writeFile(
      join(artifacts, "mobile-push-connection.json"),
      JSON.stringify(await evidence(), null, 2),
    );
  });

  it("MP13 关闭手机推送通知后不上报，重新打开后只上报新事件", async function () {
    this.timeout(240_000);
    const origin = process.env.ZCODE_E2E_REMOTE_AUTH_GATE_URL,
      artifacts = process.env.ZCODE_E2E_ARTIFACT_DIR;
    if (!origin || !artifacts) throw new Error("missing mobile push fixture");
    const evidence = async () =>
      (await (await fetch(`${origin}/__e2e/push`)).json()) as PushEvidence;
    // MP01 末尾可能还停在远控弹窗；先关闭，再回到可发送的会话。
    await browser.keys("Escape");
    await prepareV4ConversationE2E();
    // 资格已在 MP01 确认；这里再确认一次，避免单独运行本例时事件早于资格。
    await browser.waitUntil(async () => (await evidence()).queries > 0, {
      timeout: 45_000,
      timeoutMsg: "未查询 HTTP 通知资格",
    });

    await setMobilePushSwitch(false);
    await startNewV4Draft();
    await sendAndWaitComplete("E2E_MOBILE_PUSH_DISABLED");
    // 关闭期间的事件由 Main 在读取设置后跳过；跳过日志是这轮事件已处理完的唯一信号。
    let disabledLine: Record<string, string> | undefined;
    await browser.waitUntil(
      async () => {
        disabledLine = (await readPushLogLines()).find(
          ({ fields }) =>
            fields.reason === "user_disabled" &&
            fields.result === "skipped" &&
            fields.kind === "task_completed",
        )?.fields;
        return Boolean(disabledLine);
      },
      { timeout: 30_000, timeoutMsg: "关闭期间没有 user_disabled 的 task_completed 日志" },
    );
    const afterDisabled = await evidence();
    expect(afterDisabled.notifications).toHaveLength(0);

    await setMobilePushSwitch(true);
    await sendAndWaitComplete("E2E_MOBILE_PUSH_ENABLED");
    await browser.waitUntil(async () => (await evidence()).notifications.length > 0, {
      timeout: 30_000,
      timeoutMsg: "重新打开后没有上报新事件",
    });
    const afterEnabled = await evidence();
    expect(afterEnabled.notifications).toHaveLength(1);
    const posted = afterEnabled.notifications[0]!;
    expect(posted.event.kind).toBe("task_completed");
    const started = (await readPushLogLines()).filter(
      ({ fields }) => fields.result === "http_started" && fields.kind === "task_completed",
    );
    // 第一轮（关闭）与第二轮（打开）各有一次 http_started；上报的必须是第二轮，且不补发第一轮。
    expect(started).toHaveLength(2);
    expect(started[0]!.fields.run_id).toBe(disabledLine!.run_id);
    expect(posted.event.run_id).toBe(started[1]!.fields.run_id);
    expect(posted.event.run_id).not.toBe(disabledLine!.run_id);
    expect(posted.event.event_id).not.toBe(disabledLine!.event_id);
    const logs = (await readPushLogLines()).map((entry) => entry.line).join("\n");
    expect(logs).not.toContain("mock-token");
    await writeFile(join(artifacts, "mobile-push-switch-logs.txt"), logs);
    await writeFile(
      join(artifacts, "mobile-push-switch-evidence.json"),
      JSON.stringify({ afterDisabled, afterEnabled }, null, 2),
    );
  });
  it("MP14 ZBot 启动的执行不推送，用户启动的执行照常推送", async function () {
    this.timeout(360_000);
    const origin = process.env.ZCODE_E2E_REMOTE_AUTH_GATE_URL,
      artifacts = process.env.ZCODE_E2E_ARTIFACT_DIR;
    if (!origin || !artifacts) throw new Error("missing mobile push fixture");
    const evidence = async () =>
      (await (await fetch(`${origin}/__e2e/push`)).json()) as PushEvidence;
    await browser.keys("Escape");
    await prepareV4ConversationE2E();
    await browser.waitUntil(async () => (await evidence()).queries > 0, {
      timeout: 45_000,
      timeoutMsg: "未查询 HTTP 通知资格",
    });
    await setMobilePushSwitch(true);

    const completedPosts = async (sessionId: string) =>
      (await evidence()).notifications.filter(
        (posted) => posted.event.kind === "task_completed" && posted.event.session_id === sessionId,
      ).length;
    /** Host 跳过日志是 ZBot 轮事件已处理完的唯一信号；之后再断言没有上报。 */
    const waitZBotSkipped = async (sessionId: string, count: number) =>
      browser.waitUntil(
        async () =>
          (await readPushLogLines()).filter(
            ({ fields }) =>
              fields.reason === "zbot_dispatch" &&
              fields.kind === "task_completed" &&
              fields.session_id === sessionId,
          ).length >= count,
        { timeout: 30_000, timeoutMsg: `会话 ${sessionId} 没有 zbot_dispatch 跳过日志` },
      );
    const waitPosted = async (sessionId: string, count: number) =>
      browser.waitUntil(async () => (await completedPosts(sessionId)) >= count, {
        timeout: 30_000,
        timeoutMsg: `会话 ${sessionId} 没有上报第 ${count} 次 task_completed`,
      });

    // ① ZBot 建会话并发 prompt：不推。
    await switchCommandClientId(ZBOT_CLIENT_ID);
    await startNewV4Draft();
    const zbotSession = await sendAndWaitReplies("E2E_MOBILE_PUSH_ZBOT_FIRST", 1);
    await waitZBotSkipped(zbotSession, 1);
    expect(await completedPosts(zbotSession)).toBe(0);

    // ② 用户在 ZBot 建的会话里续一轮：推。
    await switchCommandClientId(USER_CLIENT_ID);
    await selectTaskById(zbotSession);
    await sendAndWaitReplies("E2E_MOBILE_PUSH_USER_FOLLOWUP", 2);
    await waitPosted(zbotSession, 1);

    // ③ 用户自己的会话：推；④ ZBot 在用户会话续一轮：不推。
    await startNewV4Draft();
    const userSession = await sendAndWaitReplies("E2E_MOBILE_PUSH_USER_FIRST", 1);
    await waitPosted(userSession, 1);
    await switchCommandClientId(ZBOT_CLIENT_ID);
    await selectTaskById(userSession);
    await sendAndWaitReplies("E2E_MOBILE_PUSH_ZBOT_FOLLOWUP", 2);
    await waitZBotSkipped(userSession, 1);
    expect(await completedPosts(userSession)).toBe(1);
    expect(await completedPosts(zbotSession)).toBe(1);

    // 恢复普通提交端，避免影响同进程后续用例。
    await switchCommandClientId(USER_CLIENT_ID);
    const logs = (await readPushLogLines()).map((entry) => entry.line).join("\n");
    expect(logs).not.toContain("mock-token");
    await writeFile(join(artifacts, "mobile-push-zbot-logs.txt"), logs);
    await writeFile(
      join(artifacts, "mobile-push-zbot-evidence.json"),
      JSON.stringify({ zbotSession, userSession, evidence: await evidence() }, null, 2),
    );
  });
});
