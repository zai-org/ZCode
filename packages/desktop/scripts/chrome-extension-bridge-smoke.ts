/**
 * Chrome 扩展 Browser Use 的可重复浏览器验收（docs/browser-use/2026-11-18-chrome-extension-backend-spec.md §9）。
 *
 * 真实链路：Playwright 启动的 Chromium 加载 resources/chrome-extension → 扩展 service worker 探测并连上
 * ChromeExtensionBridgeServer → ChromeExtensionBrowserBackend 执行与模型同一套 BrowserCommand。
 * 不使用 mock：页面、扩展、chrome.debugger、WebSocket 都是真实的。
 *
 * 用法：pnpm --filter @zcode/desktop test:chrome-extension-bridge-smoke [-- --headed] [--channel=msedge]
 * `--channel` 取 Playwright 浏览器渠道，默认 Playwright 自带的 chromium；`msedge` 验收本机 Microsoft Edge。
 * Google Chrome 品牌版自 137 起不接受 `--load-extension`，不能用这个脚本加载（见 spec §9）。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type BrowserContext } from "playwright-core";
import sharp from "sharp";
import { WebSocket } from "ws";
import type { BrowserCommand, BrowserCommandResult } from "@zcode/shared";
import { ChromeExtensionBridgeServer } from "../src/main/browserView/chromeExtension/chromeExtensionBridgeServer.js";
import type { ChromeExtensionExecutionContext } from "../src/main/browserView/chromeExtension/contract.js";
import type { ChromeExtensionConnection } from "../src/main/browserView/chromeExtension/chromeExtensionConnection.js";
import {
  CHROME_EXTENSION_BRIDGE_PATH,
  ZCODE_CHROME_EXTENSION_DEV_ID,
} from "../src/main/browserView/chromeExtension/chromeExtensionProtocol.js";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const extensionDir = resolve(scriptDir, "../resources/chrome-extension");
const headed = process.argv.includes("--headed");
const channel =
  process.argv.find((arg) => arg.startsWith("--channel="))?.slice("--channel=".length) ??
  "chromium";
const CONNECT_TIMEOUT_MS = 20_000;

const PAGE_HTML = `<!doctype html>
<html>
  <head><title>Bridge Smoke</title></head>
  <body>
    <h1>ZCode Bridge Smoke</h1>
    <label>Name <input id="name" aria-label="Name" /></label>
    <button id="greet" onclick="document.getElementById('out').textContent = 'Hello, ' + document.getElementById('name').value">Greet</button>
    <p id="out"></p>
    <button id="ask" onclick="setTimeout(() => { document.getElementById('answer').textContent = confirm('Proceed?') ? 'yes' : 'no'; }, 0)">Ask</button>
    <p id="answer"></p>
    <input id="keys" aria-label="Keys" />
    <a href="/second">Second page</a>
  </body>
</html>`;

const SECOND_HTML = `<!doctype html><html><head><title>Second</title></head><body><p id="second">second page</p></body></html>`;

function log(step: string, detail?: unknown): void {
  console.log(`[smoke] ${step}${detail === undefined ? "" : ` ${JSON.stringify(detail)}`}`);
}

async function startPageServer(): Promise<{ server: Server; origin: string }> {
  const server = createServer((request, response) => {
    const body = request.url?.startsWith("/second") ? SECOND_HTML : PAGE_HTML;
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(body);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  assert(address && typeof address === "object");
  return { server, origin: `http://127.0.0.1:${address.port}` };
}

async function waitFor<T>(
  label: string,
  probe: () => T | undefined | Promise<T | undefined>,
  timeoutMs = CONNECT_TIMEOUT_MS,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value !== undefined) return value;
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function expectOk(result: BrowserCommandResult, label: string): BrowserCommandResult {
  assert.equal(result.ok, true, `${label} failed: ${JSON.stringify(result.error)}`);
  return result;
}

async function rejectsUpgrade(port: number, headers: Record<string, string>): Promise<boolean> {
  return await new Promise<boolean>((done) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}${CHROME_EXTENSION_BRIDGE_PATH}`, {
      headers,
    });
    socket.once("open", () => {
      socket.close();
      done(false);
    });
    socket.once("error", () => done(true));
    socket.once("unexpected-response", () => done(true));
  });
}

async function main(): Promise<void> {
  const { server: pageServer, origin } = await startPageServer();
  const userDataDir = await mkdtemp(join(tmpdir(), "zcode-chrome-ext-smoke-"));
  // executor 链路会加载 main logger，它在导入时就确定日志目录；验收日志写进临时目录，不污染用户日志。
  process.env.ZCODE_ENV ??= "test";
  process.env.ZCODE_E2E_RUNTIME_LOG_DIR ??= join(userDataDir, "logs");
  const { ChromeExtensionBrowserBackend } =
    await import("../src/main/browserView/chromeExtension/chromeExtensionBrowserBackend.js");
  const backend = new ChromeExtensionBrowserBackend({
    logger: { info: (m) => log(m), warn: (m) => log(m), debug: () => undefined },
    // 生产装配用 Electron nativeImage；验收在纯 Node 里运行，用等价的 sharp 实现验证 CSS 像素归一化。
    resizeScreenshotToCssPixels: async (base64Png, target) =>
      (
        await sharp(Buffer.from(base64Png, "base64"))
          .resize(target.width, target.height)
          .png()
          .toBuffer()
      ).toString("base64"),
  });
  const connections: ChromeExtensionConnection[] = [];
  const bridge = new ChromeExtensionBridgeServer({
    appName: "ZCode Smoke",
    logger: { info: (m) => log(m), warn: (m) => log(m), debug: () => undefined },
    onConnection: (connection) => {
      connections.push(connection);
      backend.attachConnection(connection);
    },
  });
  let context: BrowserContext | undefined;
  try {
    const port = await bridge.start();
    assert(port !== undefined, "bridge must bind one of the extension ports");
    log("bridge listening", { port });

    // 安全边界：网页 Origin、其他扩展 Origin、错误 Host 都必须被拒绝。
    assert(
      await rejectsUpgrade(port, { origin: "https://evil.example" }),
      "web origin must be rejected",
    );
    assert(
      await rejectsUpgrade(port, { origin: "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }),
      "foreign extension origin must be rejected",
    );
    assert(
      await rejectsUpgrade(port, {
        origin: `chrome-extension://${ZCODE_CHROME_EXTENSION_DEV_ID}`,
        host: "evil.example",
      }),
      "non-loopback host must be rejected",
    );
    log("security checks passed");

    context = await chromium.launchPersistentContext(userDataDir, {
      channel,
      headless: !headed,
      viewport: null,
      args: [`--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`],
    });
    // Playwright 在没有 dialog 监听时会自动关闭弹窗；挂一个空监听，让弹窗留给扩展链路处理。
    context.on("page", (page) => page.on("dialog", () => undefined));
    const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
    assert(
      worker.url().startsWith(`chrome-extension://${ZCODE_CHROME_EXTENSION_DEV_ID}/`),
      worker.url(),
    );
    log("extension loaded", { id: ZCODE_CHROME_EXTENSION_DEV_ID });

    // 开发机自己的 Chrome 若装了扩展，也会连上本脚本的 bridge；只认本脚本启动的浏览器实例。
    const instanceId = await waitFor("extension instance id", async () => {
      const stored = await worker.evaluate(async (key) => {
        const extensionApi = globalThis as unknown as {
          chrome: { storage: { local: { get(key: string): Promise<Record<string, unknown>> } } };
        };
        return (await extensionApi.chrome.storage.local.get(key))[key];
      }, "zcodeBridgeInstanceId");
      return typeof stored === "string" ? stored : undefined;
    });
    const ownBrowserId = `extension:${instanceId}`;
    const ownDescriptor = () => backend.descriptors().find((item) => item.id === ownBrowserId);
    const descriptor = await waitFor("extension descriptor", ownDescriptor);
    assert.equal(descriptor.type, "extension");
    if (channel === "msedge") assert.equal(descriptor.metadata?.browserName, "Microsoft Edge");
    log("descriptor", descriptor);

    const ctx: ChromeExtensionExecutionContext = {
      requestId: "",
      browserId: descriptor.id,
      browserGeneration: descriptor.generation,
      sessionId: "smoke-session",
      turnId: "turn-1",
      workspaceKey: "/Users/dev/smoke",
    };
    let requestCounter = 0;
    const run = async (
      command: BrowserCommand,
      override: Partial<ChromeExtensionExecutionContext> = {},
    ) =>
      await backend.execute({ ...ctx, ...override, requestId: `req-${++requestCounter}` }, command);

    // 1. 新建受控 tab 并导航。
    const created = expectOk(await run({ method: "newTab" }), "newTab");
    const tabId = created.tab?.tabId;
    assert(tabId, "newTab must return a tab id");
    assert.equal(created.meta?.backendType, "extension");
    const navigated = expectOk(
      await run({ method: "navigate", url: `${origin}/`, tabId }),
      "navigate",
    );
    assert.equal(navigated.state?.title, "Bridge Smoke");
    log("navigate", navigated.state);

    // 2. Playwright DOM 快照 + locator 输入与点击（模型默认路径）。
    const dom = expectOk(
      await run({ method: "playwright", action: { name: "domSnapshot" }, tabId }),
      "domSnapshot",
    );
    assert.match(JSON.stringify(dom.value), /Greet/u);
    expectOk(
      await run({
        method: "playwright",
        action: { name: "locator", selector: "#name", operation: "fill", value: "ZCode" },
        tabId,
      }),
      "locator fill",
    );
    expectOk(
      await run({
        method: "playwright",
        action: { name: "locator", selector: "#greet", operation: "click" },
        tabId,
      }),
      "locator click",
    );
    const greeting = expectOk(
      await run({
        method: "evaluate",
        expression: "document.getElementById('out').textContent",
        tabId,
      }),
      "evaluate",
    );
    assert.equal(greeting.value, "Hello, ZCode");
    log("locator fill/click", greeting.value);

    // 3. ref 快照与可信输入（CDP Input）。
    const snapshot = expectOk(await run({ method: "snapshot", tabId }), "snapshot");
    const keysRef = snapshot.snapshot?.elements.find((element) => element.name === "Keys")?.ref;
    assert(keysRef, "snapshot must expose the Keys input");
    expectOk(await run({ method: "click", ref: keysRef, tabId }), "click ref");
    expectOk(await run({ method: "type", text: "abc", tabId }), "type");
    expectOk(await run({ method: "press", key: "Backspace", tabId }), "press");
    const typed = expectOk(
      await run({ method: "evaluate", expression: "document.getElementById('keys').value", tabId }),
      "evaluate typed",
    );
    assert.equal(typed.value, "ab");
    log("ref click/type/press", typed.value);

    // 4. 截图按 CSS 像素返回，与坐标系一致。
    const shot = expectOk(await run({ method: "screenshot", tabId }), "screenshot");
    assert(shot.image?.base64 && shot.image.base64.length > 100, "screenshot must contain data");
    const listed = expectOk(await run({ method: "list" }), "list");
    assert.equal(listed.tabs?.length, 1);
    const viewport = listed.tabs?.[0]?.viewport;
    const png = Buffer.from(shot.image.base64.slice(0, 64), "base64");
    const raster = { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
    // 截图必须与模型使用的 CSS 坐标同系；Retina 下高分辨率首帧要被降采样到 viewport 尺寸。
    assert.deepEqual(raster, viewport, "screenshot raster must match the CSS viewport");
    log("screenshot", { raster, viewport });

    // 5. JS 弹窗：观察并处理。
    expectOk(
      await run({
        method: "playwright",
        action: { name: "locator", selector: "#ask", operation: "click" },
        tabId,
      }),
      "click ask",
    );
    let pending: BrowserCommandResult | undefined;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      pending = expectOk(await run({ method: "getDialog", tabId }), "getDialog");
      if (pending.dialog) break;
      await new Promise((done) => setTimeout(done, 100));
    }
    assert.equal(pending?.dialog?.type, "confirm");
    expectOk(await run({ method: "handleDialog", accept: true, tabId }), "handleDialog");
    const answer = expectOk(
      await run({
        method: "evaluate",
        expression: "document.getElementById('answer').textContent",
        tabId,
      }),
      "evaluate answer",
    );
    assert.equal(answer.value, "yes");
    log("dialog", answer.value);

    // 6. 回合结束解除调试；下一条命令自动重新 attach。
    expectOk(await run({ method: "turnEnded", turnId: "turn-1" }), "turnEnded");
    const afterTurn = expectOk(
      await run({ method: "navigate", url: `${origin}/second`, tabId }, { turnId: "turn-2" }),
      "navigate after turn",
    );
    assert.equal(afterTurn.state?.title, "Second");
    const back = expectOk(await run({ method: "back", tabId }), "back");
    log("reattach + back", back.state);

    // 7. 用户自己的 tab：列出、认领、交还。
    const userPage = await context.newPage();
    await userPage.goto(`${origin}/second?user=1`);
    const userTabs = expectOk(await run({ method: "listUserTabs" }), "listUserTabs");
    const userTab = userTabs.userTabs?.find((tab) => tab.url?.includes("user=1"));
    assert(userTab, "user tab must be listed");
    assert(
      !userTabs.userTabs?.some((tab) => tab.id === tabId),
      "agent tab must not be listed as user tab",
    );
    const claimed = expectOk(await run({ method: "claimTab", tabId: userTab.id }), "claimTab");
    const claimedText = expectOk(
      await run({
        method: "evaluate",
        expression: "document.getElementById('second').textContent",
        tabId: claimed.tab?.tabId,
      }),
      "evaluate claimed",
    );
    assert.equal(claimedText.value, "second page");
    log("claimTab", claimed.tab);

    // 8. 断线重连：代次递增，旧代次被拒绝，会话 tab 归属保留。
    connections.findLast((connection) => connection.hello.instanceId === instanceId)?.close();
    await waitFor("descriptor removal", () => (ownDescriptor() ? undefined : true));
    const reconnected = await waitFor("reconnect", ownDescriptor);
    assert.equal(reconnected.generation, descriptor.generation + 1);
    const stale = await run({ method: "list" });
    assert.equal(stale.ok, false);
    assert.equal(stale.error?.code, "backend_unavailable");
    const relisted = expectOk(
      await run({ method: "list" }, { browserGeneration: reconnected.generation }),
      "list after reconnect",
    );
    assert.equal(relisted.tabs?.length, 2);
    ctx.browserGeneration = reconnected.generation;
    log("reconnect", {
      generation: reconnected.generation,
      tabs: relisted.tabs?.map((tab) => tab.tabId),
    });

    // 9. finalize 只标记状态（与内置浏览器同语义）；close 关闭 agent tab，认领的用户 tab 只交还不关闭。
    expectOk(
      await run({ method: "finalizeTabs", keep: [{ tabId, status: "deliverable" }] }),
      "finalizeTabs",
    );
    const finalized = expectOk(await run({ method: "list" }), "list after finalize");
    assert.equal(finalized.tabs?.find((tab) => tab.tabId === tabId)?.lifecycle, "deliverable");
    assert.equal(finalized.tabs?.length, 2, "finalize must not close tabs omitted from keep");
    const unknownKeep = await run({
      method: "finalizeTabs",
      keep: [{ tabId: "chrome-tab:999999999", status: "handoff" }],
    });
    assert.equal(unknownKeep.ok, false, "finalize must reject unknown tab ids");
    const pagesBefore = context.pages().length;
    expectOk(await run({ method: "close", tabId }), "close agent tab");
    await waitFor(
      "agent tab closed",
      () => (context?.pages().length === pagesBefore - 1 ? true : undefined),
      5_000,
    );
    expectOk(await run({ method: "close", tabId: claimed.tab?.tabId }), "release claimed tab");
    assert(!userPage.isClosed(), "claimed user tab must stay open");
    const finalList = expectOk(await run({ method: "list" }), "list after close");
    assert.equal(finalList.tabs?.length, 0);
    log("finalize + close");

    console.log(JSON.stringify({ ok: true, browser: reconnected.name }));
  } finally {
    await context?.close().catch(() => undefined);
    backend.close();
    await bridge.close();
    await new Promise<void>((done) => pageServer.close(() => done()));
    await rm(userDataDir, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
