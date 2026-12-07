import assert from "node:assert/strict";
import { test } from "node:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { registerSessionSelectionCases } from "./session-selection-cases.mjs";

export function registerSidebarNavigationCases(options) {
  registerSessionSelectionCases(options);
  registerTaskRevealCases(options);
}

function registerTaskRevealCases({ getBrowser, getOrigin, artifacts, trackProjectRenders }) {
  test(
    "FSV06 reveal pending does not broadcast changing task rows",
    { timeout: 60000 },
    async () => {
      const page = await getBrowser().newPage({ viewport: { width: 1200, height: 800 } });
      try {
        await page.addInitScript(trackProjectRenders);
        await page.goto(`${getOrigin()}fixture?activity=1&reveal=1`);
        await page.getByTestId("task-item-unrelated-0").waitFor({ state: "attached" });
        await page.locator("[data-scroll-mask]").evaluate((node) => {
          node.style.display = "none";
        });
        await page.getByTestId("request-reveal").click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="reveal-pending"]').textContent === "pending",
        );
        const mounted = await page.evaluate(() => Object.keys(window.__taskRowRenders));
        assert.ok(mounted.includes("/example:unrelated-0"));
        await page.evaluate(() => {
          window.__taskRowRenders = {};
        });
        for (let version = 2; version <= 5; version++) {
          await page.getByTestId("activity-tick").click();
          await page.waitForFunction(
            (v) =>
              document.querySelector('[data-testid="activity-version"]').textContent === String(v),
            version,
          );
        }
        // readTree 也改变权威行引用，不只改变活动 overlay。
        await page.getByTestId("change-task").click();
        await page.getByText("Renamed task", { exact: true }).waitFor({ state: "attached" });
        const renders = await page.evaluate(() => window.__taskRowRenders);
        await writeFile(
          join(artifacts, "reveal-pending-renders.json"),
          JSON.stringify(renders, null, 2),
        );
        assert.ok(renders["/example:running-task"] > 0);
        assert.deepEqual(Object.keys(renders), ["/example:running-task"]);
        assert.equal(await page.getByTestId("reveal-pending").textContent(), "pending");
      } finally {
        await page.close();
      }
    },
  );

  test(
    "FSV07 sticky collapse cancels reveal before membership arrives",
    { timeout: 60000 },
    async () => {
      const page = await getBrowser().newPage({ viewport: { width: 1200, height: 800 } });
      try {
        await page.goto(`${getOrigin()}fixture?activity=1&revealGrouped=1`);
        await page.getByTestId("sidebar-view-menu").click();
        await page.getByTestId("sidebar-view-grouped").click();
        const group = page.locator('[data-grouped-group-item-id="reveal-group"]');
        await group.waitFor();
        await page.locator("[data-scroll-mask]").evaluate((node) => {
          node.scrollTop = 1000;
        });
        const sticky = page.locator(
          '[data-grouped-sticky-header="reveal-group"] [aria-expanded="true"]',
        );
        await sticky.waitFor();
        const waitPending = (status) =>
          page.waitForFunction(
            (value) =>
              document.querySelector('[data-testid="reveal-pending"]').textContent === value,
            status,
          );
        await page.getByTestId("request-reveal").click();
        await waitPending("pending");
        await sticky.click();
        await waitPending("idle");
        await page.getByTestId("publish-group").click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="refresh-count"]').textContent === "1",
        );
        assert.equal(await group.getAttribute("data-group-collapsed"), "true");
        await group.getByTestId("task-item-running-task").waitFor({ state: "detached" });
        // 再主动定位：成员已经在 101 行的虚拟组尾，必须实际滚入视口。
        await page.getByTestId("request-reveal").click();
        await waitPending("idle");
        await page.waitForFunction(
          () => {
            const row = document.querySelector(
              '[data-grouped-group-item-id="reveal-group"] [data-testid="task-item-running-task"]',
            );
            const viewport = row?.closest("[data-scroll-mask]");
            if (!row || !viewport) return false;
            const r = row.getBoundingClientRect(),
              v = viewport.getBoundingClientRect();
            return r.height > 0 && r.top >= v.top - 1 && r.bottom <= v.bottom + 1;
          },
          undefined,
          { timeout: 5000 },
        );
        const mountedCount = await group.locator("[data-task-item-key]").count();
        assert.ok(mountedCount < 80, "必须保留虚拟化，而非渲染全组");
        await page.screenshot({ path: join(artifacts, "reveal-virtual-group.png") });
      } finally {
        await page.close();
      }
    },
  );
}
