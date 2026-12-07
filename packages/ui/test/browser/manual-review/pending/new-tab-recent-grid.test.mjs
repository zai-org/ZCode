import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { mkdir } from "node:fs/promises";
import assert from "node:assert/strict";
const root = fileURLToPath(new URL("../../../../../../", import.meta.url)).replace(/\/$/, "");
const require = createRequire(root + "/package.json");
const { createServer } = await import(require.resolve("vite"));
const { default: react } = await import(require.resolve("@vitejs/plugin-react"));
const { default: tailwind } = await import(require.resolve("@tailwindcss/vite"));
const { chromium } = require("playwright-core");
const fixture = `import React from 'react';import {createRoot} from 'react-dom/client';import {NewTabLauncher} from '@/new-tab-launcher/NewTabLauncher.js';import {ZCodeIntlProvider} from '@/i18n/IntlProvider.js';import {ServiceProvider} from '@/hooks/useServices.js';import {recordBrowserVisit,getBrowserVisitScopeKey} from '@/store/browserRecentVisitsStore.js';import * as history from '@/store/browserRecentVisitsStore.js';import {captureBrowserVisitPreview,captureBrowserElementScreenshot} from '@/browser-use/browserElementScreenshot.js';import {exportBrowserPage} from '@/browser-use/browserPageExport.js';import '@/styles.css';window.previewApi={...history,captureBrowserVisitPreview,captureBrowserElementScreenshot,exportBrowserPage};
const q=new URLSearchParams(location.search);document.documentElement.className=q.get('theme')+' theme-zai-'+q.get('theme');
const key=getBrowserVisitScopeKey({workspaceKey:'visual'});for(let i=0;i<Number(q.get('count'));i++)recordBrowserVisit(key,{url:'https://example.com/'+i+'/long-url-for-responsive-layout',title:'长标题 Responsive website '+i+' '.repeat(1)+'long title '.repeat(8),faviconUrl:null,lastVisitedAt:i});
createRoot(document.getElementById('root')).render(<ZCodeIntlProvider initialLocale={q.get('locale')}><ServiceProvider services={{fileService:{}}}><main style={{containerType:'inline-size',containerName:'launcher',width:q.get('width')+'px',maxWidth:'100%',padding:'28px',boxSizing:'border-box',background:'var(--color-background)',color:'var(--color-foreground)'}}><NewTabLauncher tools={[]} workspacePath='/example' workspaceKey='visual' ownerTaskId='visual' supportsBrowser onOpenBrowserUrl={()=>{}} onOpenFile={()=>{}}/></main></ServiceProvider></ZCodeIntlProvider>);`;
const entry = root + "/recent-visual-fixture.tsx";
const server = await createServer({
  root,
  configFile: false,
  plugins: [
    {
      name: "fixture",
      resolveId(id) {
        if (id === "/recent-visual-fixture.tsx") return entry;
      },
      load(id) {
        if (id === entry) return fixture;
      },
      configureServer(s) {
        s.middlewares.use(async (req, res, next) => {
          if (!req.url.startsWith("/fixture?")) return next();
          res.setHeader("Content-Type", "text/html");
          res.end(
            await s.transformIndexHtml(
              req.url,
              '<html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0"><div id="root"></div><script type="module" src="/recent-visual-fixture.tsx"></script></body></html>',
            ),
          );
        });
      },
    },
    react(),
    tailwind(),
  ],
  resolve: { alias: { "@": root + "/packages/ui/src" }, dedupe: ["react", "react-dom"] },
  optimizeDeps: { entries: [] },
  server: { host: "127.0.0.1", port: 0 },
});
await mkdir(root + "/packages/desktop/.e2e-artifacts/new-tab-recent-grid", { recursive: true });
await server.listen();
const browser = await chromium.launch({ channel: "chrome" });
try {
  for (const partial of [false, true]) {
    const page = await browser.newPage();
    await page.addInitScript((partial) => {
      const prefix = "zcode-browser-recent-visits:";
      if (!sessionStorage.getItem("quota-seeded")) {
        const row = (url) => ({ url, title: url, faviconUrl: null, lastVisitedAt: 1 });
        localStorage.setItem(
          prefix + '["visual","","task-a"]',
          JSON.stringify([
            row("https://example.com/deleted"),
            ...(partial ? [row("https://example.com/kept")] : []),
          ]),
        );
        sessionStorage.setItem("quota-seeded", "1");
      }
      const original = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (this === localStorage && key === prefix + '["visual",""]')
          throw new DOMException("fixture quota", "QuotaExceededError");
        return original.call(this, key, value);
      };
    }, partial);
    const url = server.resolvedUrls.local[0] + "fixture?theme=light&locale=en-US&width=824&count=0";
    await page.goto(url);
    await page.getByTestId("new-tab-recent-card").first().waitFor();
    await page
      .getByTestId("new-tab-recent-card")
      .filter({ hasText: "https://example.com/deleted" })
      .getByRole("button")
      .last()
      .click({ force: true });
    await page.reload();
    await page.waitForFunction(() => Boolean(window.previewApi));
    assert.deepEqual(
      await page.evaluate(() =>
        window.previewApi.readBrowserRecentVisits('["visual",""]').map((r) => r.url),
      ),
      partial ? ["https://example.com/kept"] : [],
    );
    console.log("PASS migration quota deletion", partial);
    await page.close();
  }
  for (const clearAll of [false, true]) {
    const context = await browser.newContext();
    const page = await context.newPage();
    const fixtureUrl =
      server.resolvedUrls.local[0] + "fixture?theme=light&locale=en-US&width=824&count=0";
    await page.goto(fixtureUrl);
    await page.waitForFunction(() => Boolean(window.previewApi));
    const peer = await context.newPage();
    await peer.goto(fixtureUrl);
    await peer.waitForFunction(() => Boolean(window.previewApi));
    await peer.evaluate(() => {
      const a = window.previewApi,
        key = '["visual",""]',
        url = "https://example.com/peer-only";
      a.recordBrowserVisit(key, { url, title: "New title", faviconUrl: null, lastVisitedAt: 10 });
      a.updateBrowserVisitPreview(key, url, 10, "data:image/jpeg;base64,peer");
      a.updateBrowserVisitMetadata(key, url, 9, {
        title: "Stale title",
        faviconUrl: "https://example.com/old.ico",
      });
      if (a.readBrowserRecentVisits(key)[0].title !== "New title")
        throw new Error("Stale metadata accepted");
    });
    const count = () =>
      page.evaluate(
        () =>
          new Promise((resolve, reject) => {
            const r = indexedDB.open("zcode-browser-visit-previews", 1);
            r.onerror = () => reject(r.error);
            r.onsuccess = () => {
              const db = r.result,
                q = db.transaction("previews").objectStore("previews").count();
              q.onsuccess = () => {
                resolve(q.result);
                db.close();
              };
            };
          }),
      );
    await page.getByText("New title", { exact: true }).waitFor();
    await page.waitForFunction(
      async () =>
        new Promise((resolve) => {
          const r = indexedDB.open("zcode-browser-visit-previews", 1);
          r.onsuccess = () => {
            const db = r.result,
              q = db.transaction("previews").objectStore("previews").count();
            q.onsuccess = () => {
              resolve(q.result === 1);
              db.close();
            };
          };
        }),
    );
    await peer.close();
    const stalePeer = clearAll ? await context.newPage() : null;
    if (stalePeer) {
      await stalePeer.addInitScript(() =>
        window.addEventListener("storage", (event) => event.stopImmediatePropagation(), true),
      );
      await stalePeer.goto(fixtureUrl);
      await stalePeer.waitForFunction(() => Boolean(window.previewApi));
    }
    await page.evaluate(async (clearAll) => {
      const a = window.previewApi,
        key = '["visual",""]',
        url = "https://example.com/peer-only";
      if (clearAll) await a.clearBrowserRecentVisits();
      else a.removeBrowserRecentVisit(key, url);
      a.updateBrowserVisitPreview(key, url, 10, "data:image/jpeg;base64,late");
    }, clearAll);
    if (clearAll) assert.equal(await count(), 0);
    if (stalePeer) {
      await stalePeer.evaluate(() =>
        window.previewApi.updateBrowserVisitPreview(
          '["visual",""]',
          "https://example.com/peer-only",
          10,
          "data:image/jpeg;base64,stale-peer",
        ),
      );
      // 等待该窗口的读写事务完成，再直接读取共享数据库，不能靠后续 storage 事件清理。
      await stalePeer.evaluate(
        () =>
          new Promise((resolve) => {
            const r = indexedDB.open("zcode-browser-visit-previews", 1);
            r.onsuccess = () => {
              const db = r.result,
                tx = db.transaction("previews", "readwrite");
              tx.oncomplete = () => {
                db.close();
                resolve();
              };
            };
          }),
      );
      assert.equal(await count(), 0);
      await stalePeer.close();
    }
    await page.waitForFunction(
      async () =>
        new Promise((resolve) => {
          const r = indexedDB.open("zcode-browser-visit-previews", 1);
          r.onsuccess = () => {
            const db = r.result,
              q = db.transaction("previews").objectStore("previews").count();
            q.onsuccess = () => {
              resolve(q.result === 0);
              db.close();
            };
          };
        }),
    );
    assert.equal(await count(), 0);
    if (clearAll) {
      assert.equal(
        await page.evaluate(async () => {
          const original = IDBDatabase.prototype.transaction;
          IDBDatabase.prototype.transaction = function (...args) {
            if (args[1] === "readwrite") throw new Error("fixture transaction failure");
            return original.apply(this, args);
          };
          try {
            await window.previewApi.clearBrowserRecentVisits();
            return false;
          } catch {
            return true;
          } finally {
            IDBDatabase.prototype.transaction = original;
          }
        }),
        true,
      );
    }
    await context.close();
    console.log("PASS shared preview deletion and metadata version", clearAll);
  }
  for (const theme of ["light", "dark"]) {
    const context = await browser.newContext({ viewport: { width: 1200, height: 900 } });
    const page = await context.newPage();
    await page.addInitScript(() => {
      if (localStorage.getItem("preview-seeded")) return;
      localStorage.setItem("preview-seeded", "1");
      const row = (url, time) => ({ url, title: url, faviconUrl: null, lastVisitedAt: time });
      for (const [scope, rows] of [
        [
          ["visual", "", "task-a"],
          [row("https://example.com/shared", 1), row("https://example.com/a", 2)],
        ],
        [["visual", "", "task-b"], [row("https://example.com/shared", 3)]],
        [["other", "", "task-a"], [row("https://example.com/other", 4)]],
        [["visual", "remote-a", "task-a"], [row("https://example.com/remote", 5)]],
      ])
        localStorage.setItem(
          "zcode-browser-recent-visits:" + JSON.stringify(scope),
          JSON.stringify(rows),
        );
    });
    await page.goto(
      server.resolvedUrls.local[0] +
        "fixture?" +
        new URLSearchParams({ theme, locale: "en-US", width: 824, count: 0 }),
    );
    await page.getByTestId("new-tab-recent-card").first().waitFor();
    const result = await page.evaluate(async () => {
      const api = window.previewApi;
      const key = api.getBrowserVisitScopeKey({ workspaceKey: "visual" });
      const rows = api.readBrowserRecentVisits(key);
      const transparent = new OffscreenCanvas(640, 480);
      transparent.getContext("2d");
      const transparentPng = await (
        await transparent.convertToBlob({ type: "image/png" })
      ).arrayBuffer();
      const white = await api.captureBrowserVisitPreview(
        async () => ({ success: true, data: transparentPng }),
        Object.assign(new EventTarget(), {
          getWebContentsId: () => 1,
          executeJavaScript: async () => ({ width: 640, height: 480 }),
        }),
      );
      const bitmap = await createImageBitmap(await (await fetch(white)).blob());
      const probe = transparent.getContext("2d");
      probe.drawImage(bitmap, 0, 0);
      bitmap.close();
      if (probe.getImageData(20, 20, 1, 1).data[0] < 250)
        throw new Error("Transparent page encoded black");

      const canvas = new OffscreenCanvas(640, 960);
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#2456aa";
      ctx.fillRect(0, 0, 640, 960);
      ctx.fillStyle = "#ee3322";
      ctx.fillRect(0, 0, 640, 80);
      const png = await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer();
      const data = await api.captureBrowserVisitPreview(
        async () => ({ success: true, data: png }),
        Object.assign(new EventTarget(), {
          getWebContentsId: () => 1,
          executeJavaScript: async () => ({ width: 640, height: 480 }),
        }),
      );
      const cropped = await createImageBitmap(await (await fetch(data)).blob());
      probe.drawImage(cropped, 0, 0);
      cropped.close();
      const top = probe.getImageData(160, 10, 1, 1).data;
      if (top[0] < 200 || top[1] > 80) throw new Error("Preview lost page top");
      // 用受控 Promise 挂住真实生产取帧入口，不靠 sleep 构造竞态。
      let release;
      let entered;
      const started = new Promise((resolve) => {
        entered = resolve;
      });
      const gate = new Promise((resolve) => {
        release = resolve;
      });
      let busy = false,
        calls = 0;
      const capture = async () => {
        if (busy) return { success: false, error: "capture_in_progress" };
        busy = true;
        calls++;
        if (calls === 1) {
          entered();
          await gate;
        }
        busy = false;
        return { success: true, data: png };
      };
      const view = Object.assign(new EventTarget(), {
        getWebContentsId: () => 99,
        executeJavaScript: async () => ({ width: 640, height: 960 }),
        getTitle: () => "fixture",
      });
      const background = api.captureBrowserVisitPreview(capture, view);
      await started;
      const foreground = api.exportBrowserPage({
        captureGuestPage: capture,
        webview: view,
        kind: "png",
        saveFile: async () => ({ success: true, path: "/fixture.png" }),
      });
      const element = api.captureBrowserElementScreenshot({
        captureGuestPage: capture,
        webview: view,
        rect: { x: 0, y: 0, width: 10, height: 10 },
      });
      // 防止旧实现的元素截图拒绝在断言前成为未处理 Promise。
      const elementResult = element.then(
        (value) => Boolean(value),
        () => false,
      );
      const skipped = await api.captureBrowserVisitPreview(capture, view);
      release();
      await background;
      if (
        (await foreground).status !== "saved" ||
        !(await elementResult) ||
        skipped !== null ||
        calls !== 3
      )
        throw new Error("Foreground capture competed with background preview");
      const rejected = await api.exportBrowserPage({
        captureGuestPage: async () => {
          throw new Error("fixture failure");
        },
        webview: view,
        kind: "png",
        saveFile: async () => ({ success: true, path: "/fixture.png" }),
      });
      const recovered = await api.exportBrowserPage({
        captureGuestPage: capture,
        webview: view,
        kind: "png",
        saveFile: async () => ({ success: true, path: "/fixture.png" }),
      });
      if (rejected.status !== "failed" || recovered.status !== "saved")
        throw new Error("Capture failure wedged queue");
      for (const phase of ["queued", "capturing"]) {
        let unblock, notify;
        const gate = new Promise((resolve) => {
          unblock = resolve;
        });
        const began = new Promise((resolve) => {
          notify = resolve;
        });
        let captures = 0,
          saves = 0;
        const delayed = async () => {
          captures++;
          notify();
          await gate;
          return { success: true, data: png };
        };
        const background =
          phase === "queued" ? api.captureBrowserVisitPreview(delayed, view) : null;
        if (background) await began;
        const output = api.exportBrowserPage({
          captureGuestPage: delayed,
          webview: view,
          kind: "png",
          saveFile: async () => {
            saves++;
            return { success: true, path: "/wrong.png" };
          },
        });
        if (!background) await began;
        // 同一 guest、同一 URL 的重载也会触发导航事件；不得只比较 guest id / URL。
        view.dispatchEvent(Object.assign(new Event("did-start-navigation"), { isMainFrame: true }));
        unblock();
        await background;
        const result = await output;
        if (result.status === "saved" || saves !== 0 || captures !== 1)
          throw new Error("Navigation delivered stale " + phase + " capture");
      }
      api.updateBrowserVisitPreview(key, rows[0].url, rows[0].lastVisitedAt, data);
      window.savedPreview = data;
      return {
        urls: rows.map((r) => r.url),
        time: rows[0].lastVisitedAt,
        other: api.readBrowserRecentVisits(api.getBrowserVisitScopeKey({ workspaceKey: "other" }))
          .length,
        remote: api.readBrowserRecentVisits(
          api.getBrowserVisitScopeKey({ workspaceKey: "visual", remoteSessionId: "remote-a" }),
        ).length,
        legacy: Object.keys(localStorage)
          .filter((k) => k.startsWith("zcode-browser-recent-visits:"))
          .some((k) => JSON.parse(k.slice("zcode-browser-recent-visits:".length)).length === 3),
      };
    });
    assert.deepEqual(result, {
      urls: ["https://example.com/shared", "https://example.com/a"],
      time: 3,
      other: 1,
      remote: 1,
      legacy: false,
    });
    const preview = page.getByTestId("new-tab-recent-preview");
    await preview.waitFor();
    assert.equal(await preview.evaluate((img) => img.decode().then(() => img.naturalWidth)), 320);
    assert.equal(await preview.evaluate((img) => getComputedStyle(img).objectPosition), "50% 0%");
    const remove = page.getByTestId("new-tab-recent-card").first().getByRole("button").last();
    await page.getByTestId("new-tab-recent-card").first().hover();
    assert.deepEqual(
      await remove.evaluate((button) => {
        const style = getComputedStyle(button);
        const icon = button.querySelector("svg").getBoundingClientRect();
        return {
          width: button.getBoundingClientRect().width,
          height: button.getBoundingClientRect().height,
          iconWidth: icon.width,
          iconHeight: icon.height,
          round: parseFloat(style.borderRadius) >= 12,
          background: style.backgroundColor,
        };
      }),
      {
        width: 24,
        height: 24,
        iconWidth: 16,
        iconHeight: 16,
        round: true,
        background: "oklab(0 0 0 / 0.5)",
      },
    );
    const cacheCount = async () =>
      page.evaluate(
        () =>
          new Promise((resolve) => {
            const open = indexedDB.open("zcode-browser-visit-previews", 1);
            open.onsuccess = () => {
              const db = open.result;
              const req = db.transaction("previews").objectStore("previews").getAll();
              req.onsuccess = () => {
                resolve(req.result.length);
                db.close();
              };
            };
          }),
      );
    await page.waitForFunction(
      async () =>
        new Promise((resolve) => {
          const r = indexedDB.open("zcode-browser-visit-previews", 1);
          r.onsuccess = () => {
            const db = r.result;
            const q = db.transaction("previews").objectStore("previews").count();
            q.onsuccess = () => {
              resolve(q.result === 1);
              db.close();
            };
          };
        }),
    );
    // 同源窗口只更新元数据，不能让图片缺席变成共享缓存的删除指令。
    const peer = await page.context().newPage();
    await peer.goto(
      server.resolvedUrls.local[0] + "fixture?theme=" + theme + "&locale=en-US&width=824&count=0",
    );
    await peer.waitForFunction(() => Boolean(window.previewApi));
    await peer.evaluate(() => {
      const api = window.previewApi;
      api.updateBrowserVisitMetadata('["visual",""]', "https://example.com/shared", 3, {
        title: "Peer title",
        faviconUrl: null,
      });
    });
    await page.getByText("Peer title", { exact: true }).waitFor();
    assert.equal(await page.getByTestId("new-tab-recent-preview").count(), 1);
    assert.equal(await cacheCount(), 1);
    await peer.close();
    await page.reload();
    await preview.waitFor();
    await page.screenshot({
      path: root + "/packages/desktop/.e2e-artifacts/new-tab-recent-grid/preview-" + theme + ".png",
    });
    const deletingPeer = await context.newPage();
    await deletingPeer.goto(
      server.resolvedUrls.local[0] + "fixture?theme=" + theme + "&locale=en-US&width=824&count=0",
    );
    await deletingPeer.waitForFunction(() => Boolean(window.previewApi));
    await deletingPeer.evaluate(() => {
      const a = window.previewApi,
        k = a.getBrowserVisitScopeKey({ workspaceKey: "visual" }),
        r = a.readBrowserRecentVisits(k)[0];
      a.removeBrowserRecentVisit(k, r.url);
      a.updateBrowserVisitPreview(k, r.url, r.lastVisitedAt, r.previewDataUrl);
    });
    await preview.waitFor({ state: "detached" });
    assert.equal(await deletingPeer.getByTestId("new-tab-recent-preview").count(), 0);
    await deletingPeer.close();
    await page.waitForFunction(
      async () =>
        new Promise((resolve) => {
          const r = indexedDB.open("zcode-browser-visit-previews", 1);
          r.onsuccess = () => {
            const db = r.result;
            const q = db.transaction("previews").objectStore("previews").count();
            q.onsuccess = () => {
              resolve(q.result === 0);
              db.close();
            };
          };
        }),
    );
    assert.equal(await cacheCount(), 0);
    await page.evaluate(() => {
      const a = window.previewApi,
        k = a.getBrowserVisitScopeKey({ workspaceKey: "visual" }),
        r = a.readBrowserRecentVisits(k)[0];
      a.updateBrowserVisitPreview(k, r.url, r.lastVisitedAt, "data:image/jpeg;base64,broken");
    });
    await preview.waitFor({ state: "detached" });
    assert.equal(await page.getByTestId("new-tab-recent-card").count(), 1);
    await page.close();
    console.log("PASS preview migration/cache/delete/fallback", theme);
  }
  for (const theme of ["light", "dark"])
    for (const locale of ["zh-CN", "en-US"])
      for (const count of [3, 4, 6, 7, 8, 9]) {
        const page = await browser.newPage({ viewport: { width: 1200, height: 1000 } });
        const errors = [];
        page.on("pageerror", (e) => errors.push(e.message));
        await page.goto(
          server.resolvedUrls.local[0] +
            "fixture?" +
            new URLSearchParams({ theme, locale, width: 824, count }),
        );
        const cards = page.locator('[data-testid="new-tab-recent-card"]:visible');
        await cards.first().waitFor();
        const more = page.getByRole("button", {
          name: locale === "zh-CN" ? "展开更多" : "Show more",
          exact: true,
        });
        const less = page.getByRole("button", {
          name: locale === "zh-CN" ? "收起" : "Show less",
          exact: true,
        });
        for (const [width, columns] of [
          [824, 4],
          [632, 3],
          [440, 2],
          [320, 1],
          [824, 4],
        ]) {
          await page
            .locator("main")
            .evaluate((el, width) => (el.style.width = width + "px"), width);
          const limit = columns === 4 ? 8 : columns === 1 ? 3 : 6;
          assert.equal(await cards.count(), Math.min(count, limit));
          assert.equal(await more.isVisible(), count > limit);
          assert.equal(
            await cards
              .first()
              .evaluate(
                (el) => getComputedStyle(el.parentElement).gridTemplateColumns.split(" ").length,
              ),
            columns,
          );
          if (count > limit) {
            await more.click();
            assert.equal(await cards.count(), count);
            await page.locator("main").evaluate((el) => (el.style.width = "824px"));
            assert.equal(await cards.count(), count);
            assert.equal(await less.isVisible(), true);
            await less.click();
            assert.equal(await cards.count(), Math.min(count, 8));
          }
          assert.equal(
            await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
            true,
          );
        }
        assert.deepEqual(errors, []);
        await page.screenshot({
          path:
            root +
            "/packages/desktop/.e2e-artifacts/new-tab-recent-grid/" +
            theme +
            "-" +
            locale +
            "-" +
            count +
            ".png",
        });
        console.log("PASS", theme, locale, count);
        await page.close();
      }
} finally {
  await browser.close();
  await server.close();
}
