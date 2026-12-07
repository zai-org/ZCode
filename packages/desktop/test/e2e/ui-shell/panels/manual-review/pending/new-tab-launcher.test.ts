import { ServiceChannels } from "@zcode/shared";
import { BufferReader, deserialize, VSBuffer } from "@zcode/rpc";
import {
  callHandoffHost,
  installHandoffRpcProbe,
  restoreHandoffProbes,
} from "#e2e/helpers/remote-project-handoff-probe";
import { createServer, type Server } from "node:http";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setRendererViewport, clearRendererViewport } from "#e2e/helpers/renderer-viewport";

declare global {
  interface Window {
    __ntlSearchProbe?: { requests: number[][]; restore(): void };
  }
}

let server: Server;
let origin: string;
const active = '[role="tabpanel"][data-state="active"]';
const inputSelector = `${active} [data-testid="new-tab-search"]`;

import { TID_SIDE_PANE_TOGGLE, TID_WORKSPACE_HEADER } from "@zcode/shared/test-ids";
import { prepareV4ConversationE2E } from "#e2e/helpers/v4-conversation";
import { DEFAULT_WORKSPACE, clearAppData } from "#e2e/helpers/desktop-app";

// WebDriver clear 对受控 input 不产生输入事件；真实全选/删除才能更新 React 草稿。
async function enterSearch(value: string) {
  const input = await $(inputSelector);
  await input.click();
  await browser.keys([process.platform === "darwin" ? "Meta" : "Control", "a"]);
  await browser.keys("Backspace");
  if (value) await input.addValue(value);
  await expect(input).toHaveValue(value);
}

async function setOwner(taskId: string) {
  await browser.execute(
    (workspacePath, id) => {
      const store = (
        window as Window & {
          __zcodeSessionStoreE2E?: {
            getState(): { setActiveTaskId(path: string, id: string): void };
          };
        }
      ).__zcodeSessionStoreE2E;
      if (!store) throw new Error("Missing session bridge");
      store.getState().setActiveTaskId(workspacePath, id);
    },
    DEFAULT_WORKSPACE,
    taskId,
  );
  await browser.waitUntil(
    () =>
      browser.execute(
        (id) =>
          document
            .querySelector(`[data-session-id="${id}"]`)
            ?.getAttribute("data-session-lifecycle") === "ready",
        taskId,
      ),
    { timeout: 30_000, timeoutMsg: "任务投影未就绪" },
  );
}

