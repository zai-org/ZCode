import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  TID_MCP_FORM_ISOLATION_SWITCH,
  TID_MCP_FORM_SAVE_BUTTON,
  TID_MCP_SERVER_ROW,
  TID_SETTINGS_PAGE,
  TID_SETTINGS_SECTION_NAV,
  TID_TASK_SETTINGS_BUTTON,
  testId,
} from "@zcode/shared/test-ids";
import {
  clearAppData,
  clickTestIdByDom,
  getE2EAppDataPaths,
  waitForTestIdByDom,
} from "#e2e/helpers/desktop-app";
import { prepareV4ConversationE2E } from "#e2e/helpers/v4-conversation";

// MCP-ISO-01（spec: docs/settings-mcp-list.md「同项目会话共用进程开关」）。
// 只覆盖设置页读写 config.json 的链路；Agent 侧 isolation=workspace 共用连接已有 CLI 测试覆盖。
// 不在本用例里起两个会话比对 fixture pid：需要两条完整的 provider 回放会话，成本远高于本需求的
// UI 缺口（表单丢字段），留给后续按需补充。
const CASE_TIMEOUT_MS = 180_000;
const SERVER_NAME = "e2e_isolation_workspace";
const E2E_PATHS = getE2EAppDataPaths();
// 与 mcp-dual-era-version-negotiation 相同：CLI 数据根是 storageRoot/cli。
const CLI_CONFIG_FILE = join(E2E_PATHS.storageRoot, "cli", "config.json");
const CASE_ROOT = join(E2E_PATHS.workspace, "mcp-isolation-toggle-e2e");
const WIRE_LOG = join(CASE_ROOT, "wire.ndjson");
const VERSION_SERVER_SCRIPT = resolve(
  process.cwd(),
  "test/e2e/fixtures/mcp/dual-era-version-server.mjs",
);

describe("MCP 设置页「同项目会话共用进程」开关 E2E", () => {
  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("MCP-ISO-01: 编辑保存保留 isolation=workspace，关掉后字段消失，再打开写回，新建默认关闭", async function () {
    this.timeout(CASE_TIMEOUT_MS);
    await browser.waitUntil(
      async () => {
        const onboarding = await browser.$('[data-testid="onboarding-page"]');
        if (await onboarding.isExisting()) await browser.keys("Escape");
        return browser.execute(
          (id) => Boolean(document.querySelector(`[data-testid="${id}"]`)),
          TID_TASK_SETTINGS_BUTTON,
        );
      },
      { timeout: 30_000, timeoutMsg: "首次使用引导关闭后未进入工作区" },
    );
    await prepareV4ConversationE2E({ skipProvider: true });
    await writeIsolationFixture();
    await openMcpSettings();
    const rowTestId = testId(TID_MCP_SERVER_ROW, SERVER_NAME);
    await waitForTestIdByDom(rowTestId, { timeout: 30_000 });

    // (a) 编辑后不改直接保存：isolation 仍为 workspace。
    await clickTestIdByDom(rowTestId);
    await waitForTestIdByDom(TID_MCP_FORM_ISOLATION_SWITCH);
    expect(await readSwitchState()).toBe("checked");
    await saveAndWaitFormClosed();
    expect((await readServerConfig()).isolation).toBe("workspace");

    // (b) 开关显示为开；关掉保存后 isolation 字段消失（等价默认 session）。
    await clickTestIdByDom(rowTestId);
    await waitForTestIdByDom(TID_MCP_FORM_ISOLATION_SWITCH);
    expect(await readSwitchState()).toBe("checked");
    await clickTestIdByDom(TID_MCP_FORM_ISOLATION_SWITCH);
    await browser.waitUntil(async () => (await readSwitchState()) === "unchecked", {
      timeout: 5_000,
      timeoutMsg: "点击后开关没有变为关闭",
    });
    await saveAndWaitFormClosed();
    await browser.waitUntil(async () => !("isolation" in (await readServerConfig())), {
      timeout: 10_000,
      timeoutMsg: "关掉开关保存后 config.json 仍有 isolation",
    });
    // 其余字段不能被表单链路吞掉。
    expect(await readServerConfig()).toMatchObject({
      command: process.execPath,
      args: [VERSION_SERVER_SCRIPT],
      timeoutMs: 30_000,
    });

    // (c) 再次打开开关保存：写回 isolation=workspace。
    await clickTestIdByDom(rowTestId);
    await waitForTestIdByDom(TID_MCP_FORM_ISOLATION_SWITCH);
    expect(await readSwitchState()).toBe("unchecked");
    await clickTestIdByDom(TID_MCP_FORM_ISOLATION_SWITCH);
    await browser.waitUntil(async () => (await readSwitchState()) === "checked", {
      timeout: 5_000,
      timeoutMsg: "点击后开关没有变为打开",
    });
    await saveAndWaitFormClosed();
    await browser.waitUntil(async () => (await readServerConfig()).isolation === "workspace", {
      timeout: 10_000,
      timeoutMsg: "打开开关保存后 config.json 没有写入 isolation=workspace",
    });

    // 新建表单默认关闭。
    await browser.execute(() => {
      document
        .querySelector<HTMLElement>('[data-settings-create-action="settings.mcp.create.open"]')
        ?.click();
    });
    await waitForTestIdByDom(TID_MCP_FORM_ISOLATION_SWITCH);
    expect(await readSwitchState()).toBe("unchecked");
  });
});

