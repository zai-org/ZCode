import { describe, expect, it, vi } from "vitest";
import { mcpUiInstances } from "../src/zcode-protocol/mcp-ui/instances.js";
import { openMcpUiInstance } from "../src/zcode-protocol/mcp-ui/protocol.js";
import { SessionLifecycleController } from "../src/session-lifecycle/index.js";
const binding = {
  workspace: "w",
  sessionId: "s",
  pluginId: "p",
  serverName: "m",
  scopeId: "v",
  resourceUri: "ui://app",
  ownerWebContentsId: 1,
};
describe("MCP App connection readiness", () => {
  it.each(["ready", "session-closed", "session-replaced", "connection-replaced", "failed"])(
    "waits for startup and validates ownership before opening: %s",
    async (outcome) => {
      const source = { identity: "source", generation: 1 };
      let current: typeof source | null = null;
      const gate = Promise.withResolvers<typeof source | null>();
      const connecting = Promise.withResolvers<void>();
      const record = {
        app: {
          getMcpAppConnectionSnapshot: () => current,
          waitForMcpAppConnection: () => {
            connecting.resolve();
            return gate.promise;
          },
          onMcpAppConnectionInvalidated: () => () => {},
          unsubscribeMcpResourcesForUi: async () => {},
        },
      };
      const sessions = new Map([[binding.sessionId, record]]);
      const sessionLifecycle = new SessionLifecycleController({
        exists: async (id) => sessions.has(id),
        hasRuntime: (id) => sessions.has(id),
        activate: async () => {},
        assertCanStop: () => {},
        release: async () => {},
      });
      const context = { sessions, sessionLifecycle } as unknown as Parameters<
        typeof openMcpUiInstance
      >[0];
      const params = {
        ...binding,
        workspace: { workspacePath: binding.workspace, workspaceKey: binding.workspace },
      };
      const settled = vi.fn();
      const opening = openMcpUiInstance(context, params);
      void opening.then(settled, settled);
      await connecting.promise;
      expect(settled).not.toHaveBeenCalled();
      current = source;
      if (outcome === "session-closed") sessions.clear();
      if (outcome === "session-replaced") sessions.set(binding.sessionId, { ...record });
      if (outcome === "connection-replaced") current = { ...source, generation: 2 };
      if (outcome === "failed") current = null;
      gate.resolve(outcome === "failed" ? null : source);
      if (outcome === "ready") {
        const lease = await opening;
        expect(mcpUiInstances.validate(lease, params, source).lease).toEqual(lease);
        mcpUiInstances.close(lease);
      } else {
        await expect(opening).rejects.toThrow();
      }
    },
  );

  it.each(["cold", "already-starting", "failed", "missing"])(
    "shares session readiness before opening concurrent pages: %s",
    async (outcome) => {
      const source = { identity: "resumed-source", generation: 1 };
      const gate = Promise.withResolvers<void>();
      const activating = Promise.withResolvers<void>();
      const record = {
        app: {
          getMcpAppConnectionSnapshot: () => source,
          waitForMcpAppConnection: vi.fn(async () => source),
          onMcpAppConnectionInvalidated: () => () => {},
          unsubscribeMcpResourcesForUi: async () => {},
        },
      };
      const sessions = new Map<string, typeof record>();
      const activate = vi.fn(async () => {
        activating.resolve();
        await gate.promise;
        sessions.set(binding.sessionId, record);
      });
      const sessionLifecycle = new SessionLifecycleController({
        exists: async () => outcome !== "missing",
        hasRuntime: (id) => sessions.has(id),
        activate,
        assertCanStop: () => {},
        release: async () => {
          sessions.clear();
        },
      });
      const context = { sessions, sessionLifecycle } as unknown as Parameters<
        typeof openMcpUiInstance
      >[0];
      const params = {
        ...binding,
        workspace: { workspacePath: binding.workspace, workspaceKey: binding.workspace },
      };
      const restoring =
        outcome === "already-starting"
          ? sessionLifecycle.ensureReady(binding.sessionId)
          : undefined;
      const settled = vi.fn();
      const openings = [openMcpUiInstance(context, params), openMcpUiInstance(context, params)];
      for (const opening of openings) void opening.then(settled, settled);
      if (outcome === "missing") {
        for (const opening of openings) await expect(opening).rejects.toThrow("Session not found");
        expect(activate).not.toHaveBeenCalled();
        return;
      }
      await activating.promise;
      expect(settled).not.toHaveBeenCalled();
      expect(record.app.waitForMcpAppConnection).not.toHaveBeenCalled();
      if (outcome === "failed") {
        gate.reject(new Error("fixture session restore failed"));
        for (const opening of openings)
          await expect(opening).rejects.toThrow("fixture session restore failed");
        expect(record.app.waitForMcpAppConnection).not.toHaveBeenCalled();
        expect((await sessionLifecycle.getState(binding.sessionId)).state).toBe("unloaded");
      } else {
        gate.resolve();
        const [first, second] = await Promise.all(openings);
        await restoring;
        expect(first).toEqual(second);
        expect(mcpUiInstances.validate(first!, params, source).lease).toEqual(first);
        mcpUiInstances.close(first!);
      }
      expect(activate).toHaveBeenCalledTimes(1);
    },
  );
});
