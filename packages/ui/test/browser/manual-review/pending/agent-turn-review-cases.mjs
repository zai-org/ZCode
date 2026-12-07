import assert from "node:assert/strict";
import { join } from "node:path";

export const agentTurnReviewFixture = `
import { GitPane } from "@/GitPane.js";
import { ServiceProvider } from "@/hooks/useServices.js";
import { PlatformProvider } from "@/hooks/usePlatform.js";
import { StoreContext } from "@/store/StoreProvider.js";
import { createStore } from "zustand/vanilla";
import { DEFAULT_CODE_PREVIEW_SETTINGS } from "@/lib/codePreviewSettings.js";
import { openCodeViewerSidePane, getActiveSidePaneTab, isSidePaneTabVisibleInScope, stampSidePaneTabsOwnership } from "@/lib/workspaceSidePane.js";
const noop=()=>{};
const reviewStore=createStore(()=>({theme:theme || "light",codePreviewSettings:DEFAULT_CODE_PREVIEW_SETTINGS}));
window.repositoryDiffReads=0;
const reviewServices={gitService:{getDiff:async()=>{window.repositoryDiffReads++;throw new Error("Agent review must not read repository diff");}}};
const reviewGitState={summary:{isRepository:false},sourceOptions:[{id:"last-turn"},{id:"unstaged"}],datasets:{unstaged:{id:"unstaged",sections:[{id:"unstaged",changes:[{path:"external.txt"}]}]}}};
function AgentReviewFixture({state,session}) {
 const tab=getActiveSidePaneTab(state);
 if(tab?.type!=="git" || !tab.reviewSource || !isSidePaneTabVisibleInScope(tab,{workspaceKey:"/example",ownerTaskId:session}))return null;
 return <ServiceProvider services={reviewServices}><PlatformProvider platform={{}}><StoreContext.Provider value={reviewStore}>
 <div className="h-[400px]" data-testid="review-host" data-tab-id={tab.id}>
 <GitPane reviewSource={tab.reviewSource} workspacePath="/example" gitState={reviewGitState}
 selectedSourceId="last-turn" fileChangeFindActiveIndex={0} fileChangeFindNavigationRequestId={0} fileChangeFindQuery=""
 onFileChangeFindMatchCountChange={noop} onSelectSource={noop} onClose={noop} onRefresh={noop}/>
 </div></StoreContext.Provider></PlatformProvider></ServiceProvider>;
}
`;

export function registerAgentTurnReviewCases({
  test,
  browser: getBrowser,
  origin: getOrigin,
  artifacts,
}) {
  for (const theme of ["light", "dark"])
    for (const width of [390, 1200])
      test(`Agent turn Review ${theme}/${width}`, async () => {
        const page = await getBrowser().newPage({ viewport: { width, height: 844 } });
        const errors = [];
        page.setDefaultTimeout(15000);
        page.on("pageerror", (error) => errors.push(error.message));
        try {
          await page.goto(`${getOrigin()}fixture?real=1&theme=${theme}&locale=en-US`);
          await page.locator('[data-status-capsule="git"]').click();
          await page.getByTestId("status-git-view-all").click();
          const review = page.locator('[data-review-source="agent-turn"]');
          await review.waitFor();
          assert.equal(await review.locator("[data-git-pane-change-virtual-row]").count(), 2);
          assert.equal(await review.getByText("external.txt").count(), 0);
          assert.equal(await review.getByTestId("git-repository-actions").count(), 0);
          assert.equal(await review.getByRole("combobox").count(), 1);
          await review.getByRole("button", { name: /shared.txt/ }).click();
          await review.getByText("saved agent content", { exact: false }).first().waitFor();
          const tabId = await page.getByTestId("review-host").getAttribute("data-tab-id");
          await page.screenshot({ path: join(artifacts, `turn-review-${width}-${theme}.png`) });
          await page.locator('[data-status-capsule="git"]').click();
          await page.getByTestId("status-git-view-all").click();
          assert.equal(await page.getByTestId("review-host").getAttribute("data-tab-id"), tabId);
          await page.getByTestId("session").click();
          assert.equal(await page.getByTestId("review-host").count(), 0);
          await page.locator('[data-status-capsule="git"]').click();
          await page.getByTestId("status-git-view-all").click();
          assert.equal(await page.getByTestId("review-host").getAttribute("data-tab-id"), tabId);
          assert.equal(await page.evaluate(() => window.repositoryDiffReads), 0);
          assert.deepEqual(errors, []);
        } finally {
          await page.close();
        }
      });
}

