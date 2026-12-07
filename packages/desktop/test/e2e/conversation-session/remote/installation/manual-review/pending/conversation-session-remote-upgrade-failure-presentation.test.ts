import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { BufferReader, BufferWriter, deserialize, serialize, VSBuffer } from "@zcode/rpc";
import {
  PlatformChannels,
  ServiceChannels,
  sourceServerManagementSnapshotSchema,
  type RemoteTarget,
} from "@zcode/shared";
import { TID_TASK_SETTINGS_BUTTON, TID_SETTINGS_SECTION_NAV, testId } from "@zcode/shared/test-ids";
import {
  clickTestIdByDom,
  clearAppData,
  waitForWorkspaceApp,
  DEFAULT_WORKSPACE,
  pinE2ELocale,
} from "#e2e/helpers/desktop-app";
import { clickRemoteHostConnect, waitForProjectRow } from "#e2e/helpers/project-sidebar";
import { loginWithApiKey } from "#e2e/helpers/v4-conversation";

// 远端升级失败后的向导展示（ZCT-2128112285624803328 / ZCT-2128076327787577344）：
// - RUF-01：向导内自动更新失败，日志与错误阶段来自 Host 更新日志。
// - RUF-02：更新进行中打开反馈，摘要是“正在更新远端服务”，不是上次连接的“需要升级”。
// - RUF-03：失败后从侧栏项目重开向导，读取 Host 最近日志；修复前日志 0 行、错误挂在建立通道。
// 只替换远端输入：真实 Electron IPC、Root、向导、侧栏和反馈表单照常执行；不代表真实远端安装。
const marker = "E2E_REMOTE_UPGRADE_FAILURE";
const profileId = "5b0d7c3e-2f7a-4f39-9a41-6c2f0f1d8e21";
const sourceServerId = "8f3a6d21-4c5e-4b7a-9d10-2e6f5a7b8c91";
const target = { kind: "wsl", distro: "Ubuntu", user: "dev" } as const;
const hostId = `remote:server:${sourceServerId}`;
const projectPath = "/home/dev/ruf-project";
const failureMessage = "Timed out waiting for Server Core ready";
const upgradeMessage = "Source Server 4.0.0 must be upgraded to at least 4.1.2";

type Scenario = "wizard" | "sidebar";

interface HeldRpcFixture {
  requests: number[][];
  respond(index: number, response: number[]): void;
  restore(): void;
}
interface MainConnectFixture {
  targets: RemoteTarget[];
  restore(): void;
}
declare global {
  interface Window {
    __rufRpcFixture?: HeldRpcFixture;
  }
  var __rufMainFixture: MainConnectFixture | undefined;
}

const operationLogs = [
  { phase: "preflight", level: "info", message: "Checking remote installation prerequisites" },
  { phase: "upload", level: "info", message: "Uploading Source Server 4.1.2" },
  { phase: "upload", level: "info", message: "upload progress: 100.0% (93.1/93.1 MB)" },
  { phase: "restart", level: "info", message: "Restarting Source Server" },
  { phase: "restart", level: "error", message: failureMessage },
].map((entry, index) => ({
  ...entry,
  profileId,
  operation: "update" as const,
  timestamp: 1_796_216_000_000 + index * 1_000,
}));

