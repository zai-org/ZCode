// 登录结局 pending：一次 OAuth 登录尝试出结局时上报 app_login_result（docs/monitoring/business-monitoring.md
// 「登录结局」）。复用合成 OAuth 控制面（oauth-completion-race-fixture）走真实 UI，polling 路径的每个可达结局：
// 取消、本地期限过期、发起失败、授权被拒、查询响应无效、业务错误信封，最后中国区 polling 成功。
// deep link 成功见 login-result-telemetry-deep-link.test.ts（成功后已登录，需要新的应用实例）。
import {
  TID_LOGIN_REGION_SWITCH,
  TID_OAUTH_CANCEL,
  TID_OAUTH_COPY_LOGIN_LINK,
  TID_OAUTH_ERROR,
  TID_OAUTH_LOGIN_BUTTON,
} from "@zcode/shared/test-ids";
import { clearAppData, clickTestIdByDom, waitForTestIdByDom } from "#e2e/helpers/desktop-app";
import {
  expectNoFurtherLoginResults,
  installEventReportRecorder,
  openLoginEntry,
  sendOAuthDeepLink,
  waitForLoginResults,
} from "#e2e/helpers/login-result-telemetry";

describe("登录结局：app_login_result", () => {
  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("polling 路径的取消、各失败原因与成功各报一次结局，原因码与路径正确", async function () {
    this.timeout(240_000);
    const baseUrl = process.env.ZCODE_E2E_OAUTH_RACE_URL;
    if (!baseUrl) throw new Error("缺少合成 OAuth 控制面 fixture");
    const control = (path: string) => fetch(`${baseUrl}${path}`, { method: "POST" });
    const openExternal = await browser.electron.mock("shell", "openExternal");
    await openExternal.mockResolvedValue(undefined);
    await installEventReportRecorder();
    // 失败块第一个按钮是「重新登录」：直接发起下一次尝试。
    const retryFromError = async () => {
      await browser.$(`[data-testid="${TID_OAUTH_ERROR}"] button`).click();
    };

    // 1. 等待浏览器授权时点取消。
    await openLoginEntry();
    await clickTestIdByDom(TID_OAUTH_LOGIN_BUTTON);
    await waitForTestIdByDom(TID_OAUTH_COPY_LOGIN_LINK);
    await clickTestIdByDom(TID_OAUTH_CANCEL);
    await waitForTestIdByDom(TID_OAUTH_LOGIN_BUTTON);
    const [cancelled] = await waitForLoginResults(1);
    expect(cancelled).toMatchObject({ result: "cancelled", reason: "", flow: "" });
    expect(Number(cancelled!.wait_ms)).toBeGreaterThanOrEqual(0);

    // 2. 本地期限先清除 flow：下一次查询报过期，登录页进入失败态。
    await control("/__e2e/short-expiry?enabled=true");
    try {
      await clickTestIdByDom(TID_OAUTH_LOGIN_BUTTON);
      await waitForTestIdByDom(TID_OAUTH_ERROR, { timeout: 15_000 });
    } finally {
      await control("/__e2e/short-expiry?enabled=false");
    }
    expect((await waitForLoginResults(2))[1]).toMatchObject({
      result: "failed",
      reason: "expired",
      flow: "polling",
    });
    // 重新登录后再取消：已出结局的尝试不补报，只报这一次取消。
    await retryFromError();
    await waitForTestIdByDom(TID_OAUTH_COPY_LOGIN_LINK);
    await clickTestIdByDom(TID_OAUTH_CANCEL);
    await waitForTestIdByDom(TID_OAUTH_LOGIN_BUTTON);
    expect((await waitForLoginResults(3))[2]).toMatchObject({ result: "cancelled" });

    // 3. 初始化响应按服务端时钟已过期：发起即失败，没有回调路径。
    await control("/__e2e/clock/expired-init");
    try {
      await clickTestIdByDom(TID_OAUTH_LOGIN_BUTTON);
      await waitForTestIdByDom(TID_OAUTH_ERROR, { timeout: 15_000 });
    } finally {
      await control("/__e2e/clock/none");
    }
    expect((await waitForLoginResults(4))[3]).toMatchObject({
      result: "failed",
      reason: "start_failed",
      flow: "",
    });

    // 4. 查询失败的三种响应：授权失败、缺 token 的 ready、业务错误信封（服务端原文不上报，记 other）。
    const pollFailures = [
      ["failed", "denied"],
      ["invalid", "invalid_response"],
      ["rejected", "other"],
    ] as const;
    try {
      for (const [index, [mode, reason]] of pollFailures.entries()) {
        await control(`/__e2e/poll-outcome?mode=${mode}`);
        await retryFromError();
        const results = await waitForLoginResults(5 + index, 20_000);
        expect(results[4 + index]).toMatchObject({ result: "failed", reason, flow: "polling" });
        await waitForTestIdByDom(TID_OAUTH_ERROR, { timeout: 15_000 });
      }
    } finally {
      await control("/__e2e/poll-outcome?mode=");
    }
    // 回到登录按钮：重新登录后取消（第 8 条）。
    await retryFromError();
    await waitForTestIdByDom(TID_OAUTH_COPY_LOGIN_LINK);
    await clickTestIdByDom(TID_OAUTH_CANCEL);
    await waitForTestIdByDom(TID_OAUTH_LOGIN_BUTTON);
    expect((await waitForLoginResults(8))[7]).toMatchObject({ result: "cancelled" });

    // 5. 中国区由真实 Host polling 完成登录。
    await control("/__e2e/cn-ready");
    const region = await browser.$(`[data-testid="${TID_LOGIN_REGION_SWITCH}"]`);
    if ((await region.getText()).includes("中国")) await region.click();
    await clickTestIdByDom(TID_OAUTH_LOGIN_BUTTON);
    const results = await waitForLoginResults(9, 30_000);
    expect(results[8]).toMatchObject({ result: "success", reason: "", flow: "polling" });
    expect(results[8]!.login_provider).not.toBe("");
    // 已登录后迟到的 deep link 不再补报第二条结局。
    await sendOAuthDeepLink("zcode://oauth/callback?code=cn-late-code&state=e2e-race");
    await expectNoFurtherLoginResults(9);
    // 结局里不带任何错误原文或授权地址。
    expect(JSON.stringify(results)).not.toMatch(/OAuth flow|e2e controlled|example\.com|state=/u);
  });
});
