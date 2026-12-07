import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  TID_BROWSER_ADDRESS_INPUT,
  TID_BROWSER_MORE_BUTTON,
  TID_BROWSER_OPEN_EXTERNAL_ITEM,
  TID_BROWSER_REFRESH_BUTTON,
  TID_BROWSER_WEBVIEW,
} from "@zcode/shared/test-ids";
import { clickTestIdByWebDriver } from "#e2e/helpers/desktop-app";
import {
  clickCloseButton,
  openFirstBrowserTab,
  readBrowserTabIds,
  waitForTabCount,
} from "#e2e/helpers/browser-side-pane";
import { prepareConversationE2E } from "#e2e/helpers/conversation-session";

type ElectronMock = Awaited<ReturnType<typeof browser.electron.mock>>;

describe("内置浏览器「在默认浏览器中打开」对本地 file URL 的分流", () => {
  let tempDir: string;
  let fileUrl: string;
  let shellOpenExternal: ElectronMock;
  let shellOpenPath: ElectronMock;

  before(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "zcode-e2e-file-url-"));
    const assetDir = join(tempDir, "04 素材");
    await mkdir(assetDir);
    await writeFile(
      join(assetDir, "页面.html"),
      "<!doctype html><html><body><h1>本地预览页面</h1></body></html>",
      "utf8",
    );
    fileUrl = pathToFileURL(join(assetDir, "页面.html")).href;
  });

  after(async () => {
    await browser.electron.restoreAllMocks();
    await rm(tempDir, { recursive: true, force: true });
  });

  it("中文与空格路径的 file URL 经 shell.openPath 用解码后的本地路径打开", async function () {
    this.timeout(240_000);
    shellOpenExternal = await browser.electron.mock("shell", "openExternal");
    await shellOpenExternal.mockResolvedValue(undefined);
    shellOpenPath = await browser.electron.mock("shell", "openPath");
    await shellOpenPath.mockResolvedValue("");

    await prepareConversationE2E({ skipProvider: true });
    await openFirstBrowserTab();

    const addressInput = await $(`[data-testid="${TID_BROWSER_ADDRESS_INPUT}"]`);
    await addressInput.setValue(fileUrl);
    await browser.keys("Enter");

    await waitForBrowserReady();

    await clickTestIdByWebDriver(TID_BROWSER_MORE_BUTTON);
    await clickTestIdByWebDriver(TID_BROWSER_OPEN_EXTERNAL_ITEM);

    await browser.waitUntil(
      async () => {
        try {
          await expect(shellOpenPath).toHaveBeenCalledWith(
            expect.stringContaining(join("04 素材", "页面.html")),
          );
          return true;
        } catch {
          return false;
        }
      },
      { timeout: 15_000, timeoutMsg: "file URL 没有走 shell.openPath 打开本地路径" },
    );
    await expect(shellOpenPath).not.toHaveBeenCalledWith(expect.stringContaining("%"));
    await expect(shellOpenExternal).not.toHaveBeenCalled();
  });

  // ZP-20261117-05：页面用 history.replaceState 改写预览地址（同 origin，不重新加载），
  // 「在默认浏览器中打开」只能打开 main 验签还原的 HTML，不能按页面改写后的地址打开目录外或非 HTML 文件。
  it("预览页改写地址后，外部打开只认 main 验签的 HTML 源文件", async function () {
    this.timeout(240_000);
    const projectDir = join(tempDir, "project");
    const outsideDir = join(tempDir, "outside");
    await Promise.all([mkdir(projectDir), mkdir(outsideDir)]);
    await Promise.all([
      writeFile(join(projectDir, "probe.html"), "<!doctype html><title>probe</title><p>probe</p>"),
      writeFile(join(projectDir, "notes.txt"), "notes"),
      writeFile(join(outsideDir, "outside.html"), "<!doctype html><title>outside</title>"),
    ]);
    shellOpenExternal = await browser.electron.mock("shell", "openExternal");
    await shellOpenExternal.mockResolvedValue(undefined);
    shellOpenPath = await browser.electron.mock("shell", "openPath");
    await shellOpenPath.mockResolvedValue("");

    await prepareConversationE2E({ skipProvider: true });
    // 上一条用例的 tab 仍在：关掉后从一个 tab 起步
    for (const tabId of await readBrowserTabIds()) await clickCloseButton(tabId);
    await waitForTabCount(0);
    await openFirstBrowserTab();
    const addressInput = await $(`[data-testid="${TID_BROWSER_ADDRESS_INPUT}"]`);
    await addressInput.setValue(pathToFileURL(join(projectDir, "probe.html")).href);
    await browser.keys("Enter");
    await waitForBrowserReady();
    await browser.waitUntil(async () => (await runInGuest("document.title")) === "probe", {
      timeout: 30_000,
      timeoutMsg: "本地 HTML 未加载",
    });
    const previewUrl = (await runInGuest("location.href")) as string;

    // 1. 源目录段改到目录外（hostname 签名不变）；2. 同目录内改成非 HTML 文件；
    // 3. 同目录内指向目录外 HTML 的硬链接（realpath 认不出，靠 nlink 拒绝，!3841 CR-01）；
    // 4. 同目录内指向目录外 HTML 的符号链接（Windows 建文件符号链接需要权限，跳过）。都不能打开。
    // 同目录的路径按原预览地址解析，不能写相对路径：上一步改写后，相对路径会落到改写后的目录里。
    const outsideRoot = encodeURIComponent(`${pathToFileURL(outsideDir).href}/`);
    await link(join(outsideDir, "outside.html"), join(projectDir, "alias.html"));
    const forgedPaths = [
      `/${outsideRoot}/outside.html`,
      new URL("notes.txt", previewUrl).pathname,
      new URL("alias.html", previewUrl).pathname,
    ];
    if (process.platform !== "win32") {
      await symlink(join(outsideDir, "outside.html"), join(projectDir, "link.html"));
      forgedPaths.push(new URL("link.html", previewUrl).pathname);
    }
    for (const forgedPath of forgedPaths) {
      await shellOpenPath.mockClear();
      await runInGuest(`history.replaceState(null, "", ${JSON.stringify(forgedPath)})`);
      await clickTestIdByWebDriver(TID_BROWSER_MORE_BUTTON);
      await clickTestIdByWebDriver(TID_BROWSER_OPEN_EXTERNAL_ITEM);
      await browser.pause(2_000);
      await expect(shellOpenPath).not.toHaveBeenCalled();
    }

    // 改回原地址：仍能打开原 HTML，说明拒绝来自验签而不是入口失效。
    await runInGuest(`history.replaceState(null, "", ${JSON.stringify(previewUrl)})`);
    await clickTestIdByWebDriver(TID_BROWSER_MORE_BUTTON);
    await clickTestIdByWebDriver(TID_BROWSER_OPEN_EXTERNAL_ITEM);
    await browser.waitUntil(
      async () => {
        try {
          await expect(shellOpenPath).toHaveBeenCalledWith(
            expect.stringContaining(join("project", "probe.html")),
          );
          return true;
        } catch {
          return false;
        }
      },
      { timeout: 15_000, timeoutMsg: "原预览地址没有走 shell.openPath 打开" },
    );
    await expect(shellOpenPath).not.toHaveBeenCalledWith(expect.stringContaining("outside"));
    await expect(shellOpenExternal).not.toHaveBeenCalled();
  });
});

async function runInGuest(script: string): Promise<unknown> {
  return browser.execute(
    async (testId, code) => {
      const guest = document.querySelector(`[data-testid="${testId}"]`) as
        | (HTMLElement & { executeJavaScript(code: string): Promise<unknown> })
        | null;
      if (!guest) throw new Error("Browser guest is missing");
      return guest.executeJavaScript(code);
    },
    TID_BROWSER_WEBVIEW,
    script,
  );
}

async function waitForBrowserReady(): Promise<void> {
  await browser.waitUntil(
    () =>
      browser.execute((refreshTestId: string) => {
        const refresh = document.querySelector<HTMLButtonElement>(
          `[data-testid="${refreshTestId}"]`,
        );
        return (
          !!refresh &&
          !refresh.disabled &&
          refresh.getAttribute("aria-disabled") !== "true" &&
          refresh.getAttribute("data-disabled") !== "true"
        );
      }, TID_BROWSER_REFRESH_BUTTON),
    { timeout: 30_000, timeoutMsg: "内置浏览器没有加载完本地 file URL" },
  );
}
