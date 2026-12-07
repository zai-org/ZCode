// 登录结局 pending（deep link）：浏览器唤起 zcode://oauth/callback 后由授权码兑换完成登录，
// app_login_result 记 flow=deep_link；成功后迟到的重复回调不补报。polling 路径见 login-result-telemetry.test.ts。
// 复用合成 OAuth 控制面（oauth-completion-race-fixture）：查询一直 pending，兑换请求挂起到测试放行。
import {
  TID_LOGIN_REGION_SWITCH,
  TID_OAUTH_COPY_LOGIN_LINK,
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

describe("登录结局：app_login_result（deep link）", () => {
  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("deep link 兑换成功报一次 flow=deep_link 的成功，迟到的重复回调不补报", async function () {
    this.timeout(120_000);
    const baseUrl = process.env.ZCODE_E2E_OAUTH_RACE_URL;
    if (!baseUrl) throw new Error("缺少合成 OAuth 控制面 fixture");
    const control = (path: string) => fetch(`${baseUrl}${path}`, { method: "POST" });
    const fixtureStatus = async () =>
      (await (await fetch(`${baseUrl}/__e2e/status`)).json()) as {
        tokenRequests: number;
        activeProvider: string;
      };
    // 同一轮跑多份用例时夹具状态是共用的：查询保持 pending，只能由 deep link 完成。
    await control("/__e2e/poll-outcome?mode=");
    await control("/__e2e/clock/none");
    await control("/__e2e/cn-ready?ready=false");
    await control("/__e2e/disable-poll");
    const openExternal = await browser.electron.mock("shell", "openExternal");
    await openExternal.mockResolvedValue(undefined);
    await installEventReportRecorder();

    await openLoginEntry();
    // 登录区域跟随界面语言（zh-CN 默认中国区）；按钮文案是「切到另一区」，含「中国」说明当前已是全球区。
    const region = await browser.$(`[data-testid="${TID_LOGIN_REGION_SWITCH}"]`);
    if (!(await region.getText()).includes("中国")) {
      await region.click();
      await browser.waitUntil(async () => (await region.getText()).includes("中国"), {
        timeout: 10_000,
        timeoutMsg: "没有切到全球区",
      });
    }
    await clickTestIdByDom(TID_OAUTH_LOGIN_BUTTON);
    await waitForTestIdByDom(TID_OAUTH_COPY_LOGIN_LINK);
    // 全球区走授权码兑换；中国区回调走官网中转，不在本例。复制链接按钮可能先于 init 出现，等 init 到达。
    await browser.waitUntil(async () => (await fixtureStatus()).activeProvider === "zai", {
      timeout: 10_000,
      timeoutMsg: "登录没有走全球区",
    });
    await sendOAuthDeepLink("zcode://oauth/callback?state=e2e-race&authCode=e2e-deep-link");
    await browser.waitUntil(async () => (await fixtureStatus()).tokenRequests === 1, {
      timeout: 10_000,
      timeoutMsg: "deep link 没有发起授权码兑换",
    });
    await control("/__e2e/complete-token");

    const [success] = await waitForLoginResults(1, 30_000);
    expect(success).toMatchObject({ result: "success", reason: "", flow: "deep_link" });
    expect(success!.login_provider).not.toBe("");
    expect(Number(success!.wait_ms)).toBeGreaterThan(0);

    // 同一 state 的迟到回调（浏览器重复唤起）既不重复兑换，也不补报结局。
    await sendOAuthDeepLink("zcode://oauth/callback?state=e2e-race&authCode=e2e-deep-link-late");
    await expectNoFurtherLoginResults(1);
    expect((await fixtureStatus()).tokenRequests).toBe(1);
    expect(JSON.stringify(success)).not.toMatch(/OAuth flow|example\.com|state=|authCode/u);
  });
});
