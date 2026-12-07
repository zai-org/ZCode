import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@zcode/services";
import type {
  IPlatformService,
  ManagedWorktreeInventoryEntry,
  ManagedWorktreeUsage,
} from "@zcode/shared";
import { TooltipProvider } from "@/components/ui/tooltip.js";
import { PlatformProvider } from "@/hooks/usePlatform.js";
import { ServiceProvider } from "@/hooks/useServices.js";
import { ZCodeIntlProvider } from "@/i18n/IntlProvider.js";
import { WorktreesSettingsSection } from "@/managed-worktrees/index.js";
import { TabStoreProvider } from "@/store/TabStoreProvider.js";
import "@/styles.css";

// 设置 › Worktrees（docs/git/worktree.md §3.10）：本机设备，覆盖有任务、无任务、目录缺失、源仓库不存在、
// 删除中与删除失败；占用空间逐个返回，只在调用 window.worktreeFixture.measureAll() 后才算完。
const params = new URLSearchParams(location.search);
const locale = params.get("locale") ?? "zh-CN";
localStorage.setItem("zcode-locale-preference", locale);
document.documentElement.className =
  params.get("theme") === "dark" ? "theme-zai-dark dark" : "theme-zai-light";

const now = Date.now();
const HOUR = 3_600_000;
const root = "/Users/dev/.zcode/worktrees";
const project = { id: "project-z-code", name: "z-code" };
const entries: ManagedWorktreeInventoryEntry[] = [
  {
    path: `${root}/3f2a/z-code`,
    bucket: "3f2a",
    name: "z-code",
    sourceRoot: "/Users/dev/z-code",
    state: "ok",
    head: "9e6d2f7a1b2c3d4e5f60718293a4b5c6d7e8f901",
    branchName: "fix/login-redirect-after-sso-callback-timeout",
    commitSubject: "Fix redirect after login when the SSO callback times out on slow networks",
    dirty: true,
    ...(params.has("legacyHost") ? {} : { supportsConfirmedTaskRemoval: true }),
    createdAt: now - 3 * 24 * HOUR,
    project,
    creating: false,
    removal: null,
    tasks: [
      {
        taskId: "task-1",
        workspacePath: "/Users/dev/z-code",
        title: "修复登录跳转",
        archived: false,
        createdAt: now - 3 * 24 * HOUR,
      },
      {
        taskId: "task-2",
        workspacePath: "/Users/dev/z-code",
        title: "补充回归测试",
        archived: true,
        createdAt: now - 2 * 24 * HOUR,
      },
    ],
  },
  {
    path: `${root}/a0c1/z-code`,
    bucket: "a0c1",
    name: "z-code",
    sourceRoot: "/Users/dev/z-code",
    state: "ok",
    head: "1234567890abcdef1234567890abcdef12345678",
    branchName: null,
    commitSubject: "Merge branch 'staging'",
    dirty: false,
    createdAt: now - 32 * 24 * HOUR,
    project,
    creating: false,
    removal: null,
    tasks: [],
  },
  {
    path: `${root}/77b0/z-code`,
    bucket: "77b0",
    name: "z-code",
    sourceRoot: "/Users/dev/z-code",
    state: "ok",
    head: "abcdefabcdefabcdefabcdefabcdefabcdefabcd",
    branchName: null,
    commitSubject: "chore: bump deps",
    dirty: false,
    createdAt: now - 5 * HOUR,
    project,
    creating: false,
    removal: { status: "removing" },
    tasks: [],
  },
  {
    path: `${root}/c3d4/z-code`,
    bucket: "c3d4",
    name: "z-code",
    sourceRoot: "/Users/dev/z-code",
    state: "missing",
    head: null,
    branchName: null,
    commitSubject: null,
    dirty: null,
    createdAt: null,
    project,
    creating: false,
    removal: null,
    tasks: [],
  },
  {
    path: `${root}/ffee/legacy-api`,
    bucket: "ffee",
    name: "legacy-api",
    sourceRoot: null,
    state: "source-missing",
    head: null,
    branchName: null,
    commitSubject: null,
    dirty: null,
    createdAt: now - 90 * 24 * HOUR,
    project: null,
    creating: false,
    removal: {
      status: "failed",
      error: { code: "remove-failed", detail: "EBUSY: resource busy or locked" },
    },
    tasks: [],
  },
];
const sizes: Record<string, ManagedWorktreeUsage> = {
  [`${root}/3f2a/z-code`]: { bytes: 1.24 * 1024 ** 3, lastModifiedAt: now - 2 * HOUR },
  [`${root}/a0c1/z-code`]: { bytes: 318 * 1024 ** 2, lastModifiedAt: now - 30 * 24 * HOUR },
  [`${root}/ffee/legacy-api`]: { bytes: 47 * 1024 ** 2, lastModifiedAt: now - 89 * 24 * HOUR },
};
const pendingMeasures: Array<() => void> = [];
const removals: unknown[] = [];
const inventory = {
  listWorktrees: async () => entries,
  measureWorktree: ({ path }: { path: string }) =>
    new Promise<ManagedWorktreeUsage | null>((resolve) => {
      pendingMeasures.push(() => resolve(sizes[path] ?? null));
    }),
  removeWorktree: async (request: unknown) => {
    removals.push(request);
    return { ok: true } as const;
  },
  pruneWorktrees: async () => {},
  onDidChangeWorktrees: () => ({ dispose() {} }),
};
const services = {
  managedWorktreeInventoryService: inventory,
  systemService: { info: async () => ({ homedir: "/Users/dev" }) },
  broadcastService: { onMessage: () => ({ dispose() {} }) },
  projectService: {
    readTree: async () => ({ projects: [], tasks: [] }),
    listProjects: async () => [],
  },
} as unknown as IServiceAccessor;
const platform = {
  getInstalledEditors: async () => [{ id: "vscode", name: "VS Code" }],
  openInEditor: async () => ({ success: true }),
  openInFileManager: async () => ({ success: true }),
} as unknown as IPlatformService;

Object.assign(window, {
  worktreeFixture: {
    removals,
    /** 依次完成全部占用空间计算（hook 每次只请求一个）。 */
    measureAll: async () => {
      for (let round = 0; round < 20; round += 1) {
        const next = pendingMeasures.shift();
        if (next) next();
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    },
  },
});

createRoot(document.getElementById("root")!).render(
  <ZCodeIntlProvider initialLocale={locale as "zh-CN" | "en-US"}>
    <ServiceProvider services={services}>
      <PlatformProvider platform={platform}>
        <TabStoreProvider>
          <TooltipProvider>
            <main className="min-h-screen bg-background p-6 text-foreground">
              <div className="mx-auto w-full max-w-3xl">
                <WorktreesSettingsSection workspacePath="/Users/dev/z-code" onOpenTask={() => {}} />
              </div>
            </main>
          </TooltipProvider>
        </TabStoreProvider>
      </PlatformProvider>
    </ServiceProvider>
  </ZCodeIntlProvider>,
);
