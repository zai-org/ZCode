import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { createServer } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { chromium } from "playwright-core";

const root = fileURLToPath(new URL("../../../../../../", import.meta.url));
const artifacts = join(root, "packages/desktop/.e2e-artifacts/workspace-git-context-browser");
const fixture = `
import {useState} from 'react';
import {useAppPanels} from '@/hooks/useAppPanels.js';
import {readTaskSidePaneMemoryState} from '@/lib/taskSidePaneMemory.js';
import {WorkspaceSidePaneToggleButton} from '@/WorkspaceSidePaneToggleButton.js';
import {useZCodeIntl} from '@/i18n/IntlProvider.js';
import {getSidePaneTabTitle} from '@/app-shell/SidePaneTabTrigger.js';
import {createRoot} from 'react-dom/client';
import {ZCodeIntlProvider} from '@/i18n/IntlProvider.js';
import {ServiceProvider} from '@/hooks/useServices.js';
import {TabStoreProvider} from '@/store/TabStoreProvider.js';
import {TooltipProvider} from '@/components/ui/tooltip.js';
import {WorkspaceLastActivity} from '@/WorkspaceHeaderSections/WorkspaceLastActivity.js';
import {openCodeViewerSidePane, isSidePaneTabVisibleInScope} from '@/lib/workspaceSidePane.js';
import {getDirectoryWorktreeId, WorkspaceGitDirectoryGroup, WorkspaceGitActionDialog, useWorkspaceGitDirectories} from '@/WorkspaceHeaderSections/WorkspaceContextPath.js';
import {getWorktreeId} from '@/managed-worktrees/index.js';
import {ProjectFolderIcon} from '@/project-sidebar/ProjectFolderIcon.js';
import '@/styles.css';
const query=new URLSearchParams(location.search);
document.documentElement.className='theme-zai-'+query.get('theme')+' '+query.get('theme');
window.calls=[];window.bindingResolvers={};window.summaryResolvers={};
window.readWorktreeId=getWorktreeId;
window.readDirectoryWorktreeId=getDirectoryWorktreeId;
let branch='feat/plugin-workspace-navigation';
const summary=(path)=>({workspacePath:path,repoRoot:path,workspaceInRepoPath:'',autoRefreshWatchPaths:[],isGitAvailable:true,isRepository:!path.endsWith('notes'),branchName:path.endsWith('workspace-2')?'feature/demo':branch,trackingBranchName:path.endsWith('no-upstream')?null:'origin/main',headRefType:'branch',ahead:1,behind:0,isDirty:!query.has('push')});
const services={projectService:{resolveSessionDirectories:({taskId})=>new Promise(resolve=>window.bindingResolvers[taskId]=resolve)},systemService:{info:async()=>({homedir:'/Users/dev',platform:'darwin'})},gitService:{
 getRepositorySummary:async({workspacePath})=>{window.calls.push(['summary',workspacePath]);if(query.has('repositories')&&(workspacePath==='/healthy'||workspacePath.endsWith('-error')))return new Promise((resolve,reject)=>window.summaryResolvers[workspacePath]=()=>workspacePath.endsWith('-error')?reject(Error('E2E_GIT_UNAVAILABLE')):resolve(summary(workspacePath)));if(workspacePath.endsWith('error'))throw new Error('E2E_GIT_UNAVAILABLE');return summary(workspacePath)},
 getBranchComparison:async({workspacePath})=>{window.calls.push(['branch',workspacePath]);if(query.has('comparison-failure'))throw new Error('E2E_NO_MERGE_BASE');return {changes:query.has('empty')?[]:[{added:query.has('zero-lines')?0:12,removed:query.has('zero-lines')?0:2}],baseRef:'origin/main',headRef:'main'}},
 getLocalBranches:async({workspacePath})=>({currentBranchName:summary(workspacePath).branchName,branches:[{name:'main',isCurrent:branch==='main'},{name:'feature/test',isCurrent:branch==='feature/test'}]}),
 switchBranch:async({workspacePath,targetBranchName:branchName})=>{window.calls.push(['switch',workspacePath,branchName]);branch=branchName;return {ok:true,branchName,summary:summary(workspacePath),issues:[],didChange:true}},
 getChanges:async()=>[],getIdentity:async()=>({userName:'Example',userEmail:'dev@example.com'}),
}};
function Binding(){const [taskId,setTaskId]=useState('a');const result=useWorkspaceGitDirectories({workspacePath:'/Users/dev/project',taskId,repositoriesOnly:query.has('repositories')});return <><button data-testid='switch-task' onClick={()=>setTaskId('b')}>Switch task</button><button data-testid='draft' onClick={()=>setTaskId(null)}>Draft</button><output data-testid='binding'>{JSON.stringify(result)}</output></>}
window.verifyReviewScope=()=>{const source={type:'repository-review',title:'Review',workspacePath:'/same/path',workspaceIdentity:'host-a'};const a=openCodeViewerSidePane(null,source,'task-a');const b=openCodeViewerSidePane(a,{...source,workspaceIdentity:'host-b'},'task-b');return {count:b.tabs.length,visibleOther:isSidePaneTabVisibleInScope(a.tabs[0],{ownerTaskId:'task-b',workspaceKey:null})};};
function ReviewTitles(){const {intl}=useZCodeIntl();return <div data-testid="review-titles">{[{id:'agent',type:'git',reviewSource:{}},{id:'repo',type:'git',repositorySource:{workspacePath:'/Users/dev/workspace-1'}},{id:'windows',type:'git',repositorySource:{workspacePath:'C:'+String.fromCharCode(92)+'dev'+String.fromCharCode(92)+'workspace-2'}}].map(tab=><span key={tab.id} data-testid={'title-'+tab.id}>{getSidePaneTabTitle(tab,intl.formatMessage)}</span>)}</div>}
function ToggleReviewFixture(){
 const panels=useAppPanels({workspaceAbsPath:'/toggle-review',activeTaskId:'task-a',sidePaneOwnerId:'task-a',defaultWhiteboardNamePrefix:'Board'});
 window.readToggleMemory=()=>readTaskSidePaneMemoryState('/toggle-review');
 return <><button data-testid="prepare-toggle" onClick={()=>{if(query.has('extra'))panels.handleOpenCodeViewer({type:'file',title:'note.txt',path:'/toggle-review/note.txt'});panels.handleOpenCodeViewer({type:'agent-turn-review',title:'Review',workspacePath:'/toggle-review',sessionId:'task-a',messageId:'turn-a',items:[]})}}>Prepare</button>
 <WorkspaceSidePaneToggleButton isSidePaneOpen={!panels.isSidePaneCollapsed} onToggleSidePane={panels.handleToggleSidePaneCollapse}/>
 <button data-testid="toggle-review" onClick={panels.handleToggleGit}>Toggle Git</button>
 <output data-testid="toggle-state">{JSON.stringify({collapsed:panels.isSidePaneCollapsed,tabs:panels.sidePaneState?.tabs??[]})}</output></>;
}
function Fixture(){const [revision,setRevision]=useState(0);return <ZCodeIntlProvider initialLocale={query.get('locale')??'en-US'}><ReviewTitles/><ServiceProvider services={services}><TabStoreProvider><TooltipProvider>{query.has("toggle-review")?<ToggleReviewFixture/>:null}{query.has('push')?<><WorkspaceGitActionDialog summary={summary('/Users/dev/path/workspace-1')} revision={revision} onRefresh={()=>setRevision(x=>x+1)}/><button data-testid='refresh-dialog' onClick={()=>setRevision(x=>x+1)}>Refresh</button></>:null}{query.has('race')?<Binding/>:null}<div className='p-4'><ProjectFolderIcon rootCount={2}/><div data-testid='fixture-panel' className='mt-3 w-80 max-w-full rounded-xl border border-popover-border bg-popover p-2 text-popover-foreground shadow-md'>
{['workspace-1','workspace-2',...(query.has('states')?['notes','no-upstream','error']:[])].map((name,i)=><WorkspaceGitDirectoryGroup variant={query.get("variant")??"directory"} key={name} path={'/Users/dev/path/'+name} worktreeId={i===0?getWorktreeId('/worktrees/3f2a/workspace-1'):undefined} revision={revision} onRefresh={()=>setRevision(x=>x+1)} onOpenReview={source=>window.review=source}/>)}
<div className='px-2 py-3 text-ui-sm text-foreground-subtle'><WorkspaceLastActivity task={{updatedAt:Date.now()-47*60000}}/></div>
</div></div></TooltipProvider></TabStoreProvider></ServiceProvider></ZCodeIntlProvider>}
createRoot(document.getElementById('root')).render(<Fixture/>);
`;