export function registerChangesGitCases({
  test,
  browser: getBrowser,
  origin: getOrigin,
  artifacts,
}) {
  for (const theme of ["light", "dark"])
    for (const width of [390, 1200])
      test(`Changes Git repositories ${theme}/${width}`, async () => {
        const page = await getBrowser().newPage({
          viewport: { width, height: 900 },
          isMobile: width === 390,
          hasTouch: width === 390,
        });
        page.setDefaultTimeout(15000);
        const errors = [];
        page.on("pageerror", (e) => errors.push(e.message));
        const goto = (mode) =>
          page.goto(
            `${getOrigin()}fixture?real=1&gitRepositories=1&${mode}&theme=${theme}&locale=${width === 390 ? "zh-CN" : "en-US"}`,
          );
        const capsule = page.locator('[data-status-capsule="git"]');
        const root = page.locator('[data-status-capsule-content="git"]');
        const git = page.getByTestId("status-git-repositories");
        const menu = page.getByTestId(
          width === 390 ? "status-git-repository-inline" : "status-git-repository-menu",
        );
        const trigger = page.getByTestId("status-git-repository-trigger");
        async function open(element) {
          if (width === 390) await element.tap();
          else await element.click();
        }
        async function inViewport(element) {
          const box = await element.boundingBox();
          assert.ok(
            box.x >= 0 && box.x + box.width <= width + 1 && box.y >= 0 && box.y + box.height <= 901,
            JSON.stringify(box),
          );
        }
        try {
          await goto("");
          const count = await capsule.textContent();
          assert.deepEqual(await page.evaluate(() => window.gitReads), []);
          await open(capsule);
          await trigger.nth(1).waitFor();
          assert.equal(await trigger.count(), 2);
          assert.equal(await git.getByTestId("workspace-git-directory").count(), 0);
          assert.equal(await trigger.nth(1).getAttribute("title"), "/extra");
          await root.evaluate(async (node) => {
            await Promise.all(
              node
                .getAnimations({ subtree: true })
                .map((animation) => animation.finished.catch(() => {})),
            );
          });
          const heading = page.getByTestId("status-git-heading");
          const viewAll = heading.getByTestId("status-git-view-all");
          const titleBox = await heading.locator("[data-status-git-title]").boundingBox();
          const buttonBox = await viewAll.boundingBox();
          assert.ok(buttonBox.x >= titleBox.x + titleBox.width - 1);
          assert.ok(
            Math.abs(buttonBox.y + buttonBox.height / 2 - titleBox.y - titleBox.height / 2) < 3,
          );
          assert.equal(await page.getByTestId("status-git-view-all").count(), 1);
          await root.screenshot({
            path: join(artifacts, `changes-git-multi-${width}-${theme}.png`),
          });
          if (width === 1200) {
            await viewAll.focus();
            await trigger.first().hover();
            await menu.getByTestId("workspace-git-changes").waitFor();
            assert.equal(await viewAll.evaluate((node) => node === document.activeElement), true);
            const destination = await menu.getByTestId("workspace-git-changes").boundingBox();
            await page.mouse.move(
              destination.x + destination.width / 2,
              destination.y + destination.height / 2,
              { steps: 12 },
            );
            assert.equal(await menu.isVisible(), true);
            assert.equal(await menu.locator('[data-directory-path="/example"]').count(), 1);
            await trigger.nth(1).hover();
            await menu.locator('[data-directory-path="/extra"]').waitFor();
            assert.equal(await menu.count(), 1);
            await page.mouse.move(8, 180, { steps: 8 });
            await menu.waitFor({ state: "detached" });
            assert.equal(await root.isVisible(), true);
            await trigger.nth(1).hover();
            await menu.waitFor();
            await trigger.nth(1).click();
            await page.mouse.move(8, 180, { steps: 8 });
            assert.equal(await menu.isVisible(), true);
            await trigger.first().hover();
            await menu.locator('[data-directory-path="/example"]').waitFor();
            await trigger.nth(1).hover();
            await menu.locator('[data-directory-path="/extra"]').waitFor();
            assert.equal(await menu.count(), 1);
            await trigger.nth(1).click();
          } else {
            await trigger.nth(1).dispatchEvent("pointerenter", { pointerType: "touch" });
            assert.equal(await menu.count(), 0);
            await open(trigger.nth(1));
          }
          await menu.getByTestId("workspace-git-changes").waitFor();
          assert.match(await menu.textContent(), /\+12.*−2/);
          assert.equal(await capsule.textContent(), count);
          await inViewport(menu);
          await menu.getByTestId("workspace-git-branch").getByRole("button").click();
          await page.locator("[cmdk-input]").waitFor();
          await page.keyboard.press("Escape");
          await page.locator("[cmdk-input]").waitFor({ state: "detached" });
          assert.equal(await menu.isVisible(), true);
          const parentBox = await root.boundingBox();
          const menuBox = await menu.boundingBox();
          const left = Math.max(0, Math.min(parentBox.x, menuBox.x) - 8);
          const top = Math.max(0, Math.min(parentBox.y, menuBox.y) - 8);
          await page.screenshot({
            path: join(artifacts, `changes-git-submenu-${width}-${theme}.png`),
            clip: {
              x: left,
              y: top,
              width:
                Math.min(
                  width,
                  Math.max(parentBox.x + parentBox.width, menuBox.x + menuBox.width) + 8,
                ) - left,
              height:
                Math.min(
                  900,
                  Math.max(parentBox.y + parentBox.height, menuBox.y + menuBox.height) + 8,
                ) - top,
            },
          });
          await page.keyboard.press("Escape");
          await menu.waitFor({ state: "detached" });
          if (width === 390) {
            await root.waitFor({ state: "detached" });
            await open(capsule);
          } else assert.equal(await root.isVisible(), true);
          await trigger.nth(1).focus();
          await page.keyboard.press("Enter");
          await menu.getByTestId("workspace-git-changes").click();
          await root.waitFor({ state: "detached" });
          await menu.waitFor({ state: "detached" });
          assert.deepEqual(
            await page.evaluate(() => ({
              type: window.openedSource.type,
              path: window.openedSource.workspacePath,
            })),
            { type: "repository-review", path: "/extra" },
          );
          await open(capsule);
          await open(trigger.first());
          await menu.getByTestId("git-action-trigger").click();
          await page.getByTestId("git-commit-dialog").waitFor();
          assert.equal(await root.count(), 0);
          assert.equal(await menu.count(), 0);
          await page.keyboard.press("Escape");
          await page.getByTestId("git-commit-dialog").waitFor({ state: "detached" });
          assert.equal(await root.count(), 0);
          await goto("singleRepo=1");
          await open(capsule);
          await git.getByTestId("workspace-git-changes").waitFor();
          assert.equal(await trigger.count(), 0);
          assert.equal(await git.getByTestId("workspace-git-directory").count(), 1);
          await inViewport(root);
          const rowStyles = await root
            .locator(
              '[data-testid="status-git-files"] button, [data-testid="workspace-git-directory"] button',
            )
            .evaluateAll((nodes) =>
              nodes.map((node) => {
                const style = getComputedStyle(node);
                return { height: style.height, radius: style.borderRadius };
              }),
            );
          assert.ok(
            rowStyles.every((row) => row.height === "32px" && row.radius === "6px"),
            JSON.stringify(rowStyles),
          );
          const numbers = await root
            .locator(".text-diff-added, .text-diff-removed")
            .evaluateAll((nodes) => nodes.map((node) => getComputedStyle(node).fontSize));
          assert.ok(
            numbers.every((size) => size === "12px"),
            JSON.stringify(numbers),
          );
          assert.equal(
            await root
              .locator('[data-testid="status-git-files"] button')
              .first()
              .locator(".font-normal")
              .count(),
            1,
          );
          await root.screenshot({
            path: join(artifacts, `changes-git-single-${width}-${theme}.png`),
          });
          await git.getByTestId("workspace-git-changes").click();
          await root.waitFor({ state: "detached" });
          assert.equal(await page.evaluate(() => window.openedSource.workspacePath), "/example");
          for (const mode of ["worktree=1", "worktree=1&singleRepo=1"]) {
            await goto(mode);
            await open(capsule);
            if (!mode.includes("singleRepo")) {
              await trigger.nth(1).waitFor();
              assert.equal(await trigger.first().locator("svg.lucide-folder-git-2").count(), 1);
              assert.equal(await trigger.nth(1).locator("svg.lucide-folder").count(), 1);
              await open(trigger.first());
              assert.equal(
                await menu.evaluate((node) => getComputedStyle(node).borderRadius),
                width === 390 ? "0px" : "8px",
              );
            }
            const directory = page.getByTestId("workspace-git-directory");
            await directory.locator("[data-worktree]").waitFor();
            assert.equal(await directory.locator("[data-worktree]").textContent(), "3f2a");
            assert.equal(await directory.locator("svg.lucide-folder-git-2").count(), 1);
          }
          for (const mode of ["extraError", "mainError", "singleRepo=1&comparisonError"]) {
            await goto(mode + "=1");
            await open(capsule);
            await git.getByTestId("workspace-git-branch").waitFor();
            assert.equal(await git.getByTestId("git-action-trigger").isEnabled(), true);
            if (mode.includes("comparisonError")) {
              assert.equal(await git.getByTestId("workspace-git-changes").isDisabled(), true);
            } else {
              assert.equal(await git.getByTestId("workspace-git-changes").isEnabled(), true);
              assert.match(
                await git.getByRole("alert").first().textContent(),
                mode === "extraError" ? /extra/ : /example/,
              );
            }
            await root.screenshot({
              path: join(
                artifacts,
                `git-failure-${mode.replaceAll("=", "-")}-${theme}-${width}.png`,
              ),
            });
          }
          for (const mode of ["noGit", "noUpstream", "gitError"]) {
            await goto(mode + "=1");
            await open(capsule);
            if (mode === "noGit") {
              await page.waitForFunction(() => window.gitReads.length >= 3);
              await git.waitFor({ state: "detached" });
            } else if (mode === "noUpstream") {
              await open(trigger.first());
              await menu.getByTestId("workspace-git-changes").waitFor();
              assert.equal(await menu.getByTestId("workspace-git-changes").isDisabled(), false);
              await page.keyboard.press("Escape");
              await menu.waitFor({ state: "detached" });
              if (width === 390) await open(capsule);
            } else await root.locator('[role="alert"]').first().waitFor();
            assert.equal(await page.getByTestId("status-git-view-all").isVisible(), true);
          }
          assert.deepEqual(errors, []);
        } catch (error) {
          process.stderr.write(
            JSON.stringify(
              await page.evaluate(() => ({
                menus: [
                  ...document.querySelectorAll('[data-testid="status-git-repository-menu"]'),
                ].map((n) => n.textContent),
                buttons: [
                  ...document.querySelectorAll('[data-testid="status-git-repository-trigger"]'),
                ].map((n) => ({ text: n.textContent, open: n.getAttribute("data-state") })),
                focus: document.activeElement?.outerHTML,
              })),
            ) + "\n",
          );
          throw error;
        } finally {
          await page.close();
        }
      });
}

export function registerFileCountCases({ test, browser: getBrowser, origin: getOrigin }) {
  for (const theme of ["light", "dark"])
    for (const locale of ["en-US", "zh-CN"])
      test(`file count grammar ${theme}/${locale}`, async () => {
        const page = await getBrowser().newPage({ viewport: { width: 390, height: 844 } });
        try {
          for (const count of [1, 2]) {
            await page.goto(
              `${getOrigin()}fixture?real=1&theme=${theme}&locale=${locale}${count === 1 ? "&singleFile=1" : ""}`,
            );
            const capsule = page.locator('[data-status-capsule="git"]');
            await capsule.waitFor();
            assert.match(
              await capsule.textContent(),
              locale === "en-US"
                ? new RegExp(`${count} ${count === 1 ? "file" : "files"} changed`)
                : new RegExp(`${count} 个文件`),
            );
          }
        } finally {
          await page.close();
        }
      });
}
