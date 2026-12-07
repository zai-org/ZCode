import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginActivationPort, PluginDiscoveryContext } from "@zcode/contracts";

const mocks = vi.hoisted(() => ({
  config: vi.fn(),
  overview: vi.fn(),
  resolved: vi.fn(),
  install: vi.fn(),
  enable: vi.fn(),
  update: vi.fn(),
  confirm: vi.fn(),
}));
vi.mock("@zcode/adapters/config", () => ({
  createConfig: mocks.config,
  resolvePath: (path: string) => path,
}));
vi.mock("../src/plugins.js", () => ({
  getZCodePluginsOverview: mocks.overview,
  resolveZCodePlugins: mocks.resolved,
  installZCodeMarketplacePlugin: mocks.install,
  setZCodePluginEnabled: mocks.enable,
  updateZCodePluginMarketplace: mocks.update,
}));
vi.mock("../src/zcode-protocol/plugin-install-interaction.js", () => ({
  confirmPluginInstall: mocks.confirm,
}));
import { createProtocolPluginDiscoveryPort } from "../src/zcode-protocol/plugin-discovery-port.js";
import type { ZCodeProtocolAgentServerContext } from "../src/zcode-protocol/server-types.js";

const pluginId = "mail@zcode-plugins-official";
const workspace = {
  workspacePath: "/workspace",
  workspaceIdentity: "ssh://test/workspace",
  remoteSessionId: "remote-session",
};
const context: PluginDiscoveryContext = {
  sessionId: "session",
  turnId: "turn",
  toolCallId: "tool",
  traceId: "trace",
  signal: new AbortController().signal,
};
const listing = {
  id: pluginId,
  name: "mail",
  installed: false,
  description: "Read email",
};
function loaded(enabled = true) {
  return {
    id: pluginId,
    name: "mail",
    enabled,
    marketplace: "zcode-plugins-official",
    rootPath: "/plugins/mail",
    components: [],
    mcpServerNames: [],
  };
}
function port(activationPort?: PluginActivationPort) {
  return createProtocolPluginDiscoveryPort(
    { deps: {} } as ZCodeProtocolAgentServerContext,
    workspace,
    context.sessionId,
    activationPort,
  );
}