async function installFixture() {
  // 连接请求统一返回“需要升级”，驱动向导进入受保护更新链。
  await browser.electron.execute(
    (electron, channel, profileId, upgradeMessage) => {
      type Handler = (...args: unknown[]) => Promise<unknown>;
      const handlers = (electron.ipcMain as unknown as { _invokeHandlers: Map<string, Handler> })
        ._invokeHandlers;
      const original = handlers.get(channel);
      if (!original) throw new Error("ConnectRemote handler unavailable");
      const fixture: MainConnectFixture = {
        targets: [],
        restore() {
          handlers.set(channel, original);
          delete globalThis.__rufMainFixture;
        },
      };
      handlers.set(channel, async (_event, request) => {
        const input = request as { target: RemoteTarget };
        fixture.targets.push(input.target);
        return {
          success: false,
          reasonCode: "source-server-upgrade-required",
          retryable: false,
          error: upgradeMessage,
          profileId,
          ...(input.target.kind === "wsl"
            ? { resolvedWslTarget: { kind: "wsl", distro: "Ubuntu", user: "dev" } }
            : {}),
        };
      });
      globalThis.__rufMainFixture = fixture;
    },
    PlatformChannels.ConnectRemote,
    profileId,
    upgradeMessage,
  );
  // 拦住 Source 管理与侧栏目录的 RPC，由测试进程按场景回包；其余频道走真实 Host。
  await browser.execute(
    (sourceChannel, projectsChannel) => {
      const original = MessagePort.prototype.postMessage;
      const held = new Map<number, MessagePort>();
      const fixture: HeldRpcFixture = {
        requests: [],
        respond(index, response) {
          const port = held.get(index);
          if (!port) throw new Error("Missing fixture request");
          held.delete(index);
          port.dispatchEvent(new MessageEvent("message", { data: Uint8Array.from(response) }));
        },
        restore() {
          MessagePort.prototype.postMessage = original;
          delete window.__rufRpcFixture;
        },
      };
      MessagePort.prototype.postMessage = function (message: unknown, options?: unknown) {
        if (message instanceof Uint8Array) {
          const text = new TextDecoder().decode(message);
          const source =
            text.includes(sourceChannel) &&
            ["getSnapshot", "getRecentOperationLogs", "updateSource"].some((method) =>
              text.includes(method),
            );
          const projects =
            text.includes(projectsChannel) &&
            !text.includes(`window-${projectsChannel}`) &&
            text.includes("readDirectory");
          if (source || projects) {
            held.set(fixture.requests.length, this);
            fixture.requests.push(Array.from(message));
            return;
          }
        }
        Reflect.apply(original, this, options === undefined ? [message] : [message, options]);
      };
      window.__rufRpcFixture = fixture;
    },
    ServiceChannels.SourceServerManagement,
    ServiceChannels.RemoteProjects,
  );
}

function encodeSuccess(id: number, data: unknown): number[] {
  const writer = new BufferWriter();
  serialize(writer, [201, id]);
  serialize(writer, data);
  return Array.from(writer.buffer.buffer);
}

function encodeFailure(id: number, data: Record<string, unknown>): number[] {
  const writer = new BufferWriter();
  serialize(writer, [202, id]);
  serialize(writer, { name: "Error", stack: [], ...data });
  return Array.from(writer.buffer.buffer);
}

/**
 * updateMode：
 * - hold：updateSource 不回包，保持“更新中”；
 * - fail：updateSource 以 Host 归一化后的失败回包（restart 阶段的安装失败）。
 * snapshot 的设备状态随场景变化：向导场景先是需要升级，侧栏场景是升级失败后的“连接失败”。
 */
