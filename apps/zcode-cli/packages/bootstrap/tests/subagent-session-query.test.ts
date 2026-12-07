import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createSessionId,
  EventReducer,
  SessionEventType,
  STREAM_RECOVERY_DISCARDED_ERROR_NAME,
  STREAM_RECOVERY_DISCARDED_FINISH,
  type MessageWithParts,
  type SessionEvent,
  type SessionInfo,
  type SessionProjection,
  type ToolPart,
} from "@zcode/contracts";
import type { SubagentRunMetadata } from "@zcode/core";
import { createSubagentObservation } from "../src/app/subagent-observation.js";
import { ProductProjection } from "../src/zcode-protocol-v4/product-projection.js";
import { listSessionSubagents } from "../src/zcode-protocol/server-operations.js";
import {
  collectSubagentParentMessageIds,
  loadPreviousRuntimeRunMetadata,
  paginateEndedSubagents,
  projectSessionSubagents,
} from "../src/zcode-protocol/subagent-session-query.js";

function session(id: string, taskType: SessionInfo["taskType"] = "subagent_child"): SessionInfo {
  return {
    id: id as SessionInfo["id"],
    projectID: "project" as SessionInfo["projectID"],
    taskType,
    slug: id,
    directory: "/workspace",
    title: id,
    version: "test",
    time: { created: 1, updated: 100 },
  };
}