test("Git directory groups: independent targets, branch review, states and themes", async () => {
  await mkdir(artifacts, { recursive: true });
  const entry = join(root, "workspace-git-context-fixture.tsx");
  const server = await createServer({
    root,
    configFile: false,
    cacheDir: join(root, "node_modules/.vite-workspace-git-context"),
    plugins: [
      {
        name: "fixture",
        resolveId(id) {
          if (id === "/workspace-git-context-fixture.tsx") return entry;
        },
        load(id) {
          if (id === entry) return fixture;
        },
        configureServer(vite) {
          vite.middlewares.use(async (req, res, next) => {
            if (!req.url?.startsWith("/fixture?")) return next();
            res.setHeader("Content-Type", "text/html");
            res.end(
              await vite.transformIndexHtml(
                req.url,
                '<html><head><meta name="viewport" content="width=device-width, initial-scale=1" /></head><body><div id="root"></div><script type="module" src="/workspace-git-context-fixture.tsx"></script></body></html>',
              ),
            );
          });
        },
      },
      react(),
      tailwindcss(),
    ],
    resolve: { alias: { "@": join(root, "packages/ui/src") }, dedupe: ["react", "react-dom"] },
    optimizeDeps: {
      entries: [],
      include: [
        "react",
        "react-dom/client",
        "react/jsx-runtime",
        "lucide-react",
        "radix-ui",
        "zustand",
        "zustand/react/shallow",
        "zustand/shallow",
        "class-variance-authority",
        "clsx",
        "tailwind-merge",
        "zod",
        "cmdk",
        "@pierre/diffs",
      ],
    },
    server: { host: "127.0.0.1", port: 0, hmr: false },
  });
  let browser;
  try {
    await server.listen();
    browser = await chromium.launch({ channel: "chrome" });
    // 真实 useAppPanels 命令与模块级偏好缓存；不复制关闭算法作断言。
    for (const extra of [false, true]) {
      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(
        server.resolvedUrls.local[0] +
          "fixture?theme=light&locale=zh-CN&toggle-review" +
          (extra ? "&extra" : ""),
      );
      await page.getByTestId("prepare-toggle").click();
      await page.waitForFunction(
        () =>
          JSON.parse(document.querySelector('[data-testid="toggle-state"]').textContent)
            .collapsed === false,
      );
      assert.equal(
        await page.getByTestId("side-pane-toggle").getAttribute("aria-expanded"),
        "true",
      );
      await page.getByTestId("side-pane-toggle").click();
      await page.waitForFunction(
        () =>
          JSON.parse(document.querySelector('[data-testid="toggle-state"]').textContent)
            .collapsed === true,
      );
      assert.equal(
        await page.getByTestId("side-pane-toggle").getAttribute("aria-expanded"),
        "false",
      );
      await page.getByTestId("toggle-review").click();
      const result = await page.getByTestId("toggle-state").textContent();
      const memory = await page.evaluate(() => window.readToggleMemory());
      console.log(JSON.stringify({ extra, result, memory }));
      assert.equal(JSON.parse(result).collapsed, true);
      assert.equal(
        JSON.parse(result).tabs.some((tab) => tab.type === "git"),
        false,
      );
      assert.equal(memory.sidePaneCollapsedByOwner["task-a"], true);
      assert.equal(JSON.parse(result).tabs.length, extra ? 1 : 0);
      assert.deepEqual(errors, []);
      await page.close();
    }
    for (const theme of ["light", "dark"])
      for (const width of [390, 1200]) {
        const page = await browser.newPage({ viewport: { width, height: 900 } });
        page.setDefaultTimeout(15000);
        const errors = [];
        page.on("pageerror", (e) => errors.push(e.message));
        await page.goto(server.resolvedUrls.local[0] + "fixture?theme=" + theme);
        assert.equal(await page.getByTestId("title-agent").textContent(), "Git changes");
        assert.equal(
          await page.getByTestId("title-repo").textContent(),
          "Git changes · workspace-1",
        );
        assert.equal(
          await page.getByTestId("title-windows").textContent(),
          "Git changes · workspace-2",
        );
        const groups = page.getByTestId("workspace-git-directory");
        await groups.nth(1).getByTestId("workspace-git-changes").waitFor();
        assert.match(
          await groups.nth(0).getByTestId("workspace-git-changes").textContent(),
          /Pending sync|待同步/u,
        );
        assert.equal(
          await page.evaluate(
            (path) => window.readWorktreeId(path),
            "C:\\worktrees\\3f2a\\workspace-1\\",
          ),
          "3f2a",
        );
        assert.match(await groups.nth(0).textContent(), /\+12.*[−-]2/);
        assert.equal(
          await groups
            .nth(0)
            .getByTestId("git-action-trigger")
            .locator("svg.lucide-arrow-up-from-line")
            .count(),
          1,
        );
        const branchButton = groups.nth(0).getByTestId("workspace-git-branch").getByRole("button");
        assert.equal(await branchButton.getAttribute("title"), "feat/plugin-workspace-navigation");
        const labelWidth = await branchButton
          .locator("span")
          .first()
          .evaluate((node) => node.getBoundingClientRect().width);
        assert.ok(labelWidth > 180, `Branch label width: ${labelWidth}`);
        assert.equal(await groups.nth(0).locator("[data-worktree]").textContent(), "3f2a");
        assert.equal(await groups.nth(0).locator("svg.lucide-folder-git-2").count(), 1);
        assert.equal(await groups.nth(1).locator("svg.lucide-folder-git-2").count(), 0);
        assert.equal(await groups.nth(1).locator("svg.lucide-folder").count(), 1);
        assert.deepEqual(
          await page.evaluate(() => [
            window.readDirectoryWorktreeId(
              "C:/worktrees/3f2a/repo/sub",
              "C:\\worktrees\\3f2a\\repo\\",
            ),
            window.readDirectoryWorktreeId("/worktrees/3f2a/repo-other", "/worktrees/3f2a/repo"),
            window.readDirectoryWorktreeId("/extra", "/worktrees/3f2a/repo"),
          ]),
          ["3f2a", undefined, undefined],
        );
        const hoverColors = [];
        for (const selector of [
          '[data-testid="workspace-git-branch"] button',
          '[data-testid="workspace-git-changes"]',
          '[data-testid="git-action-trigger"]',
        ]) {
          const row = groups.nth(0).locator(selector);
          await row.hover();
          hoverColors.push(
            await row.evaluate(async (node) => {
              await Promise.all(node.getAnimations().map((animation) => animation.finished));
              return getComputedStyle(node).backgroundColor;
            }),
          );
        }
        assert.ok(
          hoverColors.every((color) => color === hoverColors[0] && color !== "rgba(0, 0, 0, 0)"),
          JSON.stringify(hoverColors),
        );
        const alignment = await groups.nth(0).evaluate((group) => {
          const branch = group.querySelector('[data-testid="workspace-git-branch"] button');
          const changes = group.querySelector('[data-testid="workspace-git-changes"]');
          const commit = group.querySelector('[data-testid="git-action-trigger"]');
          return [branch, changes, commit].map((button) => ({
            height: button.getBoundingClientRect().height,
            radius: getComputedStyle(button).borderRadius,
            textX: button.querySelector("span").getBoundingClientRect().x,
            iconX: button.querySelector("svg").getBoundingClientRect().x,
          }));
        });
        assert.ok(
          alignment.every((row) => row.height === 32 && row.radius === "6px"),
          JSON.stringify(alignment),
        );
        assert.ok(
          alignment.every((row) => Math.abs(row.textX - alignment[0].textX) < 1),
          JSON.stringify(alignment),
        );
        const pathX = await groups
          .nth(0)
          .locator("[data-workspace-context-path]")
          .evaluate((node) => node.getBoundingClientRect().x);
        assert.equal(pathX, alignment[0].textX);
        assert.ok(
          alignment.every((row) => Math.abs(row.iconX - alignment[0].iconX) < 1),
          JSON.stringify(alignment),
        );
        assert.equal(await groups.nth(1).locator("[data-worktree]").count(), 0);
        assert.equal(await page.locator("svg.lucide-folders").count(), 1);
        assert.equal(await page.locator("svg.lucide-folders-open").count(), 0);
        await groups.nth(1).getByTestId("workspace-git-changes").click();
        assert.equal(
          (await page.evaluate(() => window.review)).workspacePath,
          "/Users/dev/path/workspace-2",
        );
        assert.equal((await page.evaluate(() => window.review)).type, "repository-review");
        await page
          .getByTestId("fixture-panel")
          .screenshot({ path: join(artifacts, theme + "-" + width + ".png") });
        await groups.nth(0).getByTestId("workspace-git-branch").getByRole("button").click();
        await page.locator("[cmdk-input]").waitFor();
        await page.getByRole("option", { name: "feature/test", exact: true }).click();
        await page.waitForFunction(() => window.calls.some((x) => x[0] === "switch"));
        assert.deepEqual(await page.evaluate(() => window.calls.find((x) => x[0] === "switch")), [
          "switch",
          "/Users/dev/path/workspace-1",
          "feature/test",
        ]);
        assert.deepEqual(errors, []);
        await page.close();
      }
    const page = await browser.newPage();
    page.setDefaultTimeout(15000);
    await page.goto(server.resolvedUrls.local[0] + "fixture?theme=light&states");
    const groups = page.getByTestId("workspace-git-directory");
    await groups.nth(3).getByTestId("workspace-git-changes").waitFor();
    assert.equal(await groups.nth(2).getByTestId("workspace-git-changes").count(), 0);
    assert.equal(await groups.nth(3).getByTestId("workspace-git-changes").isDisabled(), false);
    assert.doesNotMatch(await groups.nth(3).textContent(), /\+0/);
    await groups.nth(4).getByRole("alert").waitFor();
    assert.equal(await groups.nth(4).getByTestId("workspace-git-changes").count(), 0);
    for (const mode of ["empty", "zero-lines"]) {
      for (const variant of ["directory", "capsule"]) {
        await page.goto(server.resolvedUrls.local[0] + `fixture?states&${mode}&variant=${variant}`);
        await groups.nth(3).getByTestId("git-action-trigger").waitFor();
        assert.equal(
          await groups.nth(0).getByTestId("workspace-git-changes").count(),
          mode === "empty" ? 0 : 1,
        );
        assert.equal(
          await groups.nth(3).getByTestId("workspace-git-changes").count(),
          mode === "empty" ? 0 : 1,
        );
        assert.equal(await page.locator("svg.lucide-folders").count(), 1);
        if (mode === "zero-lines") assert.match(await groups.nth(3).textContent(), /\+0.*[−-]0/);
      }
    }
    for (const theme of ["light", "dark"]) {
      await page.goto(
        server.resolvedUrls.local[0] + "fixture?theme=" + theme + "&comparison-failure",
      );
      const group = page.getByTestId("workspace-git-directory").first();
      await group.getByTestId("workspace-git-branch").waitFor();
      assert.equal(await group.getByTestId("workspace-git-changes").isDisabled(), true);
      assert.match(
        await group.getByTestId("workspace-git-changes").textContent(),
        /Could not load Git changes/,
      );
      await group.getByTestId("workspace-git-branch").getByRole("button").click();
      await page.getByRole("option", { name: "feature/test", exact: true }).waitFor();
      await page.keyboard.press("Escape");
      assert.equal(await group.getByTestId("git-action-trigger").isEnabled(), true);
    }
    for (const paths of [
      ["/healthy", "/attached-error"],
      ["/main-error", "/healthy"],
    ]) {
      await page.goto(server.resolvedUrls.local[0] + "fixture?theme=light&race&repositories");
      await page.waitForFunction(() => Boolean(window.bindingResolvers.a));
      await page.evaluate(
        ([main, extra]) =>
          window.bindingResolvers.a({
            workspacePath: main,
            projectId: "project",
            additionalDirectories: [extra],
          }),
        paths,
      );
      await page.waitForFunction(() => Object.keys(window.summaryResolvers).length === 2);
      // 主目录与附加目录分别失败，并以相反完成顺序交付结果。
      await page.evaluate((paths) => {
        for (const path of [...paths].reverse()) window.summaryResolvers[path]();
      }, paths);
      await page.waitForFunction(() =>
        JSON.parse(document.querySelector('[data-testid="binding"]').textContent)?.paths.includes(
          "/healthy",
        ),
      );
      const binding = JSON.parse(await page.getByTestId("binding").textContent());
      assert.equal(binding.error, undefined);
      assert.deepEqual(binding.paths, ["/healthy"]);
      assert.equal(
        binding.failures[0].path,
        paths.find((path) => path.endsWith("error")),
      );
    }
    await page.goto(server.resolvedUrls.local[0] + "fixture?theme=light&push");
    const pushDialog = page.getByRole("dialog", { name: "Push changes" });
    await pushDialog.waitFor();
    await page.keyboard.press("Escape");
    await pushDialog.waitFor({ state: "hidden" });
    const previousReads = await page.evaluate(() => window.calls.length);
    await page.getByTestId("refresh-dialog").click();
    await page.waitForFunction((previous) => window.calls.length > previous, previousReads);
    assert.equal(await pushDialog.count(), 0);
    await page.goto(server.resolvedUrls.local[0] + "fixture?theme=light&race");
    await page.waitForFunction(() => Boolean(window.bindingResolvers.a));
    await page.getByTestId("switch-task").click();
    await page.waitForFunction(() => Boolean(window.bindingResolvers.b));
    await page.evaluate(() =>
      window.bindingResolvers.b({
        workspacePath: "/Users/dev/project",
        cwd: "/worktrees/current",
        projectId: "project",
        additionalDirectories: ["/worktrees/current/docs", "/other-repo"],
      }),
    );
    await page.waitForFunction(() =>
      document.querySelector('[data-testid="binding"]').textContent.includes("/worktrees/current"),
    );
    await page.evaluate(() =>
      window.bindingResolvers.a({
        workspacePath: "/old",
        projectId: "old",
        additionalDirectories: [],
      }),
    );
    assert.doesNotMatch(await page.getByTestId("binding").textContent(), /old/);
    await page.getByTestId("draft").click();
    await page.waitForFunction(
      () =>
        JSON.parse(document.querySelector('[data-testid="binding"]').textContent)?.paths[0] ===
        "/Users/dev/project",
    );
    await page.goto(server.resolvedUrls.local[0] + "fixture?theme=dark&locale=zh-CN");
    await page.getByTestId("title-agent").waitFor();
    assert.equal(await page.getByTestId("title-agent").textContent(), "Git 变更");
    assert.equal(await page.getByTestId("title-repo").textContent(), "Git 变更 · workspace-1");
    assert.deepEqual(await page.evaluate(() => window.verifyReviewScope()), {
      count: 2,
      visibleOther: false,
    });
    await page.close();
  } finally {
    await browser?.close();
    await server.close();
  }
});