function createPump(scenario: Scenario) {
  let consumed = 0;
  let updateMode: "hold" | "fail" = "hold";
  const heldUpdates: Array<{ index: number; id: number }> = [];
  const updates: unknown[] = [];
  // 向导场景：发起连接前设备没有状态（卡片提供“连接”），连接返回需要升级后才进入 needs-upgrade。
  let connected = scenario === "sidebar";
  const snapshot = () =>
    sourceServerManagementSnapshotSchema.parse({
      generation: 2,
      servers: [{ sourceServerId, displayName: marker, preferredProfileId: profileId }],
      profiles: [{ profileId, sourceServerId, transport: "wsl", target, createdAt: 1 }],
      states: !connected
        ? []
        : [
            scenario === "sidebar"
              ? {
                  profileId,
                  sourceServerId,
                  state: "failed",
                  error: failureMessage,
                  errorCode: "remote-install-failed",
                  retryable: true,
                  updatedAt: 1,
                }
              : {
                  profileId,
                  sourceServerId,
                  state: "needs-upgrade",
                  upgradeTarget: "server",
                  updateAvailability: "required",
                  currentVersion: "4.0.0",
                  availableVersion: "4.1.2",
                  minimumVersion: "4.1.2",
                  updatedAt: 1,
                },
          ],
      workspaceHistory: [],
      failedPathCount: 0,
      abandonedPathCount: 0,
      migrationCounts: [],
    });
  const directory = {
    hosts: [
      {
        id: hostId,
        membershipId: "ruf-membership",
        kind: "wsl",
        target,
        position: 0,
        connectionStatus: "offline",
        lastConnectionStatus: "failed",
        lastConnectionError: failureMessage,
        errorCode: "remote-install-failed",
      },
    ],
    entries: [
      {
        id: "ruf-entry",
        hostId,
        projectId: "ruf-project",
        name: "ruf-project",
        roots: [{ rootPath: projectPath, position: 0, isPrimary: true }],
        legacyWorkspace: null,
        lastSyncedAt: 1,
      },
    ],
  };
  const respond = (index: number, response: number[]) =>
    browser.execute((i, r) => window.__rufRpcFixture!.respond(i, r), index, response);
  const pump = async () => {
    if (!connected) {
      connected =
        (await browser.electron.execute(() => globalThis.__rufMainFixture?.targets.length ?? 0)) >
        0;
    }
    const requests = await browser.execute(() => window.__rufRpcFixture!.requests);
    while (consumed < requests.length) {
      const index = consumed++;
      const reader = new BufferReader(VSBuffer.wrap(Uint8Array.from(requests[index]!)));
      const header = deserialize(reader) as [number, number, string, string];
      const args = deserialize(reader) as unknown[];
      const [, id, channel, method] = header;
      if (channel === ServiceChannels.RemoteProjects) {
        await respond(index, encodeSuccess(id, directory));
      } else if (method === "updateSource") {
        updates.push(args[0]);
        heldUpdates.push({ index, id });
      } else {
        await respond(
          index,
          encodeSuccess(id, method === "getRecentOperationLogs" ? operationLogs : snapshot()),
        );
      }
    }
    if (updateMode === "fail") {
      for (const held of heldUpdates.splice(0)) {
        await respond(
          held.index,
          encodeFailure(held.id, {
            message: failureMessage,
            code: "remote-install-failed",
            retryable: true,
          }),
        );
      }
    }
  };
  return {
    pump,
    updates,
    failUpdates() {
      updateMode = "fail";
    },
  };
}

interface WizardView {
  open: boolean;
  errorStageIndex: number;
  errorText: string;
  logLines: number;
  logText: string;
}

async function readWizard(): Promise<WizardView> {
  return browser.execute(() => {
    const dialog = document.querySelector<HTMLElement>('[data-testid="ssh-dialog"]');
    const stages = Array.from(
      dialog?.querySelectorAll<HTMLElement>('[data-testid="remote-connection-stages"] > li') ?? [],
    );
    const error = dialog?.querySelector<HTMLElement>('[data-testid="ssh-error"]');
    const log = dialog?.querySelector<HTMLElement>('[data-testid="remote-connection-log"]');
    return {
      open: Boolean(dialog && dialog.getClientRects().length > 0),
      errorStageIndex: error ? stages.findIndex((stage) => stage.contains(error)) : -1,
      errorText: error?.innerText.trim() ?? "",
      // 空日志时只有一行“等待连接日志输出”占位，不计入日志行。
      logLines: log
        ? Array.from(log.querySelectorAll<HTMLElement>(":scope > div")).filter((line) =>
            /^\d{1,2}:\d{2}:\d{2}/u.test(line.innerText.trim()),
          ).length
        : 0,
      logText: log?.innerText ?? "",
    };
  });
}

