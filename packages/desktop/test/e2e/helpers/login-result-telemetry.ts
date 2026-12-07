// 登录结局埋点（app_login_result）用例共用：打开登录入口、只接住 /event/report 的放行型 net.fetch 记录器、
// 读取记录到的结局。记录器记为 204、不出网，其它请求原样交给原始 net.fetch，不影响 OAuth 流程本身。
import {
  TID_LOGIN_MENU_ITEM,
  TID_LOGIN_TRIGGER,
  TID_LOGIN_USE_API_KEY_BUTTON,
  TID_OAUTH_LOGIN_BUTTON,
} from "@zcode/shared/test-ids";
import { PlatformChannels } from "@zcode/shared";
import { clickTestIdByDom, waitForTestIdByDom } from "#e2e/helpers/desktop-app";
import { dismissOccupationOnboarding } from "#e2e/helpers/occupation-onboarding";

const EVENT_REPORT_PATH = "/api/v1/event/report";

export type LoginResult = Record<string, string>;

export async function openLoginEntry(): Promise<void> {
  await browser.waitUntil(
    async () => {
      await dismissOccupationOnboarding().catch(() => undefined);
      return isAnyVisible([
        TID_OAUTH_LOGIN_BUTTON,
        TID_LOGIN_TRIGGER,
        TID_LOGIN_USE_API_KEY_BUTTON,
      ]);
    },
    { timeout: 60_000, timeoutMsg: "启动后没有登录入口" },
  );
  if (!(await isAnyVisible([TID_OAUTH_LOGIN_BUTTON]))) {
    for (const trigger of await browser.$$(`[data-testid="${TID_LOGIN_TRIGGER}"]`)) {
      if (await trigger.isDisplayed()) {
        await trigger.click();
        break;
      }
    }
    await clickTestIdByDom(TID_LOGIN_MENU_ITEM);
  }
  await waitForTestIdByDom(TID_OAUTH_LOGIN_BUTTON);
}

async function isAnyVisible(ids: string[]): Promise<boolean> {
  return browser.execute(
    (testIds) =>
      testIds.some((id) =>
        Array.from(document.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)).some(
          (element) => element.getBoundingClientRect().height > 0,
        ),
      ),
    ids,
  );
}

/** 只接住 /event/report（记录请求体、返回 204）；其它请求原样交给原始 net.fetch。 */
export async function installEventReportRecorder(): Promise<void> {
  await browser.electron.execute((electron, reportPath) => {
    type PassThroughFetch = ((input: unknown, init?: { body?: unknown }) => Promise<unknown>) & {
      __zcodeLoginResultRecorder?: true;
    };
    const host = globalThis as typeof globalThis & { __zcodeLoginResultE2E?: { bodies: string[] } };
    const recorder = (host.__zcodeLoginResultE2E ??= { bodies: [] });
    recorder.bodies.length = 0;
    const net = electron.net as unknown as { fetch: PassThroughFetch };
    if (net.fetch.__zcodeLoginResultRecorder) return;
    const original = net.fetch.bind(electron.net);
    const passThrough: PassThroughFetch = async (input, init) => {
      if (String(input).includes(reportPath)) {
        if (typeof init?.body === "string") recorder.bodies.push(init.body);
        return { ok: true, status: 204 };
      }
      return original(input, init);
    };
    passThrough.__zcodeLoginResultRecorder = true;
    net.fetch = passThrough;
  }, EVENT_REPORT_PATH);
}

export async function readLoginResults(): Promise<LoginResult[]> {
  const bodies = await browser.electron.execute(
    () =>
      (globalThis as typeof globalThis & { __zcodeLoginResultE2E?: { bodies: string[] } })
        .__zcodeLoginResultE2E?.bodies ?? [],
  );
  return bodies.flatMap((body) => {
    try {
      const parsed = JSON.parse(body) as {
        element_name?: string;
        event_extra_detail?: LoginResult;
      };
      return parsed.element_name === "app_login_result" && parsed.event_extra_detail
        ? [parsed.event_extra_detail]
        : [];
    } catch {
      return [];
    }
  });
}

export async function waitForLoginResults(count: number, timeout = 15_000) {
  let results: LoginResult[] = [];
  await browser.waitUntil(
    async () => {
      results = await readLoginResults();
      return results.length >= count;
    },
    { timeout, timeoutMsg: `没有收到第 ${count} 条 app_login_result` },
  );
  return results;
}

/** 经真实 preload → Root 投递一条 OAuth deep link 回调（只有浏览器外部打开被拦截）。 */
export async function sendOAuthDeepLink(url: string): Promise<void> {
  await browser.electron.execute(
    (electron, channel, callbackUrl) => {
      electron.BrowserWindow.getAllWindows()[0]!.webContents.send(channel, callbackUrl);
    },
    PlatformChannels.OAuthCallback,
    url,
  );
}

/** 等一段时间后确认结局条数没有再增加（迟到回调、重复取消不能补报）。 */
export async function expectNoFurtherLoginResults(count: number): Promise<void> {
  await browser.pause(2_000);
  expect(await readLoginResults()).toHaveLength(count);
}
