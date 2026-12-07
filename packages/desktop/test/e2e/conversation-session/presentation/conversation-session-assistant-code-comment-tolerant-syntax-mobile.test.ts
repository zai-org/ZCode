import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { chromium, type Page } from "playwright-core";
import { TID_TASK_ITEM, testId } from "@zcode/shared/test-ids";
import { clearAppData, DEFAULT_WORKSPACE, seedSettings } from "#e2e/helpers/desktop-app";
import { openMobilePairingPage, seedMobileFixtureLogin } from "#e2e/helpers/mobile-pairing";
import { skipOccupationOnboardingIfPresent } from "#e2e/helpers/occupation-onboarding";
import {
  prepareV4ConversationE2E,
  sendV4Prompt,
  waitForV4AssistantMessageContaining,
  waitForV4Pane,
} from "#e2e/helpers/v4-conversation";
import { obtainUnreadPairingUrl, showMobileTaskHome } from "#e2e/helpers/web-remote-unread";

const CASE_MARKER = "ACC09";
const MARKER = "E2E_ACC09_CODE_COMMENT_MOBILE";
const DONE_MARKER = `${MARKER}_DONE`;
const CASE_RELATIVE_ROOT = "code-comment-e2e";
const TARGET_RELATIVE_PATH = `${CASE_RELATIVE_ROOT}/src/tolerant.ts`;
const TARGET_PATH = join(DEFAULT_WORKSPACE, TARGET_RELATIVE_PATH);
const SINGLE_COLON_BODY = "ACC09_SINGLE_BODY";
const artifactDir = resolve(
  process.env.ZCODE_E2E_ARTIFACT_DIR ?? ".e2e-artifacts/code-comment-mobile",
);

interface MobileCodeComments {
  bodyText: string;
  rows: string[];
}

function readMobileCodeComments(page: Page): Promise<MobileCodeComments> {
  return page.evaluate((doneMarker) => {
    const row = Array.from(
      document.querySelectorAll<HTMLElement>(".group\\/assistant-row[data-row-id]"),
    ).find((node) => (node.textContent ?? "").includes(doneMarker));
    if (!row) return { bodyText: "", rows: [] };
    const bodyOnly = row.cloneNode(true) as HTMLElement;
    bodyOnly.querySelector('[data-testid="assistant-code-comment-cards"]')?.remove();
    return {
      bodyText: (bodyOnly.textContent ?? "").replace(/\u00a0/g, " "),
      rows: Array.from(row.querySelectorAll<HTMLElement>("[data-code-comment-path]")).map((node) =>
        Array.from(node.querySelectorAll("span"))
          .map((span) => span.textContent?.trim() ?? "")
          .join(" "),
      ),
    };
  }, DONE_MARKER);
}

describe("Assistant code-comment 兼容语法：手机 /remote", () => {
  before(async function () {
    this.timeout(120_000);
    await seedSettings({ locale: "zh-CN", localePreference: "zh-CN" });
    await skipOccupationOnboardingIfPresent();
    await prepareV4ConversationE2E();
  });

  after(async () => {
    await rm(join(DEFAULT_WORKSPACE, CASE_RELATIVE_ROOT), { recursive: true, force: true });
    await clearAppData();
  });

  it("ACC09: 手机查看 Desktop 已持久化的兼容语法 turn，卡片与 Desktop 一致并可打开只读评论", async function () {
    this.timeout(300_000);
    await mkdir(dirname(TARGET_PATH), { recursive: true });
    await writeFile(TARGET_PATH, "export function first() {\n  return 1;\n}\n", "utf8");

    // Desktop 先完成并持久化 turn；手机端只对同一 row 原文做派生投影。
    await sendV4Prompt(`${MARKER}: Review the tolerant code comment directives.`);
    await waitForV4AssistantMessageContaining(DONE_MARKER, 60_000);
    const session = await waitForV4Pane(
      (pane) => !pane.canStop && Boolean(pane.sessionId && pane.sessionId !== "draft"),
      "ACC09 Desktop turn 未完成",
      60_000,
    );

    const endpoint = process.env.ZCODE_WEB_REMOTE_CONTROL_URL;
    if (!endpoint) throw new Error("mobile fixture missing");
    const pairingUrl = await obtainUnreadPairingUrl(new URL(endpoint).origin);
    const executablePath = process.env.ZCODE_E2E_MOBILE_BROWSER_EXECUTABLE;
    const chrome = await chromium.launch({
      ...(executablePath ? { executablePath } : { channel: "chrome" }),
      headless: true,
    });
    const pageErrors: string[] = [];
    let page: Page | undefined;
    try {
      const context = await chrome.newContext({
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
        locale: "zh-CN",
      });
      await seedMobileFixtureLogin(context);
      page = await context.newPage();
      page.on("pageerror", (error) => pageErrors.push(error.message));
      await openMobilePairingPage(page, pairingUrl, {
        artifactDir,
        caseMarker: CASE_MARKER,
        phase: "pairing",
        readySelector: '[data-testid="sidebar"], [data-mobile-page="chat"]',
      });
      await showMobileTaskHome(page);
      for (const toggle of await page.getByTestId("virtual-project-toggle").all()) {
        if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.tap();
      }
      await page.getByTestId(testId(TID_TASK_ITEM, session.sessionId!)).first().tap();
      await page.locator(`[data-session-id="${session.sessionId}"]`).waitFor({ timeout: 60_000 });

      await page.getByText(DONE_MARKER, { exact: false }).first().waitFor({ timeout: 60_000 });
      const header = page.locator(
        '[data-testid="assistant-code-comment-header"] button[aria-expanded="false"]',
      );
      await header.waitFor({ timeout: 30_000 });
      await header.tap();
      await page.locator("[data-code-comment-path]").nth(2).waitFor({ timeout: 15_000 });

      const rendered = await readMobileCodeComments(page);
      expect(rendered.rows).toEqual([
        `P1 单冒号评论 ${TARGET_RELATIVE_PATH}:2–3`,
        `P2 三冒号评论 ${TARGET_RELATIVE_PATH}:5`,
        `P3 弯引号评论 ${TARGET_RELATIVE_PATH}`,
      ]);
      expect(rendered.bodyText).toContain("审查前文");
      expect(rendered.bodyText).not.toContain("单冒号评论");
      expect(rendered.bodyText).toContain('::::code-comment{title="四冒号保留"');

      // 手机复用既有 code-viewer overlay；只读评论 body 必须经 remote workspace service 打开。
      await page
        .locator(`[data-code-comment-path="${TARGET_RELATIVE_PATH}"]`)
        .filter({ hasText: "单冒号评论" })
        .tap();
      await page
        .locator("[data-code-comment-id]")
        .filter({ hasText: SINGLE_COLON_BODY })
        .first()
        .waitFor({ timeout: 30_000 });
      await mkdir(artifactDir, { recursive: true });
      await page.screenshot({ path: resolve(artifactDir, `${CASE_MARKER}-mobile.png`) });
      expect(pageErrors).toEqual([]);
    } catch (error) {
      await mkdir(artifactDir, { recursive: true });
      await page
        ?.screenshot({ path: resolve(artifactDir, `${CASE_MARKER}-failure.png`) })
        .catch(() => undefined);
      await writeFile(
        resolve(artifactDir, `${CASE_MARKER}-failure.json`),
        JSON.stringify(
          {
            pageErrors,
            bodyText: await page
              ?.locator("body")
              .innerText()
              .catch(() => ""),
          },
          null,
          2,
        ),
      );
      throw error;
    } finally {
      await chrome.close();
    }
  });
});
