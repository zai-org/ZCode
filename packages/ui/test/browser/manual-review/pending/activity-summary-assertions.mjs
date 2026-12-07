import { test } from "node:test";
import { join } from "node:path";
import assert from "node:assert/strict";

export async function readActivitySummary(capsule) {
  return capsule.getAttribute("aria-label");
}

export async function assertActivitySpacing(capsule, expected) {
  assert.equal(
    await capsule.locator("[data-activity-summary-state] svg").count(),
    expected.includes("Failed") ? 1 : 0,
  );
  const summary = capsule.locator("[data-activity-summary-text]");
  assert.equal(await summary.textContent(), expected.replace("Failed", ""));
  const numbers = await summary
    .locator("[data-activity-summary-state] .text-foreground-subtle")
    .evaluateAll((nodes) => nodes.map((node) => getComputedStyle(node).fontSize));
  assert.ok(numbers.every((size) => size === "12px"));
  const spaces = await summary.evaluate((el) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const widths = [];
    while (walker.nextNode()) {
      const node = walker.currentNode;
      for (let i = 0; i < node.textContent.length; i++) {
        if (node.textContent[i] !== " ") continue;
        const range = document.createRange();
        range.setStart(node, i);
        range.setEnd(node, i + 1);
        widths.push(range.getBoundingClientRect().width);
      }
    }
    return widths;
  });
  assert.ok(spaces.every((width) => width > 0 && Math.abs(width - spaces[0]) < 0.1));
  if (expected.includes("Failed")) {
    const failure = capsule.locator('[data-activity-summary-state="failed"]');
    assert.equal(await failure.locator("svg.lucide-circle-alert.text-destructive").count(), 1);
    assert.equal(await capsule.locator('[data-agent-result-badge="failed"]').count(), 0);
    assert.equal(await failure.locator(".text-foreground-subtle").textContent(), "1");
    assert.equal(await failure.locator(".text-foreground-subtlest").textContent(), "·");
    const colors = await failure.evaluate((el) => {
      const color = (selector) => getComputedStyle(el.querySelector(selector)).color;
      return [
        color(".text-destructive"),
        color(".text-foreground-subtle"),
        color(".text-foreground-subtlest"),
      ];
    });
    assert.equal(new Set(colors).size, 3);
  }
}

export function registerAvatarBoundaryCases({ getBrowser, getOrigin }) {
  for (const width of [390, 1200])
    for (const theme of ["light", "dark"]) {
      test(`avatar batch resets only on new activity ${width}/${theme}`, async () => {
        const page = await getBrowser().newPage({ viewport: { width, height: 900 } });
        try {
          for (const workflow of [false, true]) {
            await page.goto(
              getOrigin() +
                `fixture?real=1&endedOnly=1&theme=${theme}${workflow ? "&workflow=1&allActorsDone=1" : ""}`,
            );
            const capsule = page.locator('[data-status-capsule="activity"]');
            await capsule.waitFor();
            const avatars = capsule.locator("[data-subagent-avatar]");
            const oldCount = await avatars.count();
            assert.ok(oldCount > 0);
            await page.getByTestId("dismiss-activity").click();
            assert.equal(await avatars.count(), oldCount);
            await page.getByTestId("start-terminal").click();
            assert.equal(await avatars.count(), 0);
            await page.getByTestId("new-terminal").click();
            assert.equal(await avatars.count(), 0);
            await capsule.click();
            assert.ok(await page.locator('[data-status-capsule-content="activity"]').isVisible());
          }
        } finally {
          await page.close();
        }
      });
    }
}

