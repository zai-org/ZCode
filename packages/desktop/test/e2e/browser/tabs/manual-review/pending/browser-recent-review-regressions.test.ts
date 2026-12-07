import type { Server } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PlatformChannels } from "@zcode/shared";
import { TID_BROWSER_MORE_BUTTON, TID_BROWSER_EXPORT_PNG_ITEM } from "@zcode/shared/test-ids";
import { clearAppData, clickTestIdByWebDriver } from "#e2e/helpers/desktop-app";
import {
  openFirstBrowserTab,
  requestAdditionalBrowserTab,
  readBrowserTabIds,
} from "#e2e/helpers/browser-side-pane";
import {
  startFixtureServer,
  closeFixtureServer,
  navigateBrowser,
} from "#e2e/helpers/browser-design-mode";
import {
  prepareV4ConversationE2E,
  sendV4Prompt,
  getV4PaneSnapshot,
  waitForV4Pane,
} from "#e2e/helpers/v4-conversation";

let server: Server | null = null;
let origin = "";
let folder = "";
let sameUrlVisits = 0;
// CR-02/03：只在测试中观测 IPC 与挂住原生取帧，不给产品增加测试开关。
describe("Recent preview review regressions (pending)", () => {
  before(async () => {
    ({ server, origin } = await startFixtureServer((req, res) => {
      res.setHeader("content-type", "text/html");
      const color = req.url === "/same" && ++sameUrlVisits > 1 ? "#22cc44" : "#235aa6";
      res.setHeader("cache-control", "no-store");
      res.end(
        `<title>Review fixture</title><body style="background:${color}">review fixture</body>`,
      );
    }));
    folder = await mkdtemp(join(tmpdir(), "recent-review-"));
    await prepareV4ConversationE2E();
    await browser.electron.execute((electron, channel) => {
      const handlers = Reflect.get(electron.ipcMain, "_invokeHandlers") as Map<
        string,
        (...args: unknown[]) => unknown
      >;
      const original = handlers.get(channel)!;
      const probe = { calls: [] as unknown[], restore: () => handlers.set(channel, original) };
      Reflect.set(globalThis, "__recentAttachProbe", probe);
      handlers.set(channel, (...args) => {
        probe.calls.push(args[1]);
        return original(...args);
      });
    }, PlatformChannels.BrowserViewAttachGuest);
    await openFirstBrowserTab();
    await navigateBrowser(`${origin}/initial`, "Review fixture", origin);
  });
  after(async () => {
    await browser.electron.execute(() => {
      Reflect.get(globalThis, "__recentCaptureProbe")?.release?.();
      Reflect.get(globalThis, "__recentCaptureProbe")?.restore?.();
      Reflect.get(globalThis, "__recentAttachProbe")?.restore?.();
    });
    await browser.electron.restoreAllMocks();
    await closeFixtureServer(server);
    await clearAppData();
    if (folder) await rm(folder, { recursive: true, force: true });
  });
  it("CR-02: draft promotion reports the new session for the same guest", async function () {
    this.timeout(120_000);
    const before = await browser.electron.execute(
      () => Reflect.get(globalThis, "__recentAttachProbe").calls,
    );
    const guestId = before.at(-1).webContentsId as number;
    await sendV4Prompt('E2E_RECENT_OWNER: Reply with exactly "upstream-e2e-ok".');
    await waitForV4Pane(
      (s) => Boolean(s.sessionId && s.sessionId !== "draft"),
      "draft did not promote",
    );
    const sessionId = (await getV4PaneSnapshot()).sessionId;
    await browser.waitUntil(
      async () =>
        browser.electron.execute(
          (_electron, id, session) =>
            Reflect.get(globalThis, "__recentAttachProbe").calls.some(
              (r: { webContentsId: number; sessionId?: string }) =>
                r.webContentsId === id && r.sessionId === session,
            ),
          guestId,
          sessionId,
        ),
      { timeout: 15_000, timeoutMsg: "same guest never attached to promoted task" },
    );
  });
  it("CR-03: PNG export waits for automatic preview instead of failing busy", async function () {
    this.timeout(90_000);
    await browser.electron.execute((electron, prefix) => {
      const guest = electron.webContents
        .getAllWebContents()
        .find((w) => w.getType() === "webview" && w.getURL().startsWith(prefix));
      if (!guest) throw new Error("missing fixture guest");
      const original = guest.capturePage.bind(guest);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const probe = {
        calls: 0,
        release,
        restore: () => {
          delete (guest as unknown as { capturePage?: unknown }).capturePage;
        },
      };
      Reflect.set(globalThis, "__recentCaptureProbe", probe);
      guest.capturePage = async (...args) => {
        probe.calls++;
        if (probe.calls === 1) await gate;
        return original(...args);
      };
    }, origin);
    await navigateBrowser(`${origin}/second`, "Review fixture", origin);
    await browser.waitUntil(
      async () =>
        browser.electron.execute(() => Reflect.get(globalThis, "__recentCaptureProbe").calls > 0),
      { timeout: 15_000 },
    );
    const output = join(folder, "export.png");
    const dialog = await browser.electron.mock("dialog", "showSaveDialog");
    await dialog.mockResolvedValueOnce({ canceled: false, filePath: output });
    await clickTestIdByWebDriver(TID_BROWSER_MORE_BUTTON);
    await clickTestIdByWebDriver(TID_BROWSER_EXPORT_PNG_ITEM);
    await browser.electron.execute(() => Reflect.get(globalThis, "__recentCaptureProbe").release());
    await browser.waitUntil(
      async () => {
        try {
          return (await readFile(output))
            .subarray(0, 4)
            .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        } catch {
          return false;
        }
      },
      { timeout: 20_000, timeoutMsg: "export failed while preview held capture" },
    );
  });
  it("CR-03 navigation: queued export does not save the next document", async function () {
    this.timeout(90_000);
    await browser.electron.execute((electron, prefix) => {
      Reflect.get(globalThis, "__recentCaptureProbe")?.restore();
      const guest = electron.webContents
        .getAllWebContents()
        .find((w) => w.getType() === "webview" && w.getURL().startsWith(prefix));
      if (!guest) throw new Error("missing guest");
      const original = guest.capturePage.bind(guest);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const probe = {
        calls: 0,
        release,
        restore: () => {
          delete (guest as unknown as { capturePage?: unknown }).capturePage;
        },
      };
      Reflect.set(globalThis, "__recentCaptureProbe", probe);
      guest.capturePage = async (...args) => {
        probe.calls++;
        if (probe.calls === 1) await gate;
        return original(...args);
      };
    }, origin);
    await navigateBrowser(`${origin}/queue-a`, "Review fixture", origin);
    await browser.waitUntil(async () =>
      browser.electron.execute(() => Reflect.get(globalThis, "__recentCaptureProbe").calls > 0),
    );
    const dialog = await browser.electron.mock("dialog", "showSaveDialog");
    await dialog.mockResolvedValue({ canceled: false, filePath: join(folder, "navigation.png") });
    await clickTestIdByWebDriver(TID_BROWSER_MORE_BUTTON);
    await clickTestIdByWebDriver(TID_BROWSER_EXPORT_PNG_ITEM);
    await navigateBrowser(`${origin}/queue-b`, "Review fixture", origin);
    await browser.electron.execute(() => Reflect.get(globalThis, "__recentCaptureProbe").release());
    // 等按钮从导出中的禁用态恢复，证明旧请求已结算，然后再检查未调用保存。
    await clickTestIdByWebDriver(TID_BROWSER_MORE_BUTTON);
    await browser.waitUntil(async () =>
      (await $(`[data-testid="${TID_BROWSER_EXPORT_PNG_ITEM}"]`)).isEnabled(),
    );
    expect(dialog.mock.calls.length).toBe(0);
    await clickTestIdByWebDriver(TID_BROWSER_EXPORT_PNG_ITEM);
    await browser.waitUntil(
      async () => {
        try {
          return (await readFile(join(folder, "navigation.png")))
            .subarray(0, 4)
            .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        } catch {
          return false;
        }
      },
      { timeout: 20_000, timeoutMsg: "new document could not export after cancellation" },
    );
    await browser.electron.execute(() => Reflect.get(globalThis, "__recentCaptureProbe").restore());
  });

  it("CR-02 visit: returning to an older same-URL tab cannot overwrite the newer preview", async function () {
    this.timeout(90_000);
    await navigateBrowser(`${origin}/same`, "Review fixture", origin);
    const firstTab = (await readBrowserTabIds())[0]!;
    const firstPreview = await waitPreview(`${origin}/same`);
    const oldGuest = await browser.electron.execute(
      (electron, url) =>
        electron.webContents
          .getAllWebContents()
          .find((w) => w.getType() === "webview" && w.getURL() === url)!.id,
      `${origin}/same`,
    );
    await requestAdditionalBrowserTab();
    // 两个 tab 都保留 DOM；全局地址选择器会命中隐藏的旧 tab，必须操作 active 面板。
    const address = await $(
      '[role="tabpanel"][data-state="active"] [data-testid="browser-address-input"]',
    );
    await address.setValue(`${origin}/same`);
    await address.click();
    await browser.keys("Enter");
    let secondPreview = "";
    await browser.waitUntil(
      async () => {
        secondPreview = await readPreview(`${origin}/same`);
        return Boolean(secondPreview && secondPreview !== firstPreview);
      },
      { timeout: 20_000 },
    );
    await browser.electron.execute((electron, id) => {
      const guest = electron.webContents.fromId(id)!;
      const original = guest.capturePage.bind(guest);
      Reflect.set(globalThis, "__oldTabCaptures", 0);
      guest.capturePage = (...args) => {
        Reflect.set(
          globalThis,
          "__oldTabCaptures",
          Reflect.get(globalThis, "__oldTabCaptures") + 1,
        );
        return original(...args);
      };
    }, oldGuest);
    await $(`[data-side-pane-tab-id="${firstTab}"]`).click();
    await browser.waitUntil(async () =>
      (await $(`[data-side-pane-tab-id="${firstTab}"]`))
        .getAttribute("data-state")
        .then((s) => s === "active"),
    );
    await browser.executeAsync((done) => {
      let frames = 0;
      const tick = () => {
        if (++frames === 6) done();
        else requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    expect(await browser.electron.execute(() => Reflect.get(globalThis, "__oldTabCaptures"))).toBe(
      0,
    );
    expect(await readPreview(`${origin}/same`)).toBe(secondPreview);
    const readHistory = () =>
      browser.execute(
        (url) =>
          Object.keys(localStorage)
            .filter((key) => key.startsWith("zcode-browser-recent-visits:"))
            .flatMap((key) => JSON.parse(localStorage.getItem(key) ?? "[]"))
            .find((row: { url: string }) => row.url === url),
        `${origin}/same`,
      );
    const newerHistory = await readHistory();
    await browser.electron.execute(async (electron, id) => {
      await electron.webContents
        .fromId(id)!
        .executeJavaScript(`document.title = 'Old tab late title';`);
    }, oldGuest);
    await browser.waitUntil(async () =>
      (await $(`[data-side-pane-tab-id="${firstTab}"]`))
        .getText()
        .then((text) => text.includes("Old tab late title")),
    );
    // 自身 tab 接受标题变化，但共享历史仍属于较新的访问。
    expect(await readHistory()).toEqual(newerHistory);
    await browser.execute(() => {
      const panel = document.querySelector('[role="tabpanel"][data-state="active"]');
      const guest = panel?.querySelector("webview");
      guest?.dispatchEvent(
        Object.assign(new Event("page-favicon-updated"), {
          favicons: ["https://example.com/old-tab.ico"],
        }),
      );
    });
    expect(await readHistory()).toEqual(newerHistory);

    await browser.electron.execute((electron, id) => {
      const guest = electron.webContents.fromId(id);
      if (guest) delete (guest as unknown as { capturePage?: unknown }).capturePage;
    }, oldGuest);
  });
});

async function readPreview(url: string): Promise<string> {
  return browser.execute(
    async (target) =>
      new Promise<string>((resolve, reject) => {
        const open = indexedDB.open("zcode-browser-visit-previews", 1);
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const read = db.transaction("previews").objectStore("previews").getAll();
          read.onsuccess = () => {
            resolve(
              (read.result as Array<{ url: string; data: string }>).find((r) => r.url === target)
                ?.data ?? "",
            );
            db.close();
          };
          read.onerror = () => reject(read.error);
        };
      }),
    url,
  );
}
async function waitPreview(url: string): Promise<string> {
  let data = "";
  await browser.waitUntil(
    async () => {
      data = await readPreview(url);
      return Boolean(data);
    },
    { timeout: 20_000 },
  );
  return data;
}