describe("official plugin discovery protocol adapter", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.config.mockReturnValue({
      config: { storage: { dir: "/tmp/plugin-discovery-adapter-test" } },
      sources: { plugins: { enabled: {} } },
    });
    mocks.overview.mockReturnValue({
      availablePlugins: [listing],
      restorableBuiltins: [],
      marketplaces: [{ id: "zcode-plugins-official", lastUpdated: new Date().toISOString() }],
    });
    mocks.resolved.mockReturnValue({ plugins: [] });
    mocks.update.mockResolvedValue({ diagnostics: [] });
    mocks.confirm.mockResolvedValue(true);
    mocks.install.mockImplementation(async () => {
      mocks.resolved.mockReturnValue({ plugins: [loaded()] });
      return { diagnostics: [], installedPlugins: [{ id: pluginId }] };
    });
  });

  it("bounds catalog translations before handing a candidate to the install interaction", async () => {
    const translations = Object.fromEntries([
      ...Array.from({ length: 5_000 }, (_, index) => [`x-${index}`, "x".repeat(4_000)]),
      ["en-US", "Mail"],
      ["zh-CN", "邮件"],
      ["ja-JP", "メール"],
      ["ru-RU", "Почта"],
      ["ko-KR", "메일"],
    ]);
    mocks.overview.mockReturnValue({
      availablePlugins: [
        { ...listing, listing: { displayNameI18n: translations, descriptionI18n: translations } },
      ],
      restorableBuiltins: [],
      marketplaces: [{ id: "zcode-plugins-official", lastUpdated: new Date().toISOString() }],
    });
    mocks.confirm.mockResolvedValue(false);
    expect(await port().suggest({ pluginId, reason: "Read mail" }, context)).toMatchObject({
      status: "skipped",
    });
    const candidate = mocks.confirm.mock.calls[0]?.[1];
    for (const map of [candidate.displayNameI18n, candidate.descriptionI18n]) {
      expect(Object.keys(map).length).toBeLessThanOrEqual(16);
      expect(Buffer.byteLength(JSON.stringify(map))).toBeLessThanOrEqual(24 * 1_024);
      expect(map["en-US"]).toBe("Mail");
      expect(map["zh-CN"]).toBe("邮件");
    }
  });

  it("routes a suppressed builtin through the existing trusted install/restore facade", async () => {
    mocks.overview.mockReturnValue({
      availablePlugins: [],
      restorableBuiltins: [listing],
      marketplaces: [],
    });
    const result = await port().suggest({ pluginId, reason: "Read mail" }, context);
    expect(result).toMatchObject({ status: "installed", activation: "refreshRequired" });
    expect(mocks.confirm.mock.calls[0]?.[1]).toMatchObject({ action: "install", scope: "workspace" });
    expect(mocks.install).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        pluginName: "mail",
        marketplace: "zcode-plugins-official",
        scope: "user",
        workingDirectory: workspace.workspacePath,
        abortSignal: context.signal,
      }),
    );
  });

  it.each(["workspace", "user"])("enables a plugin disabled by %s in this workspace without reinstalling", async (source) => {
    const config = mocks.config();
    config.sources.plugins.enabled[pluginId] = source;
    mocks.resolved.mockReturnValue({ plugins: [loaded(false)] });
    mocks.enable.mockImplementation(async () => {
      mocks.resolved.mockReturnValue({ plugins: [loaded()] });
    });
    const result = await port().suggest({ pluginId, reason: "Read mail" }, context);
    expect(result).toMatchObject({ status: "enabled", activation: "refreshRequired" });
    expect(mocks.confirm.mock.calls[0]?.[1]).toMatchObject({
      action: "enable",
      scope: "workspace",
    });
    expect(mocks.enable).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ plugin: pluginId, enabled: true, scope: "workspace" }),
    );
    expect(mocks.install).not.toHaveBeenCalled();
  });

  it.each(["workspace", "user"])("installs and enables only this workspace when disabled by %s", async (source) => {
    mocks.config().sources.plugins.enabled[pluginId] = source;
    mocks.install.mockImplementation(async () => {
      mocks.resolved.mockReturnValue({ plugins: [loaded(false)] });
      return { diagnostics: [], installedPlugins: [{ id: pluginId }] };
    });
    mocks.enable.mockImplementation(async () => {
      mocks.resolved.mockReturnValue({ plugins: [loaded()] });
    });
    const activate = vi.fn(async () => "refreshRequired" as const);
    expect(await port({ activate }).suggest({ pluginId, reason: "Read mail" }, context))
      .toMatchObject({ status: "installed", activation: "refreshRequired" });
    expect(mocks.confirm.mock.calls[0]?.[1]).toMatchObject({ action: "install", scope: "workspace" });
    expect(mocks.enable).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      plugin: pluginId, enabled: true, scope: "workspace", workingDirectory: workspace.workspacePath,
    }));
    expect(mocks.enable.mock.calls[0]?.[0].pluginStorageLock)
      .toBe(mocks.install.mock.calls[0]?.[0].pluginStorageLock);
    expect(activate).toHaveBeenCalledTimes(1);
  });

  it("keeps a skipped installation free of install, enable and reload side effects", async () => {
    mocks.confirm.mockResolvedValue(false);
    const activate = vi.fn(async () => "refreshRequired" as const);
    expect(await port({ activate }).suggest({ pluginId, reason: "Read mail" }, context))
      .toMatchObject({ status: "skipped" });
    expect(mocks.install).not.toHaveBeenCalled();
    expect(mocks.enable).not.toHaveBeenCalled();
    expect(activate).not.toHaveBeenCalled();
  });

  it("does not widen a legacy user installation confirmation to workspace enable", async () => {
    mocks.confirm.mockImplementation(async (_server, candidate) => {
      candidate.scope = "user";
      return true;
    });
    expect(await port().suggest({ pluginId, reason: "Read mail" }, context))
      .toMatchObject({ status: "unavailable" });
    expect(mocks.install).not.toHaveBeenCalled();
    expect(mocks.enable).not.toHaveBeenCalled();
  });

  it("reports a partial install if workspace enable fails and retries only the enable", async () => {
    mocks.install.mockImplementation(async () => {
      mocks.resolved.mockReturnValue({ plugins: [loaded(false)] });
      return { diagnostics: [], installedPlugins: [{ id: pluginId }] };
    });
    mocks.enable.mockRejectedValueOnce(new Error("Workspace configuration is read-only"));
    const activate = vi.fn(async () => "refreshRequired" as const);
    const discovery = port({ activate });
    const failed = await discovery.suggest({ pluginId, reason: "Read mail" }, context);
    expect(failed.status).toBe("failed");
    expect(failed.message).toMatch(/installed.*enable/i);
    expect(activate).not.toHaveBeenCalled();
    mocks.enable.mockImplementation(async () => mocks.resolved.mockReturnValue({ plugins: [loaded()] }));
    expect(await discovery.suggest({ pluginId, reason: "Read mail" }, { ...context, toolCallId: "retry" }))
      .toMatchObject({ status: "enabled", activation: "refreshRequired" });
    expect(mocks.install).toHaveBeenCalledTimes(1);
    expect(activate).toHaveBeenCalledTimes(1);
  });

  it("does not activate missing required configuration and preserves the default refreshRequired", async () => {
    mocks.resolved.mockReturnValue({
      plugins: [{ ...loaded(), userConfig: { token: { required: true } } }],
    });
    const activate = vi.fn(async () => "ready" as const);
    expect(await port().suggest({ pluginId, reason: "Read mail" }, context)).toMatchObject({
      status: "alreadyAvailable",
      activation: "needsConfiguration",
    });
    expect(
      await port({ activate }).suggest({ pluginId, reason: "Read mail" }, context),
    ).toMatchObject({
      status: "alreadyAvailable",
      activation: "needsConfiguration",
    });
    expect(activate).not.toHaveBeenCalled();
  });

  it("requests reload after a real install even when configuration is still required", async () => {
    mocks.install.mockImplementation(async () => {
      mocks.resolved.mockReturnValue({
        plugins: [{ ...loaded(), userConfig: { token: { required: true } } }],
      });
      return { diagnostics: [], installedPlugins: [{ id: pluginId }] };
    });
    const activate = vi.fn(async () => "refreshRequired" as const);
    expect(await port({ activate }).suggest({ pluginId, reason: "mail" }, context)).toMatchObject({
      status: "installed",
      activation: "needsConfiguration",
    });
    expect(activate).toHaveBeenCalledTimes(1);
  });
  it("passes the complete workspace identity to an injected activation port", async () => {
    const activate = vi.fn(async () => "ready" as const);
    expect(
      await port({ activate }).suggest({ pluginId, reason: "Read mail" }, context),
    ).toMatchObject({ status: "installed", activation: "ready" });
    expect(activate).toHaveBeenCalledExactlyOnceWith(
      { sessionId: context.sessionId, pluginId, ...workspace },
      context,
    );
  });
});