describe("New tab launcher", () => {
  before(async () => {
    await prepareV4ConversationE2E({ skipProvider: true });
    for (const name of ["README-NTL.md", "package.json", "index.ts"]) {
      await writeFile(
        join(DEFAULT_WORKSPACE, name),
        name.endsWith(".json") ? "{}" : "// Search fixture",
      );
    }
    server = createServer((_request, response) => {
      response.writeHead(200, { "Content-Type": "text/html" });
      response.end(
        '<!doctype html><title>New tab history fixture</title><body style="margin:0;min-height:100vh;background:#235aa6;color:white;display:grid;place-items:center"><h1>Recent visit preview</h1></body>',
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture address");
    origin = `http://127.0.0.1:${address.port}`;
    await browser.waitUntil(
      () =>
        browser.execute(() => {
          const pane = document.querySelector('[data-session-id="draft"]');
          return (
            pane?.getAttribute("data-session-lifecycle") === "ready" &&
            Boolean(pane.getAttribute("data-projection-seq"))
          );
        }),
      { timeout: 30_000 },
    );
    await $(
      `[data-testid="${TID_WORKSPACE_HEADER}"] [data-testid="${TID_SIDE_PANE_TOGGLE}"]`,
    ).click();
    await $('[data-testid="new-tab-search"]').waitForDisplayed();
  });
  after(async () => {
    await browser.execute(() => window.__ntlSearchProbe?.restore());
    await restoreHandoffProbes();
    await clearRendererViewport();
    if (server?.listening)
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });
  it("NTL-001 hides task-only tools in drafts and respects office mode", async () => {
    const ids = () =>
      browser.execute(() =>
        Array.from(
          document.querySelectorAll(
            '[role="tabpanel"][data-state="active"] [data-testid="new-tab-tools"] [data-side-pane-open-tab-item]',
          ),
        ).map((el) => el.getAttribute("data-side-pane-open-tab-item")),
      );
    expect(await ids()).toEqual(["files", "browser", "terminal", "review"]);
    // 使用正式模式快捷键，验证恢复的入口过滤后回到编码模式。
    await browser.keys([process.platform === "darwin" ? "Meta" : "Control", "Shift", "u"]);
    await browser.waitUntil(async () => (await ids()).length === 2);
    expect(await ids()).toEqual(["files", "browser"]);
    await browser.keys([process.platform === "darwin" ? "Meta" : "Control", "Shift", "u"]);
    await browser.waitUntil(async () => (await ids()).length === 4);
    expect(await $('[data-testid="new-tab-tools-menu"]').isExisting()).toBe(false);
    expect(await $(`${active} [data-side-pane-open-tab-item="sites"]`).isExisting()).toBe(false);
    expect(
      await $(
        `${active} [data-side-pane-open-tab-item="selection-side-conversation"]`,
      ).isExisting(),
    ).toBe(false);
    // 旧版本偏好不能继续隐藏、排序或限制原有入口。
    await browser.execute(() =>
      localStorage.setItem(
        "zcode-new-tab-tools-v1",
        JSON.stringify({ hidden: ["terminal"], order: ["review"] }),
      ),
    );
    await $("[data-side-pane-add-tab-trigger]").click();
    expect(await ids()).toEqual(["files", "browser", "terminal", "review"]);
    await $(`${active} [data-side-pane-open-tab-item="terminal"]`).click();
    await $('[data-side-pane-tab-id^="terminal:"][data-state="active"]').waitForDisplayed();
    await $("[data-side-pane-add-tab-trigger]").click();
    await $(inputSelector).waitForDisplayed();
  });
  it("NTL-002 searches files and offers a direct URL without opening on composition", async () => {
    const input = await $(inputSelector);
    // 只记录真实发往 Host 的查询；逐字输入不能逐字强刷索引。
    await browser.execute(() => {
      const original = MessagePort.prototype.postMessage;
      const requests: number[][] = [];
      window.__ntlSearchProbe = {
        requests,
        restore() {
          MessagePort.prototype.postMessage = original;
          delete window.__ntlSearchProbe;
        },
      };
      MessagePort.prototype.postMessage = function (message: unknown, options?: unknown) {
        if (
          message instanceof Uint8Array &&
          new TextDecoder().decode(message).includes("searchWorkspaceFiles")
        )
          requests.push(Array.from(message));
        Reflect.apply(original, this, options === undefined ? [message] : [message, options]);
      };
    });
    const probeQuery = "README-NTL.md";
    await enterSearch(probeQuery);
    await expect($('[data-testid="new-tab-result-file"]')).toHaveText(
      expect.stringContaining(probeQuery),
    );
    await enterSearch("");
    for (const char of "https://example.com/abc") {
      await input.addValue(char);
      await browser.waitUntil(
        async () =>
          !(await $('[data-testid="new-tab-results"]').getText()).includes("Searching files"),
      );
    }
    const packets = await browser.execute(() => window.__ntlSearchProbe!.requests);
    const requests = packets.map((packet) => {
      const reader = new BufferReader(VSBuffer.wrap(Uint8Array.from(packet)));
      deserialize(reader);
      return (deserialize(reader) as [{ query: string; refresh?: boolean }])[0];
    });
    // 探针失效时空数组也能通过后面的两条断言，先确认已捕获真实文件查询。
    expect(requests.some((request) => request.query === probeQuery)).toBe(true);
    expect(requests.filter((request) => request.refresh).length).toBeLessThanOrEqual(1);
    expect(requests.some((request) => /^https?:\/\//i.test(request.query))).toBe(false);
    await browser.execute(() => window.__ntlSearchProbe?.restore());
    await browser.keys("Escape");
    await enterSearch("localhost:5175/example?q=1#test");
    await $('[data-testid="new-tab-result-url"]').waitForDisplayed();
    expect(await $('[data-testid="new-tab-result-url"]').getText()).toContain(
      "http://localhost:5175/example?q=1#test",
    );
    await browser.execute(() => {
      document
        .querySelector('[role="tabpanel"][data-state="active"] [data-testid="new-tab-search"]')
        ?.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }),
        );
    });
    expect(await input.isDisplayed()).toBe(true);
    await browser.keys("Escape");
    await $('[data-testid="new-tab-results"]').waitForExist({ reverse: true });
    await enterSearch("README-NTL.md");
    try {
      await $('[data-testid="new-tab-result-file"]').waitForDisplayed({ timeout: 10_000 });
    } catch (error) {
      throw new Error(
        `${String(error)}; popup=${await $('[data-testid="new-tab-results"]').getText()}`,
      );
    }
    const fileIcon = await $('[data-testid="new-tab-result-file"] img');
    await browser.waitUntil(
      async () => (await fileIcon.getAttribute("src"))?.includes("markdown.svg") === true,
    );
    expect(await fileIcon.getProperty("naturalWidth")).toBeGreaterThan(0);
    const tabCount = (await $$("[data-side-pane-tab-id]")).length;
    expect(await $('[data-testid="new-tab-result-url"]').isExisting()).toBe(false);
    expect(await $('[role="option"][aria-selected="true"]').getAttribute("data-testid")).toBe(
      "new-tab-result-file",
    );
    await browser.keys("Enter");
    await browser.waitUntil(async () =>
      (await $('[data-side-pane-tab-id][data-state="active"]').getText()).includes("README-NTL.md"),
    );
    expect((await $$("[data-side-pane-tab-id]")).length).toBe(tabCount);
    await $("[data-side-pane-add-tab-trigger]").click();
    await $(inputSelector).waitForDisplayed();
    for (const name of ["package.json", "index.ts"]) {
      await enterSearch(name);
      await $('[data-testid="new-tab-result-file"]').waitForDisplayed();
      expect(await $('[data-testid="new-tab-result-url"]').isExisting()).toBe(false);
      await browser.keys("Enter");
      await browser.waitUntil(async () =>
        (await $('[data-side-pane-tab-id][data-state="active"]').getText()).includes(name),
      );
      expect(
        await $('[data-side-pane-tab-id][data-state="active"]').getAttribute(
          "data-side-pane-tab-id",
        ),
      ).not.toMatch(/^browser:/);
      await $("[data-side-pane-add-tab-trigger]").click();
      await $(inputSelector).waitForDisplayed();
    }
    // 前面的文件查询已建立 Host 缓存；随后外部创建的文件必须通过空结果补查找到。
    const freshFileName = `fresh-ntl-${Date.now()}.md`;
    await writeFile(join(DEFAULT_WORKSPACE, freshFileName), "# Newly created after indexing");
    const browserTabsBefore = (await $$('[data-side-pane-tab-id^="browser:"]')).length;
    await enterSearch(freshFileName);
    try {
      await $('[data-testid="new-tab-result-file"]').waitForDisplayed({ timeout: 10_000 });
    } catch (error) {
      throw new Error(
        `${String(error)}; fresh-file results=${await $('[data-testid="new-tab-results"]').getText()}`,
      );
    }
    expect(await $('[data-testid="new-tab-result-url"]').isExisting()).toBe(false);
    await browser.keys("Enter");
    await browser.waitUntil(async () =>
      (await $('[data-side-pane-tab-id][data-state="active"]').getText()).includes(freshFileName),
    );
    expect((await $$('[data-side-pane-tab-id^="browser:"]')).length).toBe(browserTabsBefore);
    await $("[data-side-pane-add-tab-trigger]").click();
    await $(inputSelector).waitForDisplayed();
  });
  it("NTL-003 shows real navigation history and removes it from both projections", async () => {
    await browser.keys("Escape");
    // 原夹具只写虚构 task id，Host 返回 Session not found，面板切换依赖失败投影的竞态。
    // 通过公开历史导入建立真实任务，不发送模型请求，再等待任务投影就绪。
    await installHandoffRpcProbe();
    const createHistory = async (title: string) => {
      const result = await callHandoffHost<{ session: { sessionId: string } }>(
        ServiceChannels.ZCodeAgent,
        "createSession",
        [
          {
            workspacePath: DEFAULT_WORKSPACE,
            persistence: "immediate",
            importedHistory: {
              source: "claudeCode",
              title,
              messages: [
                { role: "user", content: title },
                { role: "assistant", content: "Fixture ready" },
              ],
            },
          },
        ],
      );
      return result.session.sessionId;
    };
    const historyId = await createHistory("E2E_NEW_TAB_HISTORY");
    const otherId = await createHistory("E2E_NEW_TAB_OTHER");
    await setOwner(historyId);
    // owner 命令先更新 store，面板 scope 随后投影；旧输入仍可见时点击会误收起新面板。
    await browser.waitUntil(async () => !(await $(inputSelector).isDisplayed()));
    await $(
      `[data-testid="${TID_WORKSPACE_HEADER}"] [data-testid="${TID_SIDE_PANE_TOGGLE}"]`,
    ).click();
    await $(inputSelector).waitForDisplayed();
    expect(
      (await $$(`${active} [data-testid="new-tab-tools"] [data-side-pane-open-tab-item]`)).length,
    ).toBe(6);
    await enterSearch(`${origin}/visited`);
    await browser.keys("Enter");
    await $('[data-side-pane-tab-id^="browser:"][data-state="active"]').waitForDisplayed();
    await browser.waitUntil(
      () =>
        browser.electron.execute(
          (electron, url) =>
            electron.webContents
              .getAllWebContents()
              .some(
                (contents) =>
                  contents.getURL() === url && contents.getTitle() === "New tab history fixture",
              ),
          `${origin}/visited`,
        ),
      { timeout: 20_000 },
    );
    // 先观察真实截图缓存完成；立即隐藏页面会按产品规则取消在途采集。
    await browser.waitUntil(
      () =>
        browser.execute(async (url) => {
          return await new Promise<boolean>((resolve) => {
            const open = indexedDB.open("zcode-browser-visit-previews", 1);
            open.onerror = () => resolve(false);
            open.onsuccess = () => {
              const db = open.result;
              if (!db.objectStoreNames.contains("previews")) {
                db.close();
                resolve(false);
                return;
              }
              const request = db.transaction("previews").objectStore("previews").getAll();
              request.onsuccess = () => {
                resolve(request.result.some((row) => row.url === url));
                db.close();
              };
              request.onerror = () => {
                db.close();
                resolve(false);
              };
            };
          });
        }, `${origin}/visited`),
      { timeout: 20000, timeoutMsg: "页面显示期间未生成预览缓存" },
    );
    await $("[data-side-pane-add-tab-trigger]").click();
    const card = await $(`${active} [data-testid="new-tab-recent-card"]`);
    await card.waitForDisplayed();
    expect(await card.getText()).toContain("New tab history fixture");
    const preview = await card.$('[data-testid="new-tab-recent-preview"]');
    await preview.waitForDisplayed({ timeout: 20_000 });
    await browser.waitUntil(() =>
      preview.execute((image) => {
        const node = image as HTMLImageElement;
        return (
          node.complete &&
          node.naturalWidth === 320 &&
          node.src.startsWith("data:image/jpeg;base64,")
        );
      }),
    );
    await preview.scrollIntoView();
    const pixel = (await preview.execute((image) => {
      const canvas = document.createElement("canvas");
      canvas.width = 320;
      canvas.height = 240;
      const ctx = canvas.getContext("2d")!;
      ctx.drawImage(image as HTMLImageElement, 0, 0, 320, 240);
      return Array.from(ctx.getImageData(20, 20, 1, 1).data);
    })) as number[];
    expect(pixel[2]).toBeGreaterThan(130);
    expect(pixel[0]).toBeLessThan(65);
    await browser.saveScreenshot(
      join(process.env.ZCODE_E2E_ARTIFACT_DIR || process.cwd(), "new-tab-recent.png"),
    );
    await setOwner(otherId);
    await browser.waitUntil(async () => !(await $(inputSelector).isDisplayed()));
    await $(
      `[data-testid="${TID_WORKSPACE_HEADER}"] [data-testid="${TID_SIDE_PANE_TOGGLE}"]`,
    ).click();
    await $(inputSelector).waitForDisplayed();
    await $(`${active} [data-testid="new-tab-recent-card"]`).waitForDisplayed();
    await setOwner(historyId);
    await $(`${active} [data-testid="new-tab-recent-card"]`).waitForDisplayed();
    await $(inputSelector).click();
    await $('[data-testid="new-tab-result-visit"]').waitForDisplayed();
    expect(await $('[data-testid="new-tab-result-visit"]').getText()).toContain(
      `${origin}/visited`,
    );
    await browser.keys("Escape");
    await card.moveTo();
    await card.$("button[aria-label]").click();
    await card.waitForExist({ reverse: true });
    expect(await $(`${active} [data-testid="new-tab-recent"]`).isExisting()).toBe(false);
    await $(inputSelector).click();
    expect(await $('[data-testid="new-tab-result-visit"]').isExisting()).toBe(false);
    await browser.keys("Escape");
  });
  it("NTL-004 fits narrow and wide panes in both themes and languages", async () => {
    await $('[data-testid="side-pane-full-view-toggle"]').click();
    for (const theme of ["zai-light", "zai-dark"]) {
      for (const width of [1200, 390]) {
        await setRendererViewport(width, 900);
        await browser.execute(
          (value, locale) => {
            const actions = (
              window as Window & {
                __testActions?: { setTheme(theme: string): void; setLocale(locale: string): void };
              }
            ).__testActions;
            if (!actions) throw new Error("Missing theme actions");
            actions.setTheme(value);
            actions.setLocale(locale);
          },
          theme,
          width === 390 ? "zh-CN" : "en-US",
        );
        await $(inputSelector).waitForDisplayed();
        await browser.waitUntil(() =>
          browser.execute(
            (value) => document.documentElement.classList.contains(`theme-${value}`),
            theme,
          ),
        );
        // 主题 token 已切换后，按钮和输入框还有颜色 transition；等待它们完成再截图。
        await browser.execute(async () => {
          await Promise.all(
            document
              .getAnimations()
              .filter((animation) => animation.effect?.getComputedTiming().iterations !== Infinity)
              .map((animation) => animation.finished.catch(() => undefined)),
          );
        });
        expect(
          await browser.execute(() => {
            const panel = document.querySelector(
              '[role="tabpanel"][data-state="active"] .side-pane-open-tab-shell',
            );
            return panel ? panel.scrollWidth <= panel.clientWidth + 1 : false;
          }),
        ).toBe(true);
        await browser.saveScreenshot(
          join(
            process.env.ZCODE_E2E_ARTIFACT_DIR || process.cwd(),
            `new-tab-${theme}-${width}.png`,
          ),
        );
        await enterSearch("localhost:5175/long-path?query=example#test");
        await $('[data-testid="new-tab-results"]').waitForDisplayed();
        // Radix 浮层自带缩放动画，几何验收等待实际动画完成，不使用固定 sleep。
        await browser.execute(async () => {
          const list = document.querySelector('[data-testid="new-tab-results"]');
          await Promise.all(
            list?.getAnimations().map((animation) => animation.finished.catch(() => undefined)) ??
              [],
          );
        });
        const widths = await browser.execute(() => {
          const input = document
            .querySelector('[role="tabpanel"][data-state="active"] [data-testid="new-tab-search"]')!
            .getBoundingClientRect();
          const list = document
            .querySelector('[data-testid="new-tab-results"]')!
            .getBoundingClientRect();
          return {
            input: input.width,
            list: list.width,
            right: list.right,
            viewport: window.innerWidth,
          };
        });
        expect(Math.abs(widths.input - widths.list)).toBeLessThan(2);
        expect(widths.right).toBeLessThanOrEqual(widths.viewport);
        await browser.saveScreenshot(
          join(
            process.env.ZCODE_E2E_ARTIFACT_DIR || process.cwd(),
            `new-tab-search-${theme}-${width}.png`,
          ),
        );
        await browser.keys("Escape");
        await enterSearch("");
        await browser.keys("Escape");
      }
    }
  });
});
