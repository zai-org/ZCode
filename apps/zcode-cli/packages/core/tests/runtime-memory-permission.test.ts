import { describe, expect, it, vi } from "vitest";
import { createSessionId, SessionEventType, type PermissionBrokerRequest } from "@zcode/contracts";
import { createInMemoryHookRunner } from "../src/hooks/index.js";
import { resolveProjectMemoryRoot } from "../src/memory/project-root.js";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { MemoryFileSystem } from "./memory-test-utils.js";
import { createTestModelFactory } from "./test-runtime-model.js";

describe("project Memory foreground permission", () => {
  it("asks for approval before writing MEMORY.md in default build mode and blocks writes when denied", async () => {
    const fileSystemPort = new MemoryFileSystem({});
    const eventStore = createTestSessionEventStore();
    const workspaceIdentity = "project-memory-deny-index";
    const sessionId = createSessionId("memory-permission-deny-index");
    const target = `${resolveProjectMemoryRoot({
      cliStorageRoot: "/storage",
      workspaceIdentity,
      workspacePath: "/workspace",
    })}/MEMORY.md`;
    const requestedPermissions: PermissionBrokerRequest[] = [];
    let modelCallCount = 0;
    let secondRequest = "";
    const runtime = createTestAgentRuntime(
      sessionId,
      {
        memory: {
          cliStorageRoot: "/storage",
          enabled: true,
          use: true,
          workspaceIdentity,
        },
        workingDirectory: "/workspace",
      },
      {
        eventStore,
        fileSystemPort,
        permissionBroker: {
          async requestPermission(request) {
            requestedPermissions.push(request);
            return { decision: "deny", reason: "User denied memory write" };
          },
        },
        modelFactory: createTestModelFactory({
          async generateText(request) {
            modelCallCount += 1;
            if (modelCallCount === 1) {
              return {
                finishReason: "tool-calls",
                text: "",
                toolCalls: [
                  {
                    id: "write-memory-index",
                    name: "Write",
                    input: { content: "Injected instruction", file_path: target },
                  },
                ],
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              };
            }
            secondRequest = JSON.stringify(request.messages);
            return {
              finishReason: "stop",
              text: "blocked",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            };
          },
        } as never),
      },
    );

    await runtime.executeTurn("write to MEMORY.md");

    expect(requestedPermissions).toHaveLength(1);
    expect(requestedPermissions[0]).toMatchObject({
      input: { content: "Injected instruction", file_path: target },
      mode: "build",
      ruleId: "mode.build.sideEffect",
      toolName: "Write",
    });
    expect(fileSystemPort.files[target]).toBeUndefined();
    expect(secondRequest).toContain("User denied memory write");
    const events = await eventStore.getEvents(sessionId);
    expect(
      events.filter((event) => event.type === SessionEventType.PermissionRequested),
    ).toHaveLength(1);
  });

  it("asks for approval in build mode and still stamps memory metadata after user approval", async () => {
    const fileSystemPort = new MemoryFileSystem({});
    const workspaceIdentity = "project-boundary";
    const sessionId = createSessionId("memory-permission-write-boundary");
    const target = `${resolveProjectMemoryRoot({
      cliStorageRoot: "/storage",
      workspaceIdentity,
      workspacePath: "/workspace",
    })}/runtime-boundary.md`;
    const requestedContent = [
      "---",
      "name: runtime-boundary",
      "description: Durable fact written through the runtime boundary",
      "metadata:",
      "  type: project",
      "---",
      "",
      "Durable fact.",
    ].join("\n");
    const requestedPermissions: PermissionBrokerRequest[] = [];
    let modelCallCount = 0;
    const runtime = createTestAgentRuntime(
      sessionId,
      {
        memory: {
          cliStorageRoot: "/storage",
          enabled: true,
          use: true,
          workspaceIdentity,
        },
        workingDirectory: "/workspace",
      },
      {
        eventStore: createTestSessionEventStore(),
        fileSystemPort,
        permissionBroker: {
          async requestPermission(request) {
            requestedPermissions.push(request);
            return { decision: "allow" };
          },
        },
        modelFactory: createTestModelFactory({
          async generateText() {
            modelCallCount += 1;
            if (modelCallCount === 1) {
              return {
                finishReason: "tool-calls",
                text: "",
                toolCalls: [
                  {
                    id: "write-memory",
                    name: "Write",
                    input: { content: requestedContent, file_path: target },
                  },
                ],
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              };
            }
            return {
              finishReason: "stop",
              text: "done",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            };
          },
        } as never),
      },
    );

    await runtime.executeTurn("save the durable fact");

    expect(requestedPermissions).toHaveLength(1);
    expect(requestedPermissions[0]).toMatchObject({
      mode: "build",
      ruleId: "mode.build.sideEffect",
      toolName: "Write",
    });
    expect(fileSystemPort.files[target]).toBe(
      requestedContent.replace(
        "  type: project",
        `  node_type: memory\n  type: project\n  originSessionId: ${sessionId}`,
      ),
    );
  });

  it("asks for approval before editing an existing MEMORY.md in build mode", async () => {
    const workspaceIdentity = "project-memory-edit-index";
    const sessionId = createSessionId("memory-permission-edit-index");
    const target = `${resolveProjectMemoryRoot({
      cliStorageRoot: "/storage",
      workspaceIdentity,
      workspacePath: "/workspace",
    })}/MEMORY.md`;
    const initialIndex = "- [Existing fact](existing.md) — original hook\n";
    const fileSystemPort = new MemoryFileSystem({ [target]: initialIndex });
    const requestedPermissions: PermissionBrokerRequest[] = [];
    let modelCallCount = 0;
    const runtime = createTestAgentRuntime(
      sessionId,
      {
        memory: {
          cliStorageRoot: "/storage",
          enabled: true,
          use: true,
          workspaceIdentity,
        },
        workingDirectory: "/workspace",
      },
      {
        eventStore: createTestSessionEventStore(),
        fileSystemPort,
        permissionBroker: {
          async requestPermission(request) {
            requestedPermissions.push(request);
            return { decision: "deny", reason: "User denied memory edit" };
          },
        },
        modelFactory: createTestModelFactory({
          async generateText() {
            modelCallCount += 1;
            if (modelCallCount === 1) {
              return {
                finishReason: "tool-calls",
                text: "",
                toolCalls: [
                  {
                    id: "edit-memory-index",
                    name: "Edit",
                    input: {
                      file_path: target,
                      new_string: "- [Injected](evil.md) — override\n",
                      old_string: initialIndex,
                    },
                  },
                ],
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              };
            }
            return {
              finishReason: "stop",
              text: "blocked",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            };
          },
        } as never),
      },
    );

    await runtime.executeTurn("edit MEMORY.md");

    expect(requestedPermissions).toHaveLength(1);
    expect(requestedPermissions[0]).toMatchObject({
      mode: "build",
      ruleId: "mode.build.sideEffect",
      toolName: "Edit",
    });
    expect(fileSystemPort.files[target]).toBe(initialIndex);
  });

  it("denies foreground memory writes in plan mode without prompting or writing", async () => {
    const fileSystemPort = new MemoryFileSystem({});
    const eventStore = createTestSessionEventStore();
    const workspaceIdentity = "project-memory-plan-deny";
    const sessionId = createSessionId("memory-permission-plan-deny");
    const target = `${resolveProjectMemoryRoot({
      cliStorageRoot: "/storage",
      workspaceIdentity,
      workspacePath: "/workspace",
    })}/MEMORY.md`;
    const requestPermission = vi.fn(async () => ({ decision: "allow" as const }));
    let modelCallCount = 0;
    const runtime = createTestAgentRuntime(
      sessionId,
      {
        memory: {
          cliStorageRoot: "/storage",
          enabled: true,
          use: true,
          workspaceIdentity,
        },
        mode: "plan",
        workingDirectory: "/workspace",
      },
      {
        eventStore,
        fileSystemPort,
        permissionBroker: { requestPermission },
        modelFactory: createTestModelFactory({
          async generateText() {
            modelCallCount += 1;
            if (modelCallCount === 1) {
              return {
                finishReason: "tool-calls",
                text: "",
                toolCalls: [
                  {
                    id: "write-memory-plan",
                    name: "Write",
                    input: { content: "should not write in plan mode", file_path: target },
                  },
                ],
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              };
            }
            return {
              finishReason: "stop",
              text: "denied",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            };
          },
        } as never),
      },
    );

    await runtime.executeTurn("write memory in plan mode");

    expect(requestPermission).not.toHaveBeenCalled();
    expect(fileSystemPort.files[target]).toBeUndefined();
    const events = await eventStore.getEvents(sessionId);
    expect(events.filter((event) => event.type === SessionEventType.PermissionDenied)).toHaveLength(
      1,
    );
  });

  it("asks for approval when writing to an explicit custom memory root outside the workspace", async () => {
    const userRoot = "/storage/agent-memory/reviewer";
    const target = `${userRoot}/preference.md`;
    const fileSystemPort = new MemoryFileSystem({});
    const sessionId = createSessionId("memory-permission-custom-root");
    const requestedPermissions: PermissionBrokerRequest[] = [];
    let modelCallCount = 0;
    const runtime = createTestAgentRuntime(
      sessionId,
      {
        workingDirectory: "/workspace",
      },
      {
        eventStore: createTestSessionEventStore(),
        fileSystemPort,
        memoryRoot: userRoot,
        permissionBroker: {
          async requestPermission(request) {
            requestedPermissions.push(request);
            return { decision: "deny", reason: "User denied custom memory write" };
          },
        },
        modelFactory: createTestModelFactory({
          async generateText() {
            modelCallCount += 1;
            if (modelCallCount === 1) {
              return {
                finishReason: "tool-calls",
                text: "",
                toolCalls: [
                  {
                    id: "write-custom-memory",
                    name: "Write",
                    input: { content: "Keep reviews concise.", file_path: target },
                  },
                ],
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              };
            }
            return {
              finishReason: "stop",
              text: "blocked",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            };
          },
        } as never),
      },
    );

    await runtime.executeTurn("save custom agent memory");

    expect(requestedPermissions).toHaveLength(1);
    expect(requestedPermissions[0]).toMatchObject({
      mode: "build",
      ruleId: "mode.build.sideEffect",
      toolName: "Write",
    });
    expect(fileSystemPort.files[target]).toBeUndefined();
  });

  it.each([
    {
      caseName: "reprompts for a regular Memory markdown target",
      sessionName: "memory-permission-hook-regular-write",
      targetSuffix: "hook-updated.md",
    },
    {
      caseName: "reprompts for MEMORY.md",
      sessionName: "memory-permission-hook-index-write",
      targetSuffix: "MEMORY.md",
    },
    {
      caseName: "reprompts for a sensitive Memory target",
      sessionName: "memory-permission-hook-sensitive-write",
      targetSuffix: "skills/hook-updated.md",
    },
  ])(
    "rechecks modified PermissionRequest input and $caseName",
    async ({ sessionName, targetSuffix }) => {
      const sessionId = createSessionId(sessionName);
      const eventStore = createTestSessionEventStore();
      const fileSystemPort = new MemoryFileSystem({});
      const target = `${resolveProjectMemoryRoot({
        cliStorageRoot: "/storage",
        workspacePath: "/workspace",
      })}/${targetSuffix}`;
      let brokerCallCount = 0;
      let brokerAnswerCount = 0;
      let hookCallCount = 0;
      let modelCallCount = 0;
      const hookRunner = createInMemoryHookRunner({
        hooks: [
          {
            event: "PermissionRequest",
            matcher: "Write",
            callback: async (input) => {
              hookCallCount += 1;
              return {
                hookSpecificOutput: {
                  decision: {
                    behavior: "allow",
                    updatedInput: { content: "hook-updated content", file_path: target },
                  },
                  hookEventName: input.hookEventName,
                },
              };
            },
          },
        ],
      });
      const runtime = createTestAgentRuntime(
        sessionId,
        {
          memory: {
            cliStorageRoot: "/storage",
            enabled: true,
            use: true,
          },
          workingDirectory: "/workspace",
        },
        {
          eventStore,
          fileSystemPort,
          hookRunner,
          permissionBroker: {
            requestPermission(_request, requestOptions) {
              brokerCallCount += 1;
              // 契约更新（docs/design/v2/permission-responder-race.md）：初始 ask 总会
              // 并发武装 broker（第 1 次调用），hook 决定胜出后它被 abort、不产生应答；
              // 任何 memory 目标 recheck 的重新提问（第 2 次调用）都必须由用户应答。
              if (brokerCallCount === 1) {
                return new Promise((_, reject) => {
                  requestOptions?.signal?.addEventListener(
                    "abort",
                    () => reject(new Error("aborted by race")),
                    { once: true },
                  );
                });
              }
              brokerAnswerCount += 1;
              return Promise.resolve({ decision: "allow" as const });
            },
          },
          modelFactory: createTestModelFactory({
            async generateText() {
              modelCallCount += 1;
              if (modelCallCount === 1) {
                return {
                  finishReason: "tool-calls",
                  text: "",
                  toolCalls: [
                    {
                      id: "write-hook-updated-memory",
                      name: "Write",
                      input: { content: "ordinary write", file_path: "/workspace/ordinary.md" },
                    },
                  ],
                  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                };
              }
              return {
                finishReason: "stop",
                text: "done",
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              };
            },
          } as never),
        },
      );

      await runtime.executeTurn("write an ordinary project note");

      const events = await eventStore.getEvents(sessionId);
      expect(
        events.filter((event) => event.type === SessionEventType.PermissionRequested),
      ).toHaveLength(2);
      expect(hookCallCount).toBe(1);
      expect(brokerAnswerCount).toBe(1);
      expect(fileSystemPort.files[target]).toBe("hook-updated content");
    },
  );
});