async function writeIsolationFixture(): Promise<void> {
  await mkdir(CASE_ROOT, { recursive: true });
  await mkdir(dirname(CLI_CONFIG_FILE), { recursive: true });
  const config = await readJsonRecord(CLI_CONFIG_FILE);
  const mcp = asRecord(config.mcp);
  mcp.servers = {
    ...asRecord(mcp.servers),
    [SERVER_NAME]: {
      type: "stdio",
      command: process.execPath,
      args: [VERSION_SERVER_SCRIPT],
      env: {
        E2E_MCP_VERSION_MODE: "modern",
        E2E_MCP_VERSION_WIRE_LOG: WIRE_LOG,
      },
      isolation: "workspace",
      timeoutMs: 30_000,
    },
  };
  await writeFile(CLI_CONFIG_FILE, `${JSON.stringify({ ...config, mcp }, null, 2)}\n`, "utf8");
}

async function openMcpSettings(): Promise<void> {
  await clickTestIdByDom(TID_TASK_SETTINGS_BUTTON, {
    timeout: 15_000,
    timeoutMsg: "没有找到设置入口按钮",
  });
  await waitForTestIdByDom(TID_SETTINGS_PAGE, {
    timeout: 15_000,
    timeoutMsg: "设置页没有渲染",
  });
  await clickTestIdByDom(testId(TID_SETTINGS_SECTION_NAV, "mcp"), {
    timeout: 15_000,
    timeoutMsg: "设置页没有出现 MCP 分区入口",
  });
}

async function readSwitchState(): Promise<string | null> {
  return browser.execute(
    (id) => document.querySelector(`[data-testid="${id}"]`)?.getAttribute("data-state") ?? null,
    TID_MCP_FORM_ISOLATION_SWITCH,
  );
}

// handleSave 在写配置完成后才关闭表单，表单消失即可作为保存完成的信号。
async function saveAndWaitFormClosed(): Promise<void> {
  await clickTestIdByDom(TID_MCP_FORM_SAVE_BUTTON);
  await browser.waitUntil(
    async () =>
      !(await browser.execute(
        (id) => Boolean(document.querySelector(`[data-testid="${id}"]`)),
        TID_MCP_FORM_ISOLATION_SWITCH,
      )),
    { timeout: 15_000, timeoutMsg: "点击保存后 MCP 表单没有关闭" },
  );
}

async function readServerConfig(): Promise<Record<string, unknown>> {
  const config = await readJsonRecord(CLI_CONFIG_FILE);
  return asRecord(asRecord(asRecord(config.mcp).servers)[SERVER_NAME]);
}

async function readJsonRecord(path: string): Promise<Record<string, unknown>> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as unknown;
    return asRecord(parsed);
  } catch {
    return {};
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