async function waitWithPump<T>(
  pump: () => Promise<void>,
  read: () => Promise<T>,
  predicate: (value: T) => boolean,
  description: string,
  timeout = 30_000,
): Promise<T> {
  let last: T | undefined;
  await browser.waitUntil(
    async () => {
      await pump();
      last = await read();
      return predicate(last);
    },
    {
      timeout,
      interval: 300,
      timeoutMsg: `${marker}: ${description}；最后状态 ${JSON.stringify(last)}`,
    },
  );
  return last!;
}

async function connectFixtureDevice(pump: () => Promise<void>) {
  await clickTestIdByDom(TID_TASK_SETTINGS_BUTTON);
  await clickTestIdByDom(testId(TID_SETTINGS_SECTION_NAV, "remoteDevices"));
  await waitWithPump(
    pump,
    () =>
      browser.execute((marker) => {
        const card = Array.from(document.querySelectorAll("[data-source-server-card]")).find(
          (item) => item.textContent?.includes(marker),
        );
        const button = Array.from(card?.querySelectorAll<HTMLButtonElement>("button") ?? []).find(
          (item) => /^(连接|Connect)$/u.test(item.innerText.trim()) && !item.disabled,
        );
        button?.click();
        return Boolean(button);
      }, marker),
    Boolean,
    "夹具设备的连接入口未出现",
  );
}

async function saveArtifact(name: string, facts: unknown) {
  const artifacts = resolve(process.env.ZCODE_E2E_ARTIFACT_DIR ?? ".e2e-artifacts/ruf");
  await mkdir(artifacts, { recursive: true });
  await browser.saveScreenshot(resolve(artifacts, `${name}.png`));
  await writeFile(resolve(artifacts, `${name}.json`), JSON.stringify(facts, null, 2));
}