function toolMessage(input: {
  childSessionId?: string;
  /** 结算写进 part.metadata 的结构化事实（与 Agent 工具结算一致）；不给时是只有回执文本的旧 part。 */
  facts?: { agentId: string; background?: true; outputFile: string };
  id: string;
  output?: Record<string, unknown> | string;
  runInBackground?: boolean;
  state?: "completed" | "error" | "running";
  tool?: string;
}): MessageWithParts {
  const state = input.state ?? "completed";
  const common = {
    input: {
      description: `Description ${input.id}`,
      subagent_type: "Explore",
      ...(input.runInBackground ? { run_in_background: true } : {}),
    },
    metadata: input.childSessionId ? { childSessionId: input.childSessionId } : {},
    time: state === "running" ? { start: 10 } : { start: 10, end: 20 },
  };
  const part: ToolPart = {
    id: `part-${input.id}` as ToolPart["id"],
    sessionID: "parent" as ToolPart["sessionID"],
    messageID: input.id as ToolPart["messageID"],
    type: "tool",
    callID: `call-${input.id}`,
    tool: input.tool ?? "Agent",
    ...(input.facts
      ? {
          metadata: {
            agentId: input.facts.agentId,
            childSessionId: createSessionId(`subagent_${input.facts.agentId}`),
            outputFile: input.facts.outputFile,
            ...(input.facts.background ? { background: true } : {}),
          },
        }
      : {}),
    state:
      state === "running"
        ? { ...common, status: "running" }
        : state === "error"
          ? { ...common, status: "error", error: "Provider failed" }
          : {
              ...common,
              status: "completed",
              output:
                typeof input.output === "string"
                  ? input.output
                  : JSON.stringify(input.output ?? { result: `Summary ${input.id}` }),
              title: `Description ${input.id}`,
            },
  };
  return {
    info: {
      id: input.id as never,
      sessionID: "parent" as never,
      role: "assistant",
      time: { created: 10, completed: 20 },
      parentID: "user" as never,
      modelID: "model" as never,
      providerID: "provider" as never,
      mode: "build",
      agent: "zcode",
      path: { cwd: "/workspace", root: "/workspace" },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    parts: [part],
  };
}

function projection(status: SessionProjection["status"]): SessionProjection {
  return {
    id: "child" as never,
    createdAt: new Date(1),
    updatedAt: new Date(2),
    mode: "build",
    status,
    turnCount: 1,
    totalTokenCount: 0,
    contextUsed: 0,
    contextWindow: 1,
    pendingPermissions: [],
    pendingSteerInputs: [],
    activeToolCalls: [],
    streamingToolLedger: [],
    backgroundTasks: [],
    targetCompletionVerifications: [],
    targetCompletionVerificationTimeline: [],
  };
}

function subagentEvent(
  type: typeof SessionEventType.SubagentSpawned | typeof SessionEventType.SubagentStopped,
  payload: Record<string, unknown>,
): SessionEvent {
  return {
    id: "event" as never,
    sessionId: "parent" as never,
    type,
    timestamp: new Date(15),
    traceId: "trace" as never,
    sequenceNumber: 1,
    payload,
  };
}

describe("subagent session query", () => {
  it("真实冷查询来源驱动无行 child 回退，与重新读取活动分支一致", async () => {
    const parent = session("parent", "interactive");
    const messages = [
      toolMessage({ id: "old", childSessionId: "old-child" }),
      toolMessage({ id: "new", childSessionId: "new-child" }),
    ];
    const store = {
      getSession: async (id: string) => (id === "parent" ? parent : session(id)),
      messages: async ({ sessionID }: { sessionID: string }) =>
        sessionID === "parent" ? messages : [{ ...toolMessage({ id: "child-result" }), parts: [] }],
    };
    const context = { deps: { sessionStore: store }, sessions: new Map() };
    const load = async () => {
      const result = await listSessionSubagents(
        context as never,
        { sessionId: "parent" },
        undefined,
        true,
      );
      return {
        ...result,
        ended: result.ended.items.flatMap((item) =>
          item.status === "lost" ? [] : [{ ...item, status: item.status }],
        ),
      };
    };
    const live = new ProductProjection("parent", "live");
    live.seedSubagents(await load());
    expect(live.getSnapshot().rows.window).toEqual([]);
    expect(live.getSnapshot().completedActivityCount).toBe(2);
    parent.revert = {
      messageID: "old" as never,
      targetMessageID: "new" as never,
      keptMessageIDs: ["old" as never],
      branchCutAfterMessageID: "new" as never,
      branchGeneration: 1,
    };
    live.applyEventAtomically(
      {
        id: "rewind" as never,
        sessionId: "parent" as never,
        traceId: "trace" as never,
        sequenceNumber: 1,
        timestamp: new Date(100),
        type: SessionEventType.RewindTriggered,
        payload: {
          rewindId: "rewind",
          strategy: "active_chain",
          scope: "conversation",
          targetMessageId: "new" as never,
          branchCutAfterMessageId: "new" as never,
          branchGeneration: 1,
          removedMessageIds: ["new"],
        },
      },
      () => true,
    );
    const cold = new ProductProjection("parent", "cold");
    cold.seedSubagents(await load());
    expect(live.getSnapshot().completedActivityCount).toBe(1);
    expect(live.getSnapshot().completedActivityCount).toBe(
      cold.getSnapshot().completedActivityCount,
    );
    expect(live.getSnapshot().subagents?.childSessionIds).toEqual(
      cold.getSnapshot().subagents?.childSessionIds,
    );
  });

  it("冷种子来源复用候选解析，保留同 child 的全部活动分支消息", () => {
    const parent = session("parent", "interactive");
    const messages = [
      toolMessage({ id: "old", childSessionId: "shared" }),
      toolMessage({ id: "new", childSessionId: "shared" }),
      toolMessage({ id: "other", childSessionId: "other" }),
    ];
    expect(collectSubagentParentMessageIds(parent, messages)).toEqual({
      shared: ["old", "new"],
      other: ["other"],
    });
    parent.revert = {
      messageID: "old" as never,
      targetMessageID: "new" as never,
      keptMessageIDs: ["old" as never],
      branchCutAfterMessageID: "other" as never,
      branchGeneration: 1,
    };
    expect(collectSubagentParentMessageIds(parent, messages)).toEqual({ shared: ["old"] });
  });

  it("projects Agent and legacy Task refs but omits non-persisted children", () => {
    const result = projectSessionSubagents({
      revision: 3,
      parentSession: session("parent", "interactive"),
      messages: [
        toolMessage({ childSessionId: "child-agent", id: "m1" }),
        toolMessage({ childSessionId: "child-task", id: "m2", tool: "Task" }),
        toolMessage({ childSessionId: "missing", id: "m3" }),
      ],
      childSessionsById: new Map([
        ["child-agent", session("child-agent")],
        ["child-task", session("child-task")],
      ]),
      childMessagesById: new Map(),
      childProjectionsById: new Map(),
    });

    expect(result.running).toEqual([]);
    expect(result.ended.map((item) => item.childSessionId)).toEqual(["child-task", "child-agent"]);
    expect(result.ended[0]).toMatchObject({
      status: "success",
      subagentType: "Explore",
      summary: "Summary m2",
    });
  });

  it("uses live child and background state without duplicating the persisted ref", () => {
    const parentProjection = projection("running");
    parentProjection.backgroundTasks = [
      {
        taskId: "agent-1",
        taskKind: "subagent",
        childSessionId: "child-1",
        blocked: true,
        status: "running",
        startedAt: new Date(10),
      },
    ];
    const result = projectSessionSubagents({
      revision: 4,
      parentSession: session("parent", "interactive"),
      messages: [toolMessage({ childSessionId: "child-1", id: "m1", state: "running" })],
      childSessionsById: new Map([["child-1", session("child-1")]]),
      childMessagesById: new Map(),
      childProjectionsById: new Map([["child-1", projection("waiting")]]),
      parentProjection,
    });

    expect(result.ended).toEqual([]);
    expect(result.running).toEqual([
      expect.objectContaining({ childSessionId: "child-1", status: "blocked" }),
    ]);
  });

  it("reports a live parked background child as running in the strict legacy query", () => {
    // 旧版子代理查询的 schema 是 strict：不认识的 status 值和字段都会让旧桌面拒收，所以 parked 只报 running。
    const parentProjection = projection("running");
    parentProjection.backgroundTasks = [
      {
        taskId: "agent-1",
        taskKind: "subagent",
        childSessionId: "child-1",
        parked: true,
        status: "running",
        startedAt: new Date(10),
      },
    ];
    const result = projectSessionSubagents({
      revision: 4,
      parentSession: session("parent", "interactive"),
      messages: [toolMessage({ childSessionId: "child-1", id: "m1" })],
      childSessionsById: new Map([["child-1", session("child-1")]]),
      childMessagesById: new Map(),
      childProjectionsById: new Map(),
      parentProjection,
    });

    expect(result.ended).toEqual([]);
    expect(result.running).toEqual([
      expect.objectContaining({ childSessionId: "child-1", status: "running" }),
    ]);
    expect(result.running[0]).not.toHaveProperty("parked");
  });

  it("uses live spawn events for foreground children before the Agent result is persisted", () => {
    const parentProjection = projection("running");
    parentProjection.backgroundTasks = [
      {
        taskId: "agent-live",
        taskKind: "subagent",
        childSessionId: "child-live",
        status: "running",
        startedAt: new Date(10),
      },
    ];
    const result = projectSessionSubagents({
      revision: 5,
      parentSession: session("parent", "interactive"),
      messages: [toolMessage({ id: "m1", state: "running" })],
      childSessionsById: new Map([["child-live", session("child-live")]]),
      childMessagesById: new Map(),
      childProjectionsById: new Map(),
      parentEvents: [
        subagentEvent(SessionEventType.SubagentSpawned, {
          agentId: "agent-live",
          agentType: "Explore",
          childSessionId: "child-live",
          parentToolCallId: "call-m1",
          description: "Live foreground Agent",
        }),
      ],
      parentProjection,
    });

    expect(result.running).toEqual([
      expect.objectContaining({ childSessionId: "child-live", status: "running" }),
    ]);
  });

  it("keeps a launched background child running when a partial projection omits its task", () => {
    const childSessionId = "sess_subagent_agent-keepalive";
    const result = projectSessionSubagents({
      revision: 6,
      parentSession: session("parent", "interactive"),
      messages: [
        toolMessage({
          childSessionId,
          id: "m1",
          output:
            "Async agent launched successfully.\nagentId: agent-keepalive\nThe agent is working in the background.",
          runInBackground: true,
        }),
      ],
      childSessionsById: new Map([[childSessionId, session(childSessionId)]]),
      childMessagesById: new Map([[childSessionId, []]]),
      childProjectionsById: new Map(),
    });

    expect(result.ended).toEqual([]);
    expect(result.running).toEqual([
      expect.objectContaining({ childSessionId, status: "running" }),
    ]);
  });

  // 修复回归：running 推断原来读原始输入的 run_in_background === true。Agent 总在后台运行后
  // 输入里没有这个字段，冷启动 seed 时运行中的后台子代理被判为已结束；现在读结构化的后台启动事实。
  it("keeps a launched background child running when its Agent input has no run_in_background", () => {
    const childSessionId = "sess_subagent_agent-no-flag";
    const result = projectSessionSubagents({
      revision: 6,
      parentSession: session("parent", "interactive"),
      messages: [
        toolMessage({
          facts: {
            agentId: "agent-no-flag",
            background: true,
            outputFile: "/workspace/.zcode/agents/agent-no-flag/output.txt",
          },
          id: "m1",
          output: { status: "async_launched", agentId: "agent-no-flag" },
        }),
      ],
      childSessionsById: new Map([[childSessionId, session(childSessionId)]]),
      childMessagesById: new Map([[childSessionId, []]]),
      childProjectionsById: new Map(),
    });

    expect(result.ended).toEqual([]);
    expect(result.running).toEqual([
      expect.objectContaining({ childSessionId, status: "running" }),
    ]);
  });

  // 修复回归（2026-11-19，07-subagent.md「SendMessage 当前范围」）：SendMessage 恢复的运行没有追踪器的
  // BackgroundTaskStarted。冷恢复后父 projection 只有这次运行的事件；后台任务表原来不认 SubagentSpawned(resumed)，
  // parked 的 BackgroundTaskUpdated 又只改已有项，child 上一次运行的最后回复让运行中的恢复运行被判为已结束。
  it("reports a SendMessage-resumed background child as running after a cold resume", () => {
    const childSessionId = "sess_subagent_agent-resumed";
    const firstRunReply = toolMessage({ id: "child-first-reply" });
    firstRunReply.parts = [
      {
        id: "part-child-first-reply" as never,
        sessionID: childSessionId as never,
        messageID: "child-first-reply" as never,
        type: "text",
        text: "First run findings.",
      },
    ];
    const parentProjection = new EventReducer().reduce([
      subagentEvent(SessionEventType.SubagentSpawned, {
        agentId: "agent-resumed",
        taskId: "agent-resumed",
        background: true,
        childSessionId,
        description: "Resumed Agent",
        parentToolCallId: "call-send",
        resumed: true,
        status: "running",
      }),
      {
        ...subagentEvent(SessionEventType.SubagentSpawned, {}),
        type: SessionEventType.BackgroundTaskUpdated,
        payload: {
          taskId: "agent-resumed",
          taskKind: "subagent",
          childSessionId,
          status: "running",
          parked: true,
        },
      },
    ]);

    const result = projectSessionSubagents({
      revision: 8,
      parentSession: session("parent", "interactive"),
      messages: [
        toolMessage({
          facts: {
            agentId: "agent-resumed",
            background: true,
            outputFile: "/workspace/.zcode/agents/agent-resumed/output.txt",
          },
          id: "m1",
          output: { status: "async_launched", agentId: "agent-resumed" },
        }),
      ],
      childSessionsById: new Map([[childSessionId, session(childSessionId)]]),
      childMessagesById: new Map([[childSessionId, [firstRunReply]]]),
      childProjectionsById: new Map(),
      parentProjection,
    });

    expect(result.ended).toEqual([]);
    expect(result.running).toEqual([
      expect.objectContaining({ childSessionId, status: "running" }),
    ]);
  });

  it("does not treat a completed child tool-call model step as a terminal child outcome", () => {
    const childSessionId = "sess_subagent_agent-child-tool";
    const childToolStep = toolMessage({
      id: "child-tool-step",
      state: "running",
      tool: "Bash",
    });
    childToolStep.info.time.completed = 30;
    childToolStep.info.finish = "tool-calls";

    const result = projectSessionSubagents({
      revision: 7,
      parentSession: session("parent", "interactive"),
      messages: [
        toolMessage({
          childSessionId,
          id: "m1",
          output:
            "Async agent launched successfully.\nagentId: agent-child-tool\nThe agent is working in the background.",
          runInBackground: true,
        }),
      ],
      childSessionsById: new Map([[childSessionId, session(childSessionId)]]),
      childMessagesById: new Map([[childSessionId, [childToolStep]]]),
      childProjectionsById: new Map(),
      parentEvents: [
        subagentEvent(SessionEventType.SubagentSpawned, {
          agentId: "agent-child-tool",
          childSessionId,
          parentToolCallId: "call-m1",
          description: "Child tool Agent",
        }),
      ],
    });

    expect(result.ended).toEqual([]);
    expect(result.running).toEqual([
      expect.objectContaining({ childSessionId, status: "running" }),
    ]);
  });

  it("does not treat a stream recovery discarded child step as a failed child outcome", () => {
    const childSessionId = "sess_subagent_agent-child-discarded";
    const discardedStep = toolMessage({ id: "child-discarded", state: "running", tool: "Bash" });
    discardedStep.parts = [];
    discardedStep.info.time.completed = 30;
    discardedStep.info.finish = STREAM_RECOVERY_DISCARDED_FINISH;
    discardedStep.info.error = {
      name: STREAM_RECOVERY_DISCARDED_ERROR_NAME,
      data: { message: "Partial assistant output was discarded before a streaming retry." },
    };

    const result = projectSessionSubagents({
      revision: 8,
      parentSession: session("parent", "interactive"),
      messages: [
        toolMessage({
          childSessionId,
          id: "m1",
          output:
            "Async agent launched successfully.\nagentId: agent-child-discarded\nThe agent is working in the background.",
          runInBackground: true,
        }),
      ],
      childSessionsById: new Map([[childSessionId, session(childSessionId)]]),
      childMessagesById: new Map([[childSessionId, [discardedStep]]]),
      childProjectionsById: new Map(),
      parentEvents: [
        subagentEvent(SessionEventType.SubagentSpawned, {
          agentId: "agent-child-discarded",
          childSessionId,
          parentToolCallId: "call-m1",
          description: "Child discarded Agent",
        }),
      ],
    });

    expect(result.ended).toEqual([]);
    expect(result.running).toEqual([
      expect.objectContaining({ childSessionId, status: "running" }),
    ]);
  });

  describe("leftovers of a previous runtime process", () => {
    // 样本时间：父会话里的 Agent 在 t=10 启动，child 最后一步在 t=30、会话最后更新在 t=100，
    // 新进程在 t=1000 启动。
    const RUNTIME_STARTED_AT = 1_000;
    const launchAck = (agentId: string) =>
      `Async agent launched successfully.\nagentId: ${agentId}\nThe agent is working in the background.`;

    it("ends a background child launched before this process with no live fact as lost", () => {
      const childSessionId = "sess_subagent_agent-orphan";
      const childToolStep = toolMessage({ id: "child-step", state: "running", tool: "Bash" });
      childToolStep.info.time.completed = 30;
      childToolStep.info.finish = "tool-calls";

      const result = projectSessionSubagents({
        revision: 9,
        parentSession: session("parent", "interactive"),
        messages: [
          toolMessage({
            childSessionId,
            id: "m1",
            output: launchAck("agent-orphan"),
            runInBackground: true,
          }),
        ],
        childSessionsById: new Map([[childSessionId, session(childSessionId)]]),
        childMessagesById: new Map([[childSessionId, [childToolStep]]]),
        childProjectionsById: new Map(),
        parentProjection: projection("idle"),
        runtimeStartedAt: RUNTIME_STARTED_AT,
      });

      expect(result.running).toEqual([]);
      expect(result.ended).toEqual([
        expect.objectContaining({ childSessionId, status: "lost", endedAt: 30 }),
      ]);
    });

    it("ends a foreground Agent part left running by the previous process as lost", () => {
      const result = projectSessionSubagents({
        revision: 10,
        parentSession: session("parent", "interactive"),
        messages: [toolMessage({ childSessionId: "child-fg", id: "m1", state: "running" })],
        childSessionsById: new Map([["child-fg", session("child-fg")]]),
        childMessagesById: new Map(),
        childProjectionsById: new Map(),
        parentProjection: projection("idle"),
        runtimeStartedAt: RUNTIME_STARTED_AT,
      });

      expect(result.running).toEqual([]);
      expect(result.ended).toEqual([
        expect.objectContaining({ childSessionId: "child-fg", status: "lost" }),
      ]);
    });

    it("keeps a child running when its session was updated after this process started", () => {
      // 另一个进程（例如终端 TUI）仍在运行它：本进程没有活事实，但 child 仍在落盘。
      const childSessionId = "sess_subagent_agent-elsewhere";
      const child = session(childSessionId);
      child.time.updated = RUNTIME_STARTED_AT + 5;

      const result = projectSessionSubagents({
        revision: 11,
        parentSession: session("parent", "interactive"),
        messages: [
          toolMessage({
            childSessionId,
            id: "m1",
            output: launchAck("agent-elsewhere"),
            runInBackground: true,
          }),
        ],
        childSessionsById: new Map([[childSessionId, child]]),
        childMessagesById: new Map([[childSessionId, []]]),
        childProjectionsById: new Map(),
        runtimeStartedAt: RUNTIME_STARTED_AT,
      });

      expect(result.ended).toEqual([]);
      expect(result.running).toEqual([
        expect.objectContaining({ childSessionId, status: "running" }),
      ]);
    });

    it("keeps a child resumed in this process running", () => {
      const childSessionId = "sess_subagent_agent-resumed";
      const resumed = subagentEvent(SessionEventType.SubagentSpawned, {
        agentId: "agent-resumed",
        childSessionId,
        parentToolCallId: "call-m1",
        description: "Resumed Agent",
      });
      resumed.timestamp = new Date(RUNTIME_STARTED_AT + 10);

      const result = projectSessionSubagents({
        revision: 12,
        parentSession: session("parent", "interactive"),
        messages: [
          toolMessage({
            childSessionId,
            id: "m1",
            output: launchAck("agent-resumed"),
            runInBackground: true,
          }),
        ],
        childSessionsById: new Map([[childSessionId, session(childSessionId)]]),
        childMessagesById: new Map([[childSessionId, []]]),
        childProjectionsById: new Map(),
        parentEvents: [resumed],
        runtimeStartedAt: RUNTIME_STARTED_AT,
      });

      expect(result.ended).toEqual([]);
      expect(result.running).toEqual([
        expect.objectContaining({ childSessionId, status: "running" }),
      ]);
    });

    it("keeps a known stop of a previous-process Agent instead of relabeling it lost", () => {
      // 旧进程正常关闭时停止了它（SubagentStopped(stopped)），child 停在工具调用、没有错误：
      // 已知终态优先，不能被「上一代遗留」改写成 lost，结束时间也取 stoppedAt（!3562 评审 SG-01）。
      const childSessionId = "sess_subagent_agent-stopped";
      const childToolStep = toolMessage({ id: "child-step", state: "running", tool: "Bash" });
      childToolStep.info.time.completed = 30;
      childToolStep.info.finish = "tool-calls";
      const spawned = subagentEvent(SessionEventType.SubagentSpawned, {
        agentId: "agent-stopped",
        childSessionId,
        parentToolCallId: "call-m1",
        description: "Stopped Agent",
      });
      spawned.timestamp = new Date(12);
      const stopped = subagentEvent(SessionEventType.SubagentStopped, {
        agentId: "agent-stopped",
        childSessionId,
        parentToolCallId: "call-m1",
        status: "stopped",
      });
      stopped.timestamp = new Date(40);

      const result = projectSessionSubagents({
        revision: 13,
        parentSession: session("parent", "interactive"),
        messages: [
          toolMessage({
            childSessionId,
            id: "m1",
            output: launchAck("agent-stopped"),
            runInBackground: true,
          }),
        ],
        childSessionsById: new Map([[childSessionId, session(childSessionId)]]),
        childMessagesById: new Map([[childSessionId, [childToolStep]]]),
        childProjectionsById: new Map(),
        parentEvents: [spawned, stopped],
        parentProjection: projection("idle"),
        runtimeStartedAt: RUNTIME_STARTED_AT,
      });

      expect(result.running).toEqual([]);
      expect(result.ended).toEqual([
        expect.objectContaining({ childSessionId, status: "cancelled", endedAt: 40 }),
      ]);
    });
  });

  it("lists a sync Agent that failed after its child was ready by its structured identity", () => {
    // 读取契约（2026-11-10）：error 状态的 part 没有 output，身份只能来自结算写进 part.metadata 的字段；
    // 读不到时没有 childSessionId，这条失败的子代理不会出现在子会话目录里。
    const childSessionId = createSessionId("subagent_agent-failed");
    const result = projectSessionSubagents({
      revision: 14,
      parentSession: session("parent", "interactive"),
      messages: [
        toolMessage({
          facts: {
            agentId: "agent-failed",
            outputFile: "/tmp/agents/parent/agent-failed/output.txt",
          },
          id: "m1",
          state: "error",
        }),
      ],
      childSessionsById: new Map([[childSessionId, session(childSessionId)]]),
      childMessagesById: new Map(),
      childProjectionsById: new Map(),
    });

    expect(result.running).toEqual([]);
    expect(result.ended).toEqual([expect.objectContaining({ childSessionId, status: "failed" })]);
  });

  it("does not read the agentId line of a new part's report when the part records its identity", () => {
    // 有结构化事实的新 part 不解析文本：旧格式的报告顶格写在 agentId 行之前，报告里自己的 agentId 行
    // 排在前面，按文本读会拿到报告里的 id。
    const childSessionId = createSessionId("subagent_agent-real");
    const result = projectSessionSubagents({
      revision: 15,
      parentSession: session("parent", "interactive"),
      messages: [
        toolMessage({
          facts: { agentId: "agent-real", outputFile: "/tmp/agents/parent/agent-real/output.txt" },
          id: "m1",
          output: [
            "Report: the module calls an earlier helper.",
            "agentId: agent-in-report",
            "agentId: agent-real (use SendMessage with to: 'agent-real' to continue this agent)",
          ].join("\n"),
        }),
      ],
      childSessionsById: new Map([[childSessionId, session(childSessionId)]]),
      childMessagesById: new Map(),
      childProjectionsById: new Map(),
    });

    expect(result.ended).toEqual([
      expect.objectContaining({ agentId: "agent-real", childSessionId }),
    ]);
  });

  it("derives the persisted foreground child id from the completed Agent output agentId", () => {
    const result = projectSessionSubagents({
      revision: 6,
      parentSession: session("parent", "interactive"),
      messages: [
        toolMessage({
          id: "m1",
          output: { agentId: "agent-foreground", result: "Finished foreground work" },
        }),
      ],
      childSessionsById: new Map([
        ["sess_subagent_agent-foreground", session("sess_subagent_agent-foreground")],
      ]),
      childMessagesById: new Map(),
      childProjectionsById: new Map(),
    });

    expect(result.ended).toEqual([
      expect.objectContaining({
        childSessionId: "sess_subagent_agent-foreground",
        summary: "Finished foreground work",
        status: "success",
      }),
    ]);
  });

  it("paginates ended children newest-first with an opaque cursor", () => {
    const ended = Array.from({ length: 25 }, (_, index) => ({
      childSessionId: `child-${index}`,
      subagentType: "Explore",
      title: `Child ${index}`,
      status: "success" as const,
      endedAt: 100 - index,
    }));
    const first = paginateEndedSubagents(ended, { limit: 20 });
    const second = paginateEndedSubagents(ended, { cursor: first.nextCursor, limit: 20 });

    expect(first.items).toHaveLength(20);
    expect(first.nextCursor).toBeTruthy();
    expect(second.items.map((item) => item.childSessionId)).toEqual([
      "child-20",
      "child-21",
      "child-22",
      "child-23",
      "child-24",
    ]);
    expect(second.nextCursor).toBeUndefined();
  });
});

// 上一代 runtime 写下的终态只在子代理输出目录的 metadata.json 里跨进程保留；冷查询读不到旧进程内存里的
// SubagentStopped（!3562 评审第二轮 CR-01）。样本时间：Agent 在 t=10 启动、child 最后一步 t=30、
// 会话最后更新 t=100；新进程在 t=1000 启动。
describe("previous runtime terminal facts from metadata.json", () => {
  const RUNTIME_STARTED_AT = 1_000;
  const PARENT_ID = "parent";
  let outputRoot = "";
  beforeEach(async () => {
    outputRoot = await mkdtemp(join(tmpdir(), "zcode-subagent-metadata-"));
  });
  afterEach(async () => {
    await rm(outputRoot, { recursive: true, force: true });
  });

  const launchAck = (agentId: string, outputDir?: string) =>
    [
      "Async agent launched successfully. (This tool result is internal metadata.)",
      `agentId: ${agentId} (internal ID - do not mention to user.)`,
      "The agent is working in the background.",
      ...(outputDir ? [`output_file: ${join(outputDir, "output.txt")}`] : []),
    ].join("\n");

  function childStuckInTool(): MessageWithParts {
    const step = toolMessage({ id: "child-step", state: "running", tool: "Bash" });
    step.info.time.completed = 30;
    step.info.finish = "tool-calls";
    return step;
  }

  function childFailed(): MessageWithParts {
    const step = toolMessage({ id: "child-failed", state: "running", tool: "Bash" });
    step.parts = [];
    step.info.error = { name: "APIError", data: { message: "provider returned 500" } };
    return step;
  }

  function coldInput(agentId: string, runMetadata?: SubagentRunMetadata) {
    const childSessionId = createSessionId(`subagent_${agentId}`);
    return {
      childSessionId,
      input: {
        revision: 20,
        parentSession: session(PARENT_ID, "interactive"),
        messages: [
          toolMessage({
            childSessionId,
            id: "m1",
            output: launchAck(agentId),
            runInBackground: true,
          }),
        ],
        childSessionsById: new Map([[childSessionId, session(childSessionId)]]),
        childMessagesById: new Map([[childSessionId, [childStuckInTool()]]]),
        childProjectionsById: new Map(),
        runtimeStartedAt: RUNTIME_STARTED_AT,
        ...(runMetadata
          ? { previousRuntimeRunMetadata: new Map([[childSessionId, runMetadata]]) }
          : {}),
      },
    };
  }

  it.each([
    ["stopped", "cancelled"],
    ["failed", "failed"],
    ["completed", "success"],
  ] as const)(
    "projects metadata.json %s of a previous-process Agent without parent events as %s",
    (metadataStatus, status) => {
      // 正常关闭时 owner 统一 stopTask：metadata.json 写 stopped，child 停在工具调用、没有错误。
      const { childSessionId, input } = coldInput("agent-meta", {
        status: metadataStatus,
        completedAt: 50,
      });
      const result = projectSessionSubagents(input);
      expect(result.running).toEqual([]);
      expect(result.ended).toEqual([
        expect.objectContaining({ childSessionId, status, endedAt: 50 }),
      ]);
    },
  );

  it("keeps lost when metadata.json is still running or missing", () => {
    for (const runMetadata of [{ status: "running" } as const, undefined]) {
      const { childSessionId, input } = coldInput("agent-meta", runMetadata);
      expect(projectSessionSubagents(input).ended).toEqual([
        expect.objectContaining({ childSessionId, status: "lost", endedAt: 30 }),
      ]);
    }
  });

  it("ends an Agent that was parked at exit as lost even though its child's last reply looks finished", () => {
    // parked（07-subagent.md「子代理自己的后台工作」）时进程退出：child 最后一条是 parked 前那一轮的完成回复。
    const { childSessionId, input } = coldInput("agent-parked", { status: "parked" });
    const reply = toolMessage({ id: "child-reply", tool: "Bash" });
    reply.parts = [];
    reply.info.time.completed = 40;
    reply.info.finish = "stop";
    const result = projectSessionSubagents({
      ...input,
      childMessagesById: new Map([[childSessionId, [reply]]]),
    });
    expect(result.running).toEqual([]);
    expect(result.ended).toEqual([expect.objectContaining({ childSessionId, status: "lost" })]);
  });

  it("ends a cold background Agent whose child failed as failed, not success", () => {
    // 修复前按 launch ACK 的 completed 判 success（与是否上一代无关的原有问题）。
    const { childSessionId, input } = coldInput("agent-child-failed");
    const result = projectSessionSubagents({
      ...input,
      childMessagesById: new Map([[childSessionId, [childFailed()]]]),
      runtimeStartedAt: undefined,
    });
    expect(result.ended).toEqual([expect.objectContaining({ childSessionId, status: "failed" })]);
  });

  it("ends a background Agent recorded with structured facts by its child, not by the receipt text", () => {
    // 新 part 有结构化事实时不解析回执文本：「completed 只表示已启动」取 part.metadata.background。
    // 这里的结果文本不是启动回执；按文本判断会把 completed 当成功，child 已失败却显示 success。
    const childSessionId = createSessionId("subagent_agent-structured");
    const result = projectSessionSubagents({
      revision: 20,
      parentSession: session(PARENT_ID, "interactive"),
      messages: [
        toolMessage({
          facts: {
            agentId: "agent-structured",
            background: true,
            outputFile: join(outputRoot, PARENT_ID, "agent-structured", "output.txt"),
          },
          id: "m1",
          output: "Launched in the background.",
          runInBackground: true,
        }),
      ],
      childSessionsById: new Map([[childSessionId, session(childSessionId)]]),
      childMessagesById: new Map([[childSessionId, [childFailed()]]]),
      childProjectionsById: new Map(),
    });
    expect(result.ended).toEqual([expect.objectContaining({ childSessionId, status: "failed" })]);
  });

  async function writeMetadata(outputDir: string, agentId: string, status: string) {
    await mkdir(outputDir, { recursive: true });
    await writeFile(
      join(outputDir, "metadata.json"),
      JSON.stringify({ agentId, status, completedAt: new Date(50).toISOString() }),
    );
  }

  it("preloads metadata.json from output_file or the configured output root", async () => {
    const fromAck = join(outputRoot, "User With Space", "agent-ack");
    await writeMetadata(fromAck, "agent-ack", "stopped");
    await writeMetadata(join(outputRoot, PARENT_ID, "agent-root"), "agent-root", "failed");
    await writeMetadata(join(outputRoot, PARENT_ID, "agent-new"), "agent-new", "stopped");
    const launchedNow = toolMessage({
      childSessionId: createSessionId("subagent_agent-new"),
      id: "m3",
      output: launchAck("agent-new"),
      runInBackground: true,
    });
    const newPart = launchedNow.parts[0] as ToolPart;
    if ("time" in newPart.state) newPart.state.time.start = RUNTIME_STARTED_AT + 5;
    let rootResolutions = 0;

    const metadata = await loadPreviousRuntimeRunMetadata({
      parentSession: session(PARENT_ID, "interactive"),
      messages: [
        toolMessage({ id: "m1", output: launchAck("agent-ack", fromAck), runInBackground: true }),
        toolMessage({ id: "m2", output: launchAck("agent-root"), runInBackground: true }),
        launchedNow,
      ],
      runtimeStartedAt: RUNTIME_STARTED_AT,
      resolveOutputRootDir: () => {
        rootResolutions += 1;
        return outputRoot;
      },
    });

    expect(metadata.get(createSessionId("subagent_agent-ack"))).toMatchObject({
      status: "stopped",
    });
    expect(metadata.get(createSessionId("subagent_agent-root"))).toMatchObject({
      status: "failed",
      completedAt: 50,
    });
    // 本进程启动的 Agent 不是遗留候选，不读。
    expect(metadata.has(createSessionId("subagent_agent-new"))).toBe(false);
    expect(rootResolutions).toBe(1);
  });

  it("preloads metadata.json next to the outputFile recorded on the launch part", async () => {
    // 新 part 只按结算时记下的 outputFile 找：它可以不在当前配置的输出根目录下（之后改过存储配置、用户目录
    // 带空格）；回执文本里的 output_file 行与按配置推算的目录都不用。
    const recordedDir = join(outputRoot, "User With Space", "agent-recorded");
    const receiptDir = join(outputRoot, "receipt", "agent-recorded");
    await writeMetadata(recordedDir, "agent-recorded", "stopped");
    await writeMetadata(receiptDir, "agent-recorded", "failed");
    await writeMetadata(join(outputRoot, PARENT_ID, "agent-recorded"), "agent-recorded", "failed");
    let rootResolutions = 0;

    const metadata = await loadPreviousRuntimeRunMetadata({
      parentSession: session(PARENT_ID, "interactive"),
      messages: [
        toolMessage({
          facts: {
            agentId: "agent-recorded",
            background: true,
            outputFile: join(recordedDir, "output.txt"),
          },
          id: "m1",
          output: launchAck("agent-recorded", receiptDir),
          runInBackground: true,
        }),
      ],
      runtimeStartedAt: RUNTIME_STARTED_AT,
      resolveOutputRootDir: () => {
        rootResolutions += 1;
        return outputRoot;
      },
    });

    expect(metadata.get(createSessionId("subagent_agent-recorded"))).toMatchObject({
      status: "stopped",
    });
    expect(rootResolutions).toBe(0);
  });

  function coldStore(agentId: string, outputDir: string | undefined) {
    const childSessionId = createSessionId(`subagent_${agentId}`);
    const parent = session(PARENT_ID, "interactive");
    const child = { ...session(childSessionId), parentID: PARENT_ID as SessionInfo["id"] };
    const messages = new Map<string, MessageWithParts[]>([
      [
        PARENT_ID,
        [
          toolMessage({
            childSessionId,
            id: "m1",
            output: launchAck(agentId, outputDir),
            runInBackground: true,
          }),
        ],
      ],
      [childSessionId, [childStuckInTool()]],
    ]);
    const sessions = new Map<string, SessionInfo>([
      [PARENT_ID, parent],
      [childSessionId, child],
    ]);
    return {
      childSessionId,
      store: {
        async getSession(id: string) {
          return sessions.get(id);
        },
        async messages(input: { sessionID: string }) {
          return messages.get(input.sessionID) ?? [];
        },
      },
    };
  }

  it("projects a normally stopped previous-process Agent as cancelled in the V4 cold query", async () => {
    // 真实冷查询：没有 live parent，parentEvents 为空，终态只能从 metadata.json 读。
    const outputDir = join(outputRoot, PARENT_ID, "agent-cold");
    await writeMetadata(outputDir, "agent-cold", "stopped");
    const { childSessionId, store } = coldStore("agent-cold", outputDir);
    const result = await listSessionSubagents(
      { deps: { sessionStore: store }, sessions: new Map() } as never,
      { sessionId: PARENT_ID },
    );
    expect(result.running).toEqual([]);
    expect(result.ended.items).toEqual([
      expect.objectContaining({ childSessionId, status: "cancelled", endedAt: 50 }),
    ]);
  });

  it("projects a normally stopped previous-process Agent as cancelled in the TUI observation", async () => {
    // launch ACK 不带 output_file：按配置的存储目录 <storage>/cli/agents/<父会话>/<agentId> 找。
    const cliRoot = join(outputRoot, "cli");
    await writeMetadata(join(cliRoot, "agents", PARENT_ID, "agent-tui"), "agent-tui", "stopped");
    const { childSessionId, store } = coldStore("agent-tui", undefined);
    const observation = createSubagentObservation({
      sessionId: PARENT_ID as never,
      sessionStore: store as never,
      runtime: {
        getSessionEventStore: () => ({
          getEvents: async () => [],
          getLatestSequenceNumber: async () => 0,
        }),
        getProjection: async () => undefined,
      } as never,
      configResult: { config: { storage: { dir: cliRoot } } } as never,
    });
    const result = await observation.readSubagents();
    expect(result.running).toEqual([]);
    expect(result.ended.items).toEqual([
      expect.objectContaining({ childSessionId, status: "cancelled", endedAt: 50 }),
    ]);
  });
});

// 父会话 runtime 在同一个进程里被常驻池回收后重建（ZCT-2124781830852980736）：登记表是空的，进程没有重启。
// 修复前只按「启动早于本进程」判断遗留，已停止的后台 Agent 被启动回执判回 running。
// 样本时间：进程在 t=1 启动，Agent 在 t=10 后台启动，child 最后一步 t=30。
describe("leftovers of a parent runtime rebuilt in this process", () => {
  const PROCESS_STARTED_AT = 1;
  const PREVIOUS_PROCESS_STARTED_AT = 1_000;
  const PARENT_ID = "parent";
  let outputRoot = "";
  beforeEach(async () => {
    outputRoot = await mkdtemp(join(tmpdir(), "zcode-subagent-rebuilt-"));
  });
  afterEach(async () => {
    await rm(outputRoot, { recursive: true, force: true });
  });

  function childStuckInTool(): MessageWithParts {
    const step = toolMessage({ id: "child-step", state: "running", tool: "Bash" });
    const info = step.info as { time: { completed?: number }; finish?: string };
    info.time.completed = 30;
    info.finish = "tool-calls";
    return step;
  }

  async function writeMetadata(outputDir: string, agentId: string, status: string) {
    await mkdir(outputDir, { recursive: true });
    await writeFile(
      join(outputDir, "metadata.json"),
      JSON.stringify({ agentId, status, completedAt: new Date(50).toISOString() }),
    );
  }

  /** 新 part：结算时写进了 agentId / childSessionId / outputFile / background。 */
  function launch(agentId: string) {
    const childSessionId = createSessionId(`subagent_${agentId}`);
    const outputDir = join(outputRoot, PARENT_ID, agentId);
    const message = toolMessage({
      facts: {
        agentId,
        background: true,
        outputFile: join(outputDir, "output.txt"),
      },
      id: "m1",
      output: "Launched in the background.",
      runInBackground: true,
    });
    return { childSessionId, message, outputDir };
  }

  function queryInput(
    agentId: string,
    options: {
      hasRuntimeTask?: boolean;
      launchedAt?: number;
      runtimeStartedAt?: number;
    } = {},
  ) {
    const { childSessionId, message } = launch(agentId);
    const part = message.parts[0] as ToolPart;
    if ("time" in part.state && options.launchedAt !== undefined) {
      part.state.time.start = options.launchedAt;
    }
    return {
      childSessionId,
      input: {
        revision: 30,
        parentSession: session(PARENT_ID, "interactive"),
        messages: [message],
        childSessionsById: new Map([[childSessionId, session(childSessionId)]]),
        childMessagesById: new Map([[childSessionId, [childStuckInTool()]]]),
        childProjectionsById: new Map(),
        ...(options.hasRuntimeTask === undefined
          ? {}
          : { hasRuntimeTask: () => options.hasRuntimeTask === true }),
        ...(options.runtimeStartedAt === undefined
          ? {}
          : { runtimeStartedAt: options.runtimeStartedAt }),
      },
    };
  }

  it.each([
    ["stopped", "cancelled"],
    ["failed", "failed"],
    ["completed", "success"],
  ] as const)(
    "ends a background Agent by metadata.json %s once the rebuilt runtime has no task, in the same process",
    async (metadataStatus, status) => {
      const { childSessionId, input } = queryInput("agent-stopped", {
        hasRuntimeTask: false,
        runtimeStartedAt: PROCESS_STARTED_AT,
      });
      await writeMetadata(
        join(outputRoot, PARENT_ID, "agent-stopped"),
        "agent-stopped",
        metadataStatus,
      );

      // 修复前：进程没重启就不算遗留，子会话停在工具调用、没有错误，启动回执把它判回 running。
      expect(projectSessionSubagents({ ...input, hasRuntimeTask: undefined }).running).toEqual([
        expect.objectContaining({ childSessionId, status: "running" }),
      ]);

      const result = projectSessionSubagents({
        ...input,
        previousRuntimeRunMetadata: new Map([
          [childSessionId, { status: metadataStatus, completedAt: 50 }],
        ]),
      });
      expect(result.running).toEqual([]);
      expect(result.ended).toEqual([
        expect.objectContaining({ childSessionId, status, endedAt: 50 }),
      ]);
    },
  );

  it("marks such an Agent lost when metadata.json is unreadable", () => {
    // 找不到文件、或还停在 running：没有可用的终态，但登记表说明它已经不在跑。
    for (const runMetadata of [{ status: "running" } as const, undefined]) {
      const { childSessionId, input } = queryInput("agent-no-meta", {
        hasRuntimeTask: false,
        runtimeStartedAt: PROCESS_STARTED_AT,
      });
      const result = projectSessionSubagents({
        ...input,
        ...(runMetadata
          ? { previousRuntimeRunMetadata: new Map([[childSessionId, runMetadata]]) }
          : {}),
      });
      expect(result.running).toEqual([]);
      expect(result.ended).toEqual([
        expect.objectContaining({ childSessionId, status: "lost", endedAt: 30 }),
      ]);
    }
  });

  it("keeps a background Agent running while the current runtime still has its task", () => {
    const { childSessionId, input } = queryInput("agent-live", { hasRuntimeTask: true });
    const result = projectSessionSubagents(input);
    expect(result.ended).toEqual([]);
    expect(result.running).toEqual([
      expect.objectContaining({ childSessionId, status: "running" }),
    ]);
  });

  it("lets the registry keep running a child the process start time alone would call leftover", () => {
    // 进程重启后在本进程里用 SendMessage 恢复：Agent part 启动于本进程之前，登记表里有这次执行。
    const { childSessionId, input } = queryInput("agent-resumed", {
      hasRuntimeTask: true,
      runtimeStartedAt: PREVIOUS_PROCESS_STARTED_AT,
    });
    const result = projectSessionSubagents(input);
    expect(result.ended).toEqual([]);
    expect(result.running).toEqual([
      expect.objectContaining({ childSessionId, status: "running" }),
    ]);
  });

  it("leaves a settled foreground Agent to its tool part when the registry has no task", () => {
    // 登记表这条规则只用于后台启动：前台 part 自己带着终态，child 停在工具调用不能把它改成 lost。
    const result = projectSessionSubagents({
      revision: 30,
      parentSession: session(PARENT_ID, "interactive"),
      messages: [toolMessage({ childSessionId: "child-fg", id: "m1" })],
      childSessionsById: new Map([["child-fg", session("child-fg")]]),
      childMessagesById: new Map([["child-fg", [childStuckInTool()]]]),
      childProjectionsById: new Map(),
      hasRuntimeTask: () => false,
    });
    expect(result.running).toEqual([]);
    expect(result.ended).toEqual([
      expect.objectContaining({ childSessionId: "child-fg", status: "success" }),
    ]);
  });

  it("preloads metadata.json of a background Agent launched in this process when no start time is given", async () => {
    const { childSessionId, input } = queryInput("agent-now", { launchedAt: 40 });
    await writeMetadata(join(outputRoot, PARENT_ID, "agent-now"), "agent-now", "stopped");
    const loaderInput = {
      parentSession: input.parentSession,
      messages: input.messages,
      resolveOutputRootDir: () => outputRoot,
    };

    const metadata = await loadPreviousRuntimeRunMetadata(loaderInput);
    expect(metadata.get(childSessionId)).toMatchObject({ status: "stopped" });

    // 传了启动时间的调用照旧只读启动早于它的候选。
    const byStartTime = await loadPreviousRuntimeRunMetadata({
      ...loaderInput,
      runtimeStartedAt: 30,
    });
    expect(byStartTime.has(childSessionId)).toBe(false);
  });

  function liveParent(hasRuntimeTask: boolean) {
    return {
      stateRevision: 1,
      eventStore: { getEvents: async () => [] },
      app: {
        runtime: {
          getProjection: async () => undefined,
          hasRuntimeTask: () => hasRuntimeTask,
        },
      },
    };
  }

  it.each([
    ["cancelled", "no longer has", false],
    ["running", "still has", true],
  ] as const)(
    "listSessionSubagents and the TUI observation report an Agent launched in this process as %s when the parent runtime %s its task",
    async (expected, _relation, hasRuntimeTask) => {
      // 真实查询：父会话 runtime 是重建出来的，Agent part 的启动时间晚于真实的 performance.timeOrigin。
      const agentId = "agent-rebuilt-query";
      const { childSessionId, message } = launch(agentId);
      const part = message.parts[0] as ToolPart;
      if ("time" in part.state) part.state.time.start = performance.timeOrigin + 1;
      await writeMetadata(join(outputRoot, PARENT_ID, agentId), agentId, "stopped");
      const child = { ...session(childSessionId), parentID: PARENT_ID as SessionInfo["id"] };
      const sessions = new Map<string, SessionInfo>([
        [PARENT_ID, session(PARENT_ID, "interactive")],
        [childSessionId, child],
      ]);
      const messages = new Map<string, MessageWithParts[]>([
        [PARENT_ID, [message]],
        [childSessionId, [childStuckInTool()]],
      ]);
      const store = {
        async getSession(id: string) {
          return sessions.get(id);
        },
        async messages(input: { sessionID: string }) {
          return messages.get(input.sessionID) ?? [];
        },
      };
      const context = {
        deps: { sessionStore: store },
        sessions: new Map([[PARENT_ID, liveParent(hasRuntimeTask)]]),
      } as never;

      const result = await listSessionSubagents(context, { sessionId: PARENT_ID });
      const observation = await createSubagentObservation({
        sessionId: PARENT_ID as never,
        sessionStore: store as never,
        runtime: {
          getSessionEventStore: () => ({
            getEvents: async () => [],
            getLatestSequenceNumber: async () => 0,
          }),
          getProjection: async () => undefined,
          hasRuntimeTask: () => hasRuntimeTask,
        } as never,
      }).readSubagents();

      for (const projection of [result, observation]) {
        if (expected === "running") {
          expect(projection.ended.items).toEqual([]);
          expect(projection.running).toEqual([
            expect.objectContaining({ childSessionId, status: "running" }),
          ]);
        } else {
          expect(projection.running).toEqual([]);
          expect(projection.ended.items).toEqual([
            expect.objectContaining({ childSessionId, status: expected, endedAt: 50 }),
          ]);
        }
      }
    },
  );

  it("no longer keeps a background Agent running just because its child session changed after this process started", async () => {
    // 父会话在本进程里没有 runtime，登记表必然为空。修复前：只要 child 的更新时间晚于本进程启动就不算遗留，
    // 启动回执把它判回 running。那个时间条件是为「另一个进程还在跑这个 child」留的，单进程下不会出现。
    const agentId = "agent-no-runtime";
    const { childSessionId, message } = launch(agentId);
    const child = { ...session(childSessionId), parentID: PARENT_ID as SessionInfo["id"] };
    child.time.updated = performance.timeOrigin + 1;
    await writeMetadata(join(outputRoot, PARENT_ID, agentId), agentId, "stopped");
    const sessions = new Map<string, SessionInfo>([
      [PARENT_ID, session(PARENT_ID, "interactive")],
      [childSessionId, child],
    ]);
    const messages = new Map<string, MessageWithParts[]>([
      [PARENT_ID, [message]],
      [childSessionId, [childStuckInTool()]],
    ]);

    // 按时间的旧判据（读不到登记表的调用方）照旧保留 running。
    expect(
      projectSessionSubagents({
        revision: 30,
        parentSession: session(PARENT_ID, "interactive"),
        messages: [message],
        childSessionsById: new Map([[childSessionId, child]]),
        childMessagesById: new Map([[childSessionId, [childStuckInTool()]]]),
        childProjectionsById: new Map(),
        runtimeStartedAt: performance.timeOrigin,
        previousRuntimeRunMetadata: new Map([
          [childSessionId, { status: "stopped", completedAt: 50 }],
        ]),
      }).running,
    ).toEqual([expect.objectContaining({ childSessionId, status: "running" })]);

    const result = await listSessionSubagents(
      {
        deps: {
          sessionStore: {
            async getSession(id: string) {
              return sessions.get(id);
            },
            async messages(input: { sessionID: string }) {
              return messages.get(input.sessionID) ?? [];
            },
          },
        },
        sessions: new Map(),
      } as never,
      { sessionId: PARENT_ID },
    );
    expect(result.running).toEqual([]);
    expect(result.ended.items).toEqual([
      expect.objectContaining({ childSessionId, status: "cancelled", endedAt: 50 }),
    ]);
  });

  /**
   * 前台 Agent part 走两个生产入口：`session/subagents` RPC（父会话有 record，是进程重启后的新实例，登记表里
   * 没有它）和 TUI 观察。样本时间都远早于真实的 `performance.timeOrigin`，不依赖运行时刻。
   */
  async function queryForegroundEntryPoints(
    agentId: string,
    state: "completed" | "running",
    childMessages: MessageWithParts[],
  ) {
    const childSessionId = createSessionId(`subagent_${agentId}`);
    const message = toolMessage({ childSessionId, id: "m1", state });
    const child = { ...session(childSessionId), parentID: PARENT_ID as SessionInfo["id"] };
    const sessions = new Map<string, SessionInfo>([
      [PARENT_ID, session(PARENT_ID, "interactive")],
      [childSessionId, child],
    ]);
    const messages = new Map<string, MessageWithParts[]>([
      [PARENT_ID, [message]],
      [childSessionId, childMessages],
    ]);
    const store = {
      async getSession(id: string) {
        return sessions.get(id);
      },
      async messages(input: { sessionID: string }) {
        return messages.get(input.sessionID) ?? [];
      },
    };
    // 活着的会话一定有父 projection：缺了它，运行中的 part 会碰巧落到 lost，盖住这个回归。
    const runtime = () => ({
      getProjection: async () => projection("idle"),
      hasRuntimeTask: () => false,
    });
    const rpc = await listSessionSubagents(
      {
        deps: { sessionStore: store },
        sessions: new Map([
          [
            PARENT_ID,
            {
              stateRevision: 1,
              eventStore: { getEvents: async () => [] },
              app: { runtime: runtime() },
            },
          ],
        ]),
      } as never,
      { sessionId: PARENT_ID },
    );
    const tui = await createSubagentObservation({
      sessionId: PARENT_ID as never,
      sessionStore: store as never,
      runtime: {
        getSessionEventStore: () => ({
          getEvents: async () => [],
          getLatestSequenceNumber: async () => 0,
        }),
        ...runtime(),
      } as never,
    }).readSubagents();
    const project = (result: unknown) =>
      result as { running: { status: string }[]; ended: { items: Record<string, unknown>[] } };
    return { childSessionId, projections: [project(rpc), project(tui)] };
  }

  it("still ends a foreground Agent left running by the previous process at the production entry points", async () => {
    // 终审 P1（2026-11-24）：调用点只给了登记表判据、丢了进程启动时间。前台 Agent 不看登记表，时间判据于是
    // 整个失效，进程崩溃时还在运行的前台 Agent 又一直显示 running（!3562 的回退）。
    const { childSessionId, projections } = await queryForegroundEntryPoints(
      "fg-left-running",
      "running",
      [],
    );
    for (const projection of projections) {
      expect(projection.running).toEqual([]);
      expect(projection.ended.items).toEqual([
        expect.objectContaining({ childSessionId, status: "lost" }),
      ]);
    }
  });

  it("still takes a resumed foreground Agent's newer child outcome at the production entry points", async () => {
    const child = toolMessage({ id: "resumed" });
    child.parts = [];
    const info = child.info as {
      time: { completed?: number };
      error?: { name: string; data?: { message?: string } };
    };
    info.time.completed = 300;
    info.error = { name: "APIError", data: { message: "new failure" } };
    const { childSessionId, projections } = await queryForegroundEntryPoints(
      "fg-resumed",
      "completed",
      [child],
    );
    for (const projection of projections) {
      expect(projection.running).toEqual([]);
      expect(projection.ended.items).toEqual([
        expect.objectContaining({
          childSessionId,
          status: "failed",
          summary: "new failure",
          endedAt: 300,
        }),
      ]);
    }
  });
});

it("cold foreground child uses its newer resumed outcome instead of the original tool end", () => {
  const child = toolMessage({ id: "resumed" });
  child.parts = [];
  child.info.time.completed = 300;
  child.info.error = { name: "APIError", data: { message: "new failure" } };
  const result = projectSessionSubagents({
    revision: 1,
    parentSession: session("parent", "interactive"),
    messages: [toolMessage({ id: "original", childSessionId: "child" })],
    childSessionsById: new Map([["child", session("child")]]),
    childMessagesById: new Map([["child", [child]]]),
    childProjectionsById: new Map(),
    runtimeStartedAt: 1000,
  });
  expect(result.ended).toEqual([
    expect.objectContaining({
      childSessionId: "child",
      endedAt: 300,
      status: "failed",
      summary: "new failure",
    }),
  ]);
});
