import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createServer } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { chromium } from "playwright-core";

// 设置 › Worktrees 的行信息与布局（docs/git/worktree.md §3.10 / WT-42）：主标题是任务名、路径不作为正文；
// 分支 / 提交说明 / 时间 / 占用空间逐行出现；深浅主题、中英文、窄屏宽屏截图供人工评审。
test("worktrees settings rows", { timeout: 180000 }, async () => {
  const root = fileURLToPath(new URL("../../../../../../", import.meta.url));
  const entry = "/packages/ui/test/browser/manual-review/pending/worktrees-settings.fixture.tsx";
  const artifacts = join(root, "packages/desktop/.e2e-artifacts/worktrees-settings");
  await mkdir(artifacts, { recursive: true });
  const server = await createServer({
    root,
    configFile: false,
    plugins: [
      {
        name: "worktrees-settings",
        configureServer(vite) {
          vite.middlewares.use(async (req, res, next) => {
            if (!req.url?.startsWith("/fixture?")) return next();
            res.setHeader("Content-Type", "text/html");
            res.end(
              await vite.transformIndexHtml(
                req.url,
                `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1" /></head><body><div id="root"></div><script type="module" src="${entry}"></script></body></html>`,
              ),
            );
          });
        },
      },
      react(),
      tailwindcss(),
    ],
    resolve: { alias: { "@": join(root, "packages/ui/src") } },
    optimizeDeps: { entries: [entry.slice(1)] },
    server: { host: "127.0.0.1", port: 0, hmr: false },
  });
  let browser;
  try {
    await server.listen();
    browser = await chromium.launch(
      process.env.CHROME_EXECUTABLE_PATH
        ? { executablePath: process.env.CHROME_EXECUTABLE_PATH }
        : { channel: "chrome" },
    );
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    for (const width of [390, 1200])
      for (const theme of ["light", "dark"])
        for (const locale of ["zh-CN", "en-US"]) {
          await page.setViewportSize({ width, height: 900 });
          await page.goto(`${server.resolvedUrls.local[0]}fixture?theme=${theme}&locale=${locale}`);
          const rows = page.locator('[data-testid="managed-worktree-row"]');
          await rows.first().waitFor();
          assert.equal(await rows.count(), 5);
          const zh = locale === "zh-CN";
          const first = rows.nth(0);
          // 组内按创建时间从新到旧：删除中（5 小时前）在最前，其次是有任务的 worktree。
          const titled = page.locator(
            '[data-testid="managed-worktree-row"][data-path="/Users/dev/.zcode/worktrees/3f2a/z-code"]',
          );
          const titledText = await titled.innerText();
          assert.match(titledText, /修复登录跳转/);
          assert.doesNotMatch(titledText, /\.zcode\/worktrees/);
          assert.match(titledText, zh ? /有改动/ : /Modified/);
          assert.match(titledText, zh ? /创建于/ : /Created/);
          // 占用空间计算前显示"计算中"，合计不显示大小。
          assert.match(titledText, zh ? /计算中/ : /Calculating/);
          assert.doesNotMatch(
            await page.locator('[data-testid="worktrees-summary"]').innerText(),
            /GB|MB/,
          );
          await page.evaluate(() => window.worktreeFixture.measureAll());
          await page
            .locator(
              '[data-testid="managed-worktree-row"][data-path="/Users/dev/.zcode/worktrees/3f2a/z-code"] [data-testid="managed-worktree-size"][data-bytes]',
            )
            .waitFor();
          assert.match(await titled.innerText(), /1\.2 GB/);
          assert.match(await titled.innerText(), zh ? /最近修改/ : /Modified/);
          await page
            .locator('[data-testid="worktrees-summary"]')
            .filter({ hasText: /GB/ })
            .waitFor();
          assert.match(
            await first.getAttribute("data-path"),
            /77b0/,
            "删除中的条目创建最晚，排在第一",
          );
          assert.equal(await first.getAttribute("data-removing"), "true");
          // 有任务且有改动时提供手动删除，但必须先看到丢弃提示并确认。
          await titled.locator('[data-testid="managed-worktree-delete"]').click();
          await page.locator('[data-testid="managed-worktree-discard-warning"]').waitFor();
          assert.match(
            await page.locator('[data-testid="managed-worktree-discard-warning"]').innerText(),
            zh ? /永久删除/ : /permanently deleted/,
          );
          await page.locator('[data-testid="managed-worktree-delete-cancel"]').click();
          assert.deepEqual(await page.evaluate(() => window.worktreeFixture.removals), []);
          assert.equal(await titled.count(), 1);
          // 删除失败的目录仍在，照常计算占用空间（不会一直停在"计算中"）。
          assert.match(
            await page
              .locator(
                '[data-testid="managed-worktree-row"][data-path="/Users/dev/.zcode/worktrees/ffee/legacy-api"]',
              )
              .innerText(),
            /47\.0 MB/,
          );
          // 长分支名不溢出行。
          assert.equal(await titled.evaluate((row) => row.scrollWidth <= row.clientWidth), true);
          // 未关联项目分组在最后。
          const groups = page.locator('[data-testid="managed-worktree-group"]');
          assert.equal(await groups.count(), 2);
          assert.equal(await groups.nth(1).getAttribute("data-project-id"), "");
          await page.screenshot({
            path: join(artifacts, `worktrees-${width}-${theme}-${locale}.png`),
            fullPage: true,
          });
          await titled.locator('[data-testid="managed-worktree-delete"]').click();
          await page.locator('[data-testid="managed-worktree-delete-confirm-action"]').click();
          assert.deepEqual(await page.evaluate(() => window.worktreeFixture.removals), [
            {
              path: "/Users/dev/.zcode/worktrees/3f2a/z-code",
              force: true,
              confirmedTaskIds: ["task-1", "task-2"],
            },
          ]);
        }
    await page.goto(`${server.resolvedUrls.local[0]}fixture?legacyHost&locale=zh-CN`);
    const legacyDelete = page.locator(
      '[data-path="/Users/dev/.zcode/worktrees/3f2a/z-code"] [data-testid="managed-worktree-delete"]',
    );
    await legacyDelete.waitFor();
    assert.equal(await legacyDelete.getAttribute("aria-disabled"), "true");
    await legacyDelete.evaluate((button) => button.click());
    assert.equal(await page.getByTestId("managed-worktree-discard-warning").count(), 0);
    assert.deepEqual(await page.evaluate(() => window.worktreeFixture.removals), []);
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    await server.close();
  }
});