describe(`${marker}: 远端升级失败后的向导展示`, () => {
  let originalUserAgent = "";
  before(async () => {
    originalUserAgent = await browser.execute(() => navigator.userAgent);
    // 使用 Windows UI 门禁与合成 WSL 输入，macOS 也能覆盖真实表单；不冒充原生 WSL 安装。
    await browser.electron.execute((electron, ua) => {
      const win = electron.BrowserWindow.getAllWindows().find((item) =>
        item.webContents.getURL().includes("/renderer/index.html"),
      );
      if (!win) throw new Error("Renderer window unavailable");
      win.webContents.setUserAgent(ua.replace(/\([^)]*\)/u, "(Windows NT 10.0; Win64; x64)"));
    }, originalUserAgent);
    await browser.refresh();
  });
  beforeEach(async () => {
    try {
      await waitForWorkspaceApp(DEFAULT_WORKSPACE, 45_000);
    } catch (error) {
      const login = await browser.execute(() =>
        Boolean(document.querySelector('[data-testid="login-use-api-key-button"]')),
      );
      if (!login) throw error;
      await loginWithApiKey();
      await waitForWorkspaceApp(DEFAULT_WORKSPACE, 45_000);
    }
    await pinE2ELocale("zh-CN");
  });
  afterEach(async () => {
    await browser.execute(() => window.__rufRpcFixture?.restore());
    await browser.electron.execute(() => globalThis.__rufMainFixture?.restore());
    await browser.refresh();
  });
  after(async () => {
    await browser.execute(() => window.__rufRpcFixture?.restore());
    await browser.electron.execute(() => globalThis.__rufMainFixture?.restore());
    await browser.electron.execute((electron, ua) => {
      const win = electron.BrowserWindow.getAllWindows().find((item) =>
        item.webContents.getURL().includes("/renderer/index.html"),
      );
      win?.webContents.setUserAgent(ua);
    }, originalUserAgent);
    await clearAppData();
  });

  it("RUF-02：更新进行中打开反馈，摘要为“正在更新远端服务”，不是上次连接的需要升级", async function () {
    this.timeout(120_000);
    await installFixture();
    const { pump, updates, failUpdates } = createPump("wizard");
    await connectFixtureDevice(pump);
    // 自动更新已发出且 Host 未回包：向导停在更新中。
    await waitWithPump(
      pump,
      async () => updates.length,
      (count) => count === 1,
      "自动更新未发出",
    );
    await waitWithPump(
      pump,
      () =>
        browser.execute(() =>
          Array.from(
            document.querySelectorAll<HTMLButtonElement>('[data-testid="ssh-error"] button'),
          ).some((button) => button.innerText.trim() === "反馈"),
        ),
      Boolean,
      "更新中的反馈入口未出现",
    );
    await browser.execute(() => {
      Array.from(document.querySelectorAll<HTMLButtonElement>('[data-testid="ssh-error"] button'))
        .find((button) => button.innerText.trim() === "反馈")
        ?.click();
    });
    const description = await waitWithPump(
      pump,
      () =>
        browser.execute(
          () =>
            Array.from(document.querySelectorAll<HTMLTextAreaElement>("textarea")).find(
              (area) => area.getClientRects().length > 0 && area.value.includes("报错摘要"),
            )?.value ?? "",
        ),
      Boolean,
      "反馈表单未预填连接诊断",
    );
    await saveArtifact("ruf-02-feedback-while-updating", { updates, description });
    const summary = description
      .split("报错摘要")[1]
      ?.split("\n")
      .find((line) => line.trim());
    expect(summary?.trim()).toBe("正在更新远端服务");
    expect(description).not.toContain("需要先升级");
    await browser.keys("Escape");
    failUpdates();
    await pump();
  });

  it("RUF-01：向导内自动更新失败，展示 Host 更新日志，错误挂在安装阶段", async function () {
    this.timeout(120_000);
    await installFixture();
    const { pump, updates, failUpdates } = createPump("wizard");
    failUpdates();
    await connectFixtureDevice(pump);
    const view = await waitWithPump(
      pump,
      readWizard,
      (state) => updates.length === 1 && state.errorText.includes("安装"),
      "更新失败后的错误面板未出现",
    );
    await saveArtifact("ruf-01-wizard-update-failed", { updates, view });
    expect(view.errorStageIndex).toBeGreaterThan(0);
    expect(view.logText).toContain(failureMessage);
    expect(view.logLines).toBeGreaterThanOrEqual(operationLogs.length);
  });

  it("RUF-03：升级失败后从侧栏项目重开向导，读取 Host 最近日志，错误不挂在建立通道", async function () {
    this.timeout(120_000);
    await installFixture();
    const { pump } = createPump("sidebar");
    // 侧栏目录读取发生在刷新前；触发一次目录重读，让夹具目录进入侧栏。
    await browser.execute(() => window.dispatchEvent(new Event("focus")));
    await browser.waitUntil(
      async () => {
        await pump();
        return browser.execute(
          (path) => document.body.innerText.includes(path.split("/").at(-1)!),
          projectPath,
        );
      },
      { timeout: 30_000, interval: 300, timeoutMsg: `${marker}: 侧栏没有显示夹具远程项目` },
    );
    await waitForProjectRow(projectPath);
    const connect = clickRemoteHostConnect(projectPath);
    await waitWithPump(pump, async () => true, Boolean, "pump");
    await connect;
    const view = await waitWithPump(
      pump,
      readWizard,
      (state) => state.open && Boolean(state.errorText),
      "侧栏重开的失败向导未出现",
    );
    // 给日志查询留出一次回包机会，再读取最终展示。
    const settled = await waitWithPump(
      pump,
      readWizard,
      (state) => state.logLines > 0,
      "重开向导没有展示 Host 最近日志",
      10_000,
    ).catch(async () => readWizard());
    await saveArtifact("ruf-03-sidebar-reopen", { view, settled });
    expect(settled.logText).toContain(failureMessage);
    expect(settled.errorStageIndex).toBeGreaterThan(0);
    expect(settled.errorText).not.toMatch(/检查网络/u);
  });
});