export function registerBatchCountCases({ getBrowser, getOrigin, artifacts }) {
  for (const width of [390, 1200]) {
    for (const theme of ["light", "dark"]) {
      test(`batch counts survive empty input ${width}/${theme}`, async () => {
        const page = await getBrowser().newPage({ viewport: { width, height: 900 } });
        try {
          await page.goto(
            getOrigin() + `fixture?theme=${theme}&locale=en-US&real=1&workflow=1&endedOnly=1`,
          );
          const capsule = page.locator('[data-status-capsule="activity"]');
          await capsule.waitFor();
          assert.equal(await capsule.locator("[data-status-capsule-secondary]").innerText(), "2");
          await page.getByTestId("dismiss-activity").click();
          assert.equal(await capsule.locator("[data-capsule-label]").textContent(), "Finished");
          assert.equal(await capsule.locator("[data-status-capsule-secondary]").innerText(), "2");
          await capsule.click();
          assert.equal(await page.locator("[data-activity-result]").count(), 1);
          await page.getByTestId("outside").click();
          await page.screenshot({
            path: join(artifacts, `activity-completed-retained-${width}-${theme}.png`),
          });
        } finally {
          await page.close();
        }
      });
    }
  }

  for (const width of [390, 1200]) {
    for (const theme of ["light", "dark"]) {
      test(`activity failure count persists through empty input then resets on activity ${width}/${theme}`, async () => {
        const page = await getBrowser().newPage({ viewport: { width, height: 900 } });
        try {
          await page.goto(
            getOrigin() + `fixture?theme=${theme}&locale=en-US&real=1&agentStatus=failed`,
          );
          const capsule = page.locator('[data-status-capsule="activity"]');
          await capsule.waitFor();
          assert.equal(await capsule.locator("[data-capsule-label]").textContent(), "Active");
          await page.getByTestId("end-activity").click();
          assert.equal(await capsule.locator("[data-capsule-label]").textContent(), "Finished");
          assert.equal(
            await capsule.locator("[data-status-capsule-secondary]").innerText(),
            "1 ·  1",
          );
          await page.screenshot({ path: join(artifacts, `activity-failed-${width}-${theme}.png`) });
          await page.getByTestId("start-terminal").click();
          assert.equal(await readActivitySummary(capsule), "Active 1 · Failed 1");
          await page.getByTestId("new-terminal").click();
          assert.equal(await readActivitySummary(capsule), "Finished 2 · Failed 1");
          await page.getByTestId("dismiss-activity").click();
          assert.equal(await capsule.locator("[data-capsule-label]").textContent(), "Finished");
          assert.equal(await readActivitySummary(capsule), "Finished 2 · Failed 1");
          await capsule.click();
          assert.equal(await page.locator('[data-activity-result="failed"]').count(), 0);
          await page.getByTestId("outside").click();
          await page.getByTestId("start-terminal").click();
          assert.equal(await readActivitySummary(capsule), "Active 1");
          await page.getByTestId("new-terminal").click();
          assert.equal(await readActivitySummary(capsule), "Finished 1");
        } finally {
          await page.close();
        }
      });
    }
  }

  for (const theme of ["light", "dark"]) {
    test(`all completed actor badges remain unobscured ${theme}`, async () => {
      const page = await getBrowser().newPage();
      try {
        await page.goto(
          `${getOrigin()}fixture?real=1&workflow=1&endedOnly=1&mixedActors=1&allActorsDone=1&theme=${theme}&locale=en-US`,
        );
        const capsule = page.locator('[data-status-capsule="activity"]');
        const badges = capsule.locator(
          '[data-subagent-avatar] [data-agent-result-badge="completed"]',
        );
        assert.equal(await badges.count(), 3);
        assert.equal(await capsule.locator("[data-agent-result-badge]").count(), 3);
        for (const badge of await badges.all()) {
          assert.equal(
            await badge.evaluate((node) => {
              // Button 默认关闭 SVG 命中；仅为遮挡检测打开，不改变视觉或层级。
              node.ownerSVGElement.style.pointerEvents = "all";
              for (const child of node.querySelectorAll("*")) child.style.pointerEvents = "all";
              const r = node.getBoundingClientRect();
              return node.contains(
                document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2),
              );
            }),
            true,
          );
        }
        await page.screenshot({ path: join(artifacts, `all-actor-badges-${theme}.png`) });
      } finally {
        await page.close();
      }
    });
  }

  for (const theme of ["light", "dark"]) {
    test(`Workflow capsule preserves each actor state ${theme}`, async () => {
      const page = await getBrowser().newPage({ viewport: { width: 390, height: 900 } });
      try {
        await page.goto(
          `${getOrigin()}fixture?real=1&workflow=1&mixedActors=1&theme=${theme}&locale=en-US`,
        );
        const capsule = page.locator('[data-status-capsule="activity"]');
        const avatars = capsule.locator("[data-subagent-avatar]");
        assert.equal(await avatars.count(), 3);
        assert.equal(await capsule.locator('[data-agent-result-badge="completed"]').count(), 1);
        assert.equal(await avatars.nth(0).getAttribute("data-face-state"), "content");
        assert.equal(await avatars.nth(1).getAttribute("data-face-state"), "scanning");
        assert.equal(await avatars.nth(2).getAttribute("data-face-state"), "waiting");
        await page.screenshot({ path: join(artifacts, `individual-actor-${theme}.png`) });
      } finally {
        await page.close();
      }
    });
  }

  for (const width of [390, 1200])
    for (const theme of ["light", "dark"]) {
      test(`new batch excludes four historical successes ${width}/${theme}`, async () => {
        const page = await getBrowser().newPage({ viewport: { width, height: 900 } });
        try {
          await page.goto(
            getOrigin() +
              `fixture?real=1&endedOnly=1&locale=en-US&theme=${theme}&completedTotal=4&batchResults=resultPending,resultPending,failed,cancelled`,
          );
          const capsule = page.locator('[data-status-capsule="activity"]');
          await capsule.waitFor();
          assert.equal(await readActivitySummary(capsule), "Finished 4");
          await page.getByTestId("dismiss-activity").click();
          assert.equal(await readActivitySummary(capsule), "Finished 4");
          await page.getByTestId("start-terminal").click();
          assert.equal(await readActivitySummary(capsule), "Active 1");
          await page.getByTestId("new-terminal").click();
          assert.equal(await readActivitySummary(capsule), "Finished 3 · Failed 1");
          await assertActivitySpacing(capsule, "Finished 3 · Failed 1");
          await capsule.click();
          assert.equal(await page.locator('[data-activity-result="completed"]').count(), 2);
          assert.equal(await page.locator('[data-activity-result="failed"]').count(), 1);
          assert.equal(await page.locator('[data-activity-result="stopped"]').count(), 1);
          await page.getByTestId("activity-subagent-directory").waitFor();
          await page.screenshot({
            path: join(artifacts, `activity-current-batch-${width}-${theme}.png`),
          });
        } finally {
          await page.close();
        }
      });
    }
}
