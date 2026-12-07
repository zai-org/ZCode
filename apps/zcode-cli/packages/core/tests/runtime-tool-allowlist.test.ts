import {
  AMEND_WORKFLOW_TOOL_NAME,
  CREATE_WORKFLOW_TOOL_NAME,
  EVAL_WORKFLOW_SNIPPET_TOOL_NAME,
  GET_WORKFLOW_RUN_TOOL_NAME,
  LIST_MODELS_TOOL_NAME,
  LIST_SAVED_WORKFLOWS_TOOL_NAME,
  LIST_WORKFLOW_RUNS_TOOL_NAME,
  FILL_WORKFLOW_HOLE_TOOL_NAME,
  RESOLVE_WORKFLOW_QUESTION_TOOL_NAME,
  RESPOND_TO_COORDINATOR_TOOL_NAME,
  RESUME_WORKFLOW_RUN_TOOL_NAME,
  SAVE_WORKFLOW_TOOL_NAME,
  TASK_OUTPUT_TOOL_NAME,
  TASK_STOP_TOOL_NAME,
} from "@zcode/contracts";
import { createSessionId } from "@zcode/contracts";
import { describe, expect, it } from "vitest";
import { AgentRuntime } from "../src/runtime.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { EXPLORE_AGENT_ALLOWED_TOOLS } from "../src/subagent/explore-tools.js";
import {
  resolveBuiltInToolAllowlist,
  resolveRuntimeDisallowedTools,
} from "../src/runtime/helpers/tool-allowlist.js";
import { registerBuiltInTools } from "../src/tool/handlers/index.js";
import { createToolRegistry } from "../src/tool/registry.js";
import type { AgentRuntimeConfig } from "../src/runtime/types.js";

function config(patch: Partial<AgentRuntimeConfig>): AgentRuntimeConfig {
  return patch as AgentRuntimeConfig;
}

describe("resolveBuiltInToolAllowlist", () => {
  it("keeps RespondToCoordinator after the Explore child intersection", () => {
    expect(
      resolveBuiltInToolAllowlist(
        config({
          taskType: "subagent_child",
          toolset: "explore",
          toolAllowlist: [...EXPLORE_AGENT_ALLOWED_TOOLS, RESPOND_TO_COORDINATOR_TOOL_NAME],
        }),
      ),
    ).toContain(RESPOND_TO_COORDINATOR_TOOL_NAME);
  });

  it("does not add RespondToCoordinator to a main Explore runtime", () => {
    expect(
      resolveBuiltInToolAllowlist(
        config({
          toolset: "explore",
          toolAllowlist: [...EXPLORE_AGENT_ALLOWED_TOOLS, RESPOND_TO_COORDINATOR_TOOL_NAME],
        }),
      ),
    ).not.toContain(RESPOND_TO_COORDINATOR_TOOL_NAME);
  });

  it("adds RespondToCoordinator to a custom child allowlist", () => {
    expect(
      resolveBuiltInToolAllowlist(
        config({
          taskType: "subagent_child",
          toolset: "main",
          toolAllowlist: ["Read"],
        }),
      ),
    ).toEqual(["Read", RESPOND_TO_COORDINATOR_TOOL_NAME]);
  });

  it("keeps an unrestricted general child allowlist unrestricted", () => {
    expect(
      resolveBuiltInToolAllowlist(config({ taskType: "subagent_child", toolset: "main" })),
    ).toBeUndefined();
  });

  it("keeps an unrestricted workflow child allowlist unrestricted", () => {
    expect(
      resolveBuiltInToolAllowlist(config({ taskType: "workflow_child", toolset: "main" })),
    ).toBeUndefined();
  });

  it("keeps a custom main allowlist unchanged", () => {
    expect(
      resolveBuiltInToolAllowlist(config({ toolset: "main", toolAllowlist: ["Read"] })),
    ).toEqual(["Read"]);
  });
});

// workflow_child 强制 yolo 且交互事件不镜像到父会话，CreateWorkflow 的 alwaysAsk 会在
// child 里发出无人可见的确认请求（见 docs/dynamic-workflow/launch.md「Recorded exceptions」）。
// SaveWorkflow 因同一个根因入列：它也声明了 alwaysAsk。ResumeWorkflowRun 同根因入列
//（2026-08-29）：恢复一个 run 等于重新执行整块脚本，它的 alwaysAsk 在 child 里同样无窗可弹。
// ResolveWorkflowQuestion 是第四条，守的是另一条不变式（apps/zcode-cli/packages/dynamic-workflow/docs/execution-engine.md）：
// 升级问答里作答权只属于创建工作流的那一方，child 不得替它拍板。
describe("resolveRuntimeDisallowedTools", () => {
  it("excludes the always-ask workflow tools from workflow-child runtimes", () => {
    const disallowed = resolveRuntimeDisallowedTools(config({ taskType: "workflow_child" }));
    expect(disallowed).toEqual([
      CREATE_WORKFLOW_TOOL_NAME,
      AMEND_WORKFLOW_TOOL_NAME,
      SAVE_WORKFLOW_TOOL_NAME,
      RESUME_WORKFLOW_RUN_TOOL_NAME,
      RESOLVE_WORKFLOW_QUESTION_TOOL_NAME,
      FILL_WORKFLOW_HOLE_TOOL_NAME,
      LIST_WORKFLOW_RUNS_TOOL_NAME,
      GET_WORKFLOW_RUN_TOOL_NAME,
    ]);
  });

  it("merges with an existing turn disallowlist instead of replacing it", () => {
    expect(
      resolveRuntimeDisallowedTools(
        config({ taskType: "workflow_child", toolDisallowlist: ["CronCreate"] }),
      ),
    ).toEqual([
      "CronCreate",
      CREATE_WORKFLOW_TOOL_NAME,
      AMEND_WORKFLOW_TOOL_NAME,
      SAVE_WORKFLOW_TOOL_NAME,
      RESUME_WORKFLOW_RUN_TOOL_NAME,
      RESOLVE_WORKFLOW_QUESTION_TOOL_NAME,
      FILL_WORKFLOW_HOLE_TOOL_NAME,
      LIST_WORKFLOW_RUNS_TOOL_NAME,
      GET_WORKFLOW_RUN_TOOL_NAME,
    ]);
  });

  it("does not duplicate an already disallowed CreateWorkflow", () => {
    expect(
      resolveRuntimeDisallowedTools(
        config({ taskType: "workflow_child", toolDisallowlist: [CREATE_WORKFLOW_TOOL_NAME] }),
      ),
    ).toEqual([
      CREATE_WORKFLOW_TOOL_NAME,
      AMEND_WORKFLOW_TOOL_NAME,
      SAVE_WORKFLOW_TOOL_NAME,
      RESUME_WORKFLOW_RUN_TOOL_NAME,
      RESOLVE_WORKFLOW_QUESTION_TOOL_NAME,
      FILL_WORKFLOW_HOLE_TOOL_NAME,
      LIST_WORKFLOW_RUNS_TOOL_NAME,
      GET_WORKFLOW_RUN_TOOL_NAME,
    ]);
  });

  // 修复原因：run 内省两件套经 dwf run 端口读取，子 runtime 按不变式不持有端口，在那里只会报
  // workflow_introspection_unavailable（线上 10-20：workflow child 调用 155 次全部失败）。
  // subagent 另有 TaskOutput 一条（见下方「TaskOutput 只给 workflow actor」）。
  it.each([
    { taskType: "subagent_child", taskOutput: [TASK_OUTPUT_TOOL_NAME] },
    { taskType: "nested_workflow_child", taskOutput: [] },
  ] as const)(
    "removes the run introspection tools from a $taskType runtime, which holds no run port",
    ({ taskType, taskOutput }) => {
      expect(
        resolveRuntimeDisallowedTools(config({ taskType, toolDisallowlist: ["CronCreate"] })),
      ).toEqual([
        "CronCreate",
        ...taskOutput,
        LIST_WORKFLOW_RUNS_TOOL_NAME,
        GET_WORKFLOW_RUN_TOOL_NAME,
      ]);
    },
  );

  it("keeps the run introspection tools registered in a main runtime", () => {
    const main = createToolRegistry();
    registerBuiltInTools(main, { disallowedTools: resolveRuntimeDisallowedTools(config({})) });
    expect(main.has(LIST_WORKFLOW_RUNS_TOOL_NAME)).toBe(true);
    expect(main.has(GET_WORKFLOW_RUN_TOOL_NAME)).toBe(true);

    const child = createToolRegistry();
    registerBuiltInTools(child, {
      disallowedTools: resolveRuntimeDisallowedTools(config({ taskType: "subagent_child" })),
    });
    expect(child.has(LIST_WORKFLOW_RUNS_TOOL_NAME)).toBe(false);
    expect(child.has(GET_WORKFLOW_RUN_TOOL_NAME)).toBe(false);
    // ListSavedWorkflows 读的是定义清单，不经 run 端口，子 runtime 照常保留。
    expect(child.has(LIST_SAVED_WORKFLOWS_TOOL_NAME)).toBe(true);
  });

  it("leaves other task types on their configured disallowlist plus TaskOutput", () => {
    expect(resolveRuntimeDisallowedTools(config({}))).toEqual([TASK_OUTPUT_TOOL_NAME]);
    expect(resolveRuntimeDisallowedTools(config({ toolDisallowlist: ["CronCreate"] }))).toEqual([
      "CronCreate",
      TASK_OUTPUT_TOOL_NAME,
    ]);
  });

  // main 与 subagent 等后台工作的方式是结束本轮、等完成通知；TaskOutput(block) 让本轮阻塞在后台任务上，
  // 连续超时时整轮卡住。workflow actor 必须在这次 ask 里交出结果，本轮结束后没有读通知的一方，所以只有它
  // 保留（07-subagent.md「ZCode 当前实现」）。
  describe("TaskOutput 只给 workflow actor", () => {
    it.each([
      { taskType: undefined, registered: false },
      { taskType: "interactive", registered: false },
      { taskType: "fork", registered: false },
      { taskType: "subagent_child", registered: false },
      { taskType: "workflow_child", registered: true },
      { taskType: "nested_workflow_child", registered: true },
    ] as const)("taskType $taskType", ({ taskType, registered }) => {
      const registry = createToolRegistry();
      registerBuiltInTools(registry, {
        disallowedTools: resolveRuntimeDisallowedTools(config({ taskType })),
      });
      expect(registry.has(TASK_OUTPUT_TOOL_NAME)).toBe(registered);
      // 其他后台任务工具不受影响。
      expect(registry.has(TASK_STOP_TOOL_NAME)).toBe(true);
    });

    // 禁令按 taskType 判，不进 main 的 toolDisallowlist：/expert 节点展开 main 的配置，也照样有 TaskOutput。
    it("keeps TaskOutput in a workflow child that spreads a main runtime config", () => {
      const main = config({ taskType: "interactive", toolDisallowlist: ["CronCreate"] });
      expect(
        resolveRuntimeDisallowedTools(config({ ...main, taskType: "workflow_child" })),
      ).not.toContain(TASK_OUTPUT_TOOL_NAME);
    });
  });

  // 结构性那一半：禁令按 **taskType** 生效，因此不依赖 persona 档位是否恰好收窄掉它。
  // bootstrap 的 DEFAULT_DISALLOWED_TOOLS 是刻意重复的第二道（照 CreateWorkflow 的双列先例），
  // 只覆盖 "default" 档位；这一道覆盖全部 workflow child，将来新增 persona 档位也不会开门。
  it("keeps ResolveWorkflowQuestion out of every workflow child, whatever the persona profile", () => {
    // 无 turn 级名单（相当于收窄档位下 persona 什么都没减）时，结构性禁令仍然生效。
    const registry = createToolRegistry();
    registerBuiltInTools(registry, {
      disallowedTools: resolveRuntimeDisallowedTools(config({ taskType: "workflow_child" })),
    });
    expect(registry.has(RESOLVE_WORKFLOW_QUESTION_TOOL_NAME)).toBe(false);
  });

  // 应答工具的身份边界（apps/zcode-cli/packages/dynamic-workflow/docs/execution-engine.md）：主会话有，actor 会话没有——
  // 升级的整个意义是把判断权交给创建工作流的那一方，让另一个 actor 顺手作答等于把它悄悄
  // 退化成 actor 之间的互相说服。actor 会话的禁令由 bootstrap 的 workflowActorToolPolicy
  // 下发（DEFAULT_DISALLOWED_TOOLS），这里断的是它落到注册表上的效果。
  it("registers ResolveWorkflowQuestion in a main runtime but not in an actor session", () => {
    const mainRegistry = createToolRegistry();
    registerBuiltInTools(mainRegistry, {
      disallowedTools: resolveRuntimeDisallowedTools(config({})),
    });
    expect(mainRegistry.has(RESOLVE_WORKFLOW_QUESTION_TOOL_NAME)).toBe(true);

    // actor 会话：persona 的 "default" 档位把它减掉（名单来自 bootstrap，这里以同一个名字模拟）。
    const actorRegistry = createToolRegistry();
    registerBuiltInTools(actorRegistry, {
      disallowedTools: resolveRuntimeDisallowedTools(
        config({
          taskType: "workflow_child",
          toolDisallowlist: [RESOLVE_WORKFLOW_QUESTION_TOOL_NAME],
        }),
      ),
    });
    expect(actorRegistry.has(RESOLVE_WORKFLOW_QUESTION_TOOL_NAME)).toBe(false);
  });

  it("keeps the tool out of the registry for a workflow child but not for a main runtime", () => {
    const childRegistry = createToolRegistry();
    registerBuiltInTools(childRegistry, {
      disallowedTools: resolveRuntimeDisallowedTools(config({ taskType: "workflow_child" })),
    });
    expect(childRegistry.has(CREATE_WORKFLOW_TOOL_NAME)).toBe(false);
    expect(childRegistry.has(RESUME_WORKFLOW_RUN_TOOL_NAME)).toBe(false);

    const mainRegistry = createToolRegistry();
    registerBuiltInTools(mainRegistry, {
      disallowedTools: resolveRuntimeDisallowedTools(config({})),
    });
    expect(mainRegistry.has(CREATE_WORKFLOW_TOOL_NAME)).toBe(true);
    expect(mainRegistry.has(RESUME_WORKFLOW_RUN_TOOL_NAME)).toBe(true);
  });
});

// workflow 子会话只读一次回合的回复，后台子代理之后的完成通知没有读取方，所以不看开关、固定按关闭
// 运行（07-subagent.md「ZCode 当前实现」）。走公开构造而不是直接调 helper：要证明首次装配用了这条规则。
describe("AgentRuntime：workflow 子会话的 Agent 固定按开关关闭运行", () => {
  it.each([
    { taskType: "workflow_child", optionalBackground: true },
    { taskType: "interactive", optionalBackground: false },
  ] as const)("taskType $taskType", ({ taskType, optionalBackground }) => {
    const runtime = new AgentRuntime(
      createSessionId(`agent-always-background-${taskType}`),
      { taskType, subagents: { alwaysBackground: true } },
      { eventStore: createTestSessionEventStore(), toolRegistry: createToolRegistry() },
    );
    const agentInput = runtime.getToolRegistry().get("Agent")?.inputSchema as
      | { properties?: Record<string, unknown> }
      | undefined;
    expect(agentInput?.properties).toBeDefined();
    expect(Object.hasOwn(agentInput!.properties!, "run_in_background")).toBe(optionalBackground);
  });
});

// docs/dynamic-workflow/launch.md「Gray release」DWG-03 / DWG-04。
// 规格 0.14 / 0.15：ListModels **不在**这份名单里——这份名单同时是冷恢复激活判据，而只为挑模型
// 调过一次 ListModels 不说明会话用过工作流。它的注册另有条件：有消费者才注册（见下方用例）。
const GATED_DYNAMIC_WORKFLOW_TOOL_NAMES = [
  CREATE_WORKFLOW_TOOL_NAME,
  AMEND_WORKFLOW_TOOL_NAME,
  SAVE_WORKFLOW_TOOL_NAME,
  LIST_SAVED_WORKFLOWS_TOOL_NAME,
  EVAL_WORKFLOW_SNIPPET_TOOL_NAME,
  LIST_WORKFLOW_RUNS_TOOL_NAME,
  GET_WORKFLOW_RUN_TOOL_NAME,
  RESUME_WORKFLOW_RUN_TOOL_NAME,
  RESOLVE_WORKFLOW_QUESTION_TOOL_NAME,
  // 留白补全随灰度门同进同退：关闭态下没有 run 会到达留白，留着它只会指向不存在的工具。
  FILL_WORKFLOW_HOLE_TOOL_NAME,
];

describe("registerBuiltInTools：动态工作流灰度门", () => {
  const GATED_TOOL_NAMES = GATED_DYNAMIC_WORKFLOW_TOOL_NAMES;

  it("includeDynamicWorkflow:false 时十个工具一个都不注册", () => {
    const registry = createToolRegistry();
    registerBuiltInTools(registry, { includeDynamicWorkflow: false });
    for (const name of GATED_TOOL_NAMES) {
      expect({ name, registered: registry.has(name) }).toEqual({ name, registered: false });
    }
    // 规格 0.15：灰度关闭又没有会话控制时，ListModels 的两个消费者都不在，它也不注册。
    expect(registry.has(LIST_MODELS_TOOL_NAME)).toBe(false);
  });

  // 规格 0.15：会话控制在场就有 CreateSession 这个消费者，灰度关闭也照常注册。
  it.each(["cli", "app"] as const)(
    "会话控制（%s）在场时，灰度关闭也注册 ListModels",
    (sessionControlKind) => {
      const registry = createToolRegistry();
      registerBuiltInTools(registry, { includeDynamicWorkflow: false, sessionControlKind });
      expect(registry.has(LIST_MODELS_TOOL_NAME)).toBe(true);
      for (const name of GATED_TOOL_NAMES) expect(registry.has(name)).toBe(false);
    },
  );

  // 灰度关闭只针对动态工作流：开门与关门之间的差集必须**恰好**是这十个。
  // 反向地也守住了旧 `Workflow`（/expert 脚本通道）——它的门始终只有 includeWorkflow，
  // 不因灰度多一道或少一道。
  // 无会话控制时，ListModels 随灰度一起进出（它此时唯一的消费者是 CreateWorkflow），差集是十一个。
  it("关门与开门的差集是十个工作流工具加 ListModels，不多剃一件工具", () => {
    const enabled = createToolRegistry();
    registerBuiltInTools(enabled, { includeDynamicWorkflow: true, includeWorkflow: true });
    const disabled = createToolRegistry();
    registerBuiltInTools(disabled, { includeDynamicWorkflow: false, includeWorkflow: true });

    const registeredWhenDisabled = new Set(disabled.list());
    expect(
      enabled
        .list()
        .filter((name) => !registeredWhenDisabled.has(name))
        .toSorted(),
    ).toEqual([...GATED_TOOL_NAMES, LIST_MODELS_TOOL_NAME].toSorted());
  });

  // 缺席即全开（进程内嵌入方）；独立 CLI 的 TUI / headless 按 --workflow-mode 显式传 true/false（DWG-04）。
  it.each([{ includeDynamicWorkflow: undefined }, { includeDynamicWorkflow: true }])(
    "缺席或 true 时十个工具全部注册：%j",
    (options) => {
      const registry = createToolRegistry();
      registerBuiltInTools(registry, options);
      for (const name of GATED_TOOL_NAMES) {
        expect({ name, registered: registry.has(name) }).toEqual({ name, registered: true });
      }
    },
  );
});

// 灰度门从 runtimeConfig 走到注册表的这一跳（runtime-tools.ts）：与 off-peak 不同，
// 判据不是端口在场，而是 Host 或独立 CLI 入口写下的显式 false。
describe("AgentRuntime：dynamicWorkflowEnabled 到工具注册表", () => {
  it.each([
    { config: { dynamicWorkflowEnabled: false }, registered: false },
    { config: { dynamicWorkflowEnabled: true }, registered: true },
    // 进程内嵌入方不写这个字段，必须保留全部工具。
    { config: {}, registered: true },
  ])("config %j", ({ config: runtimeConfig, registered }) => {
    const registry = createToolRegistry();
    new AgentRuntime(createSessionId("gray-release"), runtimeConfig, {
      eventStore: createTestSessionEventStore(),
      toolRegistry: registry,
    });
    expect(registry.has(CREATE_WORKFLOW_TOOL_NAME)).toBe(registered);
    expect(registry.has(RESOLVE_WORKFLOW_QUESTION_TOOL_NAME)).toBe(registered);
  });
});

// 回归（2026-09-16）：注册面有两个入口，第二个（分支刷新）当初漏了灰度门，于是十个工具
// 在 Bash shell 初始化时被原样加回来。真实触发路径就是 initializeSessionShellEnvironmentIfNeeded，
// 所以这里走公开方法而不是直接调内部的 refreshBranchAwareBuiltInTools。
describe("AgentRuntime：分支刷新后灰度门仍然成立", () => {
  const CMD_SHELL_SELECTION = {
    dialect: "cmd",
    display: { name: "CMD" },
    id: "cmd",
    label: "CMD",
    path: "cmd.exe",
    source: "user-config",
  } as const;

  it.each([
    { config: { dynamicWorkflowEnabled: false }, registered: false },
    { config: { dynamicWorkflowEnabled: true }, registered: true },
    { config: {}, registered: true },
  ])("config %j", ({ config: runtimeConfig, registered }) => {
    const runtime = new AgentRuntime(createSessionId("gray-release-refresh"), runtimeConfig, {
      eventStore: createTestSessionEventStore(),
      toolRegistry: createToolRegistry(),
    });
    // 首次装配后的形态。
    expect(runtime.getToolRegistry().has(CREATE_WORKFLOW_TOOL_NAME)).toBe(registered);

    // 第一次真实用户执行前的 shell 初始化，内部走 refreshBranchAwareBuiltInTools。
    expect(runtime.initializeSessionShellEnvironmentIfNeeded(CMD_SHELL_SELECTION)).toBe(true);

    const registry = runtime.getToolRegistry();
    for (const name of GATED_DYNAMIC_WORKFLOW_TOOL_NAMES) {
      expect({ name, registered: registry.has(name) }).toEqual({ name, registered });
    }
    // 规格 0.15：这里的 runtime 没有会话控制，ListModels 唯一的消费者是 CreateWorkflow，
    // 所以首次装配与分支刷新后都跟随灰度——刷新不能产出与首次装配不同的工具面。
    expect(registry.has(LIST_MODELS_TOOL_NAME)).toBe(registered);
    // 反向断言：刷新本身的职责（embedded search 分支下的 Glob/Grep）不受影响，
    // 普通工具面在三种取值下都还在。
    expect(registry.has("Read")).toBe(true);
  });
});

// 回归（Z-011）：结构性禁用（按 taskType 推导）当初只接到了首次装配，分支刷新那个入口只传了
// 用户配置的 toolDisallowlist，于是 shell 初始化或按需激活之后，子 runtime 在会话中途重新拿到
// 被剃掉的工作流工具（线上 3.17.x：workflow child 工具数中途 +5，子代理 +2，run 内省工具必然报
// workflow_introspection_unavailable）。两条真实的刷新路径都走公开方法，与上面的灰度门用例同理。
describe("AgentRuntime：分支刷新后结构性禁用仍然成立", () => {
  const CMD_SHELL_SELECTION = {
    dialect: "cmd",
    display: { name: "CMD" },
    id: "cmd",
    label: "CMD",
    path: "cmd.exe",
    source: "user-config",
  } as const;

  const RUN_INTROSPECTION_TOOL_NAMES = [LIST_WORKFLOW_RUNS_TOOL_NAME, GET_WORKFLOW_RUN_TOOL_NAME];
  const WORKFLOW_CHILD_BANNED_TOOL_NAMES = [
    CREATE_WORKFLOW_TOOL_NAME,
    AMEND_WORKFLOW_TOOL_NAME,
    SAVE_WORKFLOW_TOOL_NAME,
    RESUME_WORKFLOW_RUN_TOOL_NAME,
    RESOLVE_WORKFLOW_QUESTION_TOOL_NAME,
    FILL_WORKFLOW_HOLE_TOOL_NAME,
    ...RUN_INTROSPECTION_TOOL_NAMES,
  ];

  const TASK_TYPES = [
    { taskType: "workflow_child", banned: WORKFLOW_CHILD_BANNED_TOOL_NAMES },
    { taskType: "subagent_child", banned: RUN_INTROSPECTION_TOOL_NAMES },
    { taskType: "nested_workflow_child", banned: RUN_INTROSPECTION_TOOL_NAMES },
    // 反向：主会话刷新后十个工具一个不少，结构性禁用不能误伤。
    { taskType: undefined, banned: [] },
  ] as const;

  function registeredWorkflowTools(runtime: AgentRuntime): string[] {
    const registry = runtime.getToolRegistry();
    return GATED_DYNAMIC_WORKFLOW_TOOL_NAMES.filter((name) => registry.has(name));
  }

  function modelVisibleWorkflowTools(runtime: AgentRuntime): string[] {
    const visible = new Set(runtime.getTools().map((tool) => tool.name));
    return GATED_DYNAMIC_WORKFLOW_TOOL_NAMES.filter((name) => visible.has(name));
  }

  function expectedWorkflowTools(banned: readonly string[]): string[] {
    return GATED_DYNAMIC_WORKFLOW_TOOL_NAMES.filter((name) => !banned.includes(name));
  }

  it.each(TASK_TYPES)("shell 初始化后 $taskType 的工具面不变", ({ taskType, banned }) => {
    const runtime = new AgentRuntime(
      createSessionId(`structural-disallow-shell-${taskType ?? "main"}`),
      { taskType },
      { eventStore: createTestSessionEventStore(), toolRegistry: createToolRegistry() },
    );
    // 首次装配后的形态，同时读一次 getTools 把缓存填上：刷新必须让缓存失效。
    expect(registeredWorkflowTools(runtime)).toEqual(expectedWorkflowTools(banned));
    expect(modelVisibleWorkflowTools(runtime)).toEqual(expectedWorkflowTools(banned));

    // 第一次真实用户执行前的 shell 初始化，内部走 refreshBranchAwareBuiltInTools。
    expect(runtime.initializeSessionShellEnvironmentIfNeeded(CMD_SHELL_SELECTION)).toBe(true);

    expect(registeredWorkflowTools(runtime)).toEqual(expectedWorkflowTools(banned));
    expect(modelVisibleWorkflowTools(runtime)).toEqual(expectedWorkflowTools(banned));
    expect(runtime.getToolRegistry().has("Read")).toBe(true);
  });

  // TaskOutput 只给 workflow actor：首次装配与分支刷新用同一条规则。
  it.each(TASK_TYPES)("shell 初始化前后 $taskType 的 TaskOutput 注册不变", ({ taskType }) => {
    const registered = taskType === "workflow_child" || taskType === "nested_workflow_child";
    const runtime = new AgentRuntime(
      createSessionId(`task-output-shell-${taskType ?? "main"}`),
      { taskType },
      { eventStore: createTestSessionEventStore(), toolRegistry: createToolRegistry() },
    );
    const visible = () => runtime.getTools().some((tool) => tool.name === TASK_OUTPUT_TOOL_NAME);
    expect(runtime.getToolRegistry().has(TASK_OUTPUT_TOOL_NAME)).toBe(registered);
    expect(visible()).toBe(registered);

    expect(runtime.initializeSessionShellEnvironmentIfNeeded(CMD_SHELL_SELECTION)).toBe(true);

    expect(runtime.getToolRegistry().has(TASK_OUTPUT_TOOL_NAME)).toBe(registered);
    expect(visible()).toBe(registered);
  });

  it.each(TASK_TYPES)(
    "按需激活后 $taskType 只拿到未被禁用的工作流工具",
    async ({ taskType, banned }) => {
      const runtime = new AgentRuntime(
        createSessionId(`structural-disallow-activate-${taskType ?? "main"}`),
        { taskType, dynamicWorkflowEnabled: true, dynamicWorkflowToolsOnDemand: true },
        { eventStore: createTestSessionEventStore(), toolRegistry: createToolRegistry() },
      );
      expect(registeredWorkflowTools(runtime)).toEqual([]);

      // 激活同样经 refreshBranchAwareBuiltInTools 重注册全部内置工具。
      await expect(runtime.activateDynamicWorkflowTools({ source: "command" })).resolves.toBe(true);

      expect(registeredWorkflowTools(runtime)).toEqual(expectedWorkflowTools(banned));
      expect(modelVisibleWorkflowTools(runtime)).toEqual(expectedWorkflowTools(banned));
    },
  );
});

// 灰度门不止管注册面，也管**描述**（docs/dynamic-workflow/launch.md「Gray release」）：
// Agent / Task 的 provider 描述里有一条「用户点名工作流时 CreateWorkflow 是强制的」，
// 关闭时那个工具不在注册表里，留着这句话只会把模型指向一个不存在的工具。
// 两个注册入口共用 options.includeDynamicWorkflow，所以分支刷新后的描述也必须一致。
describe("Agent / Task 描述随灰度门增删工作流那一行", () => {
  function descriptionsOf(options: { includeDynamicWorkflow?: boolean }): {
    agent: string;
    task: string;
  } {
    const registry = createToolRegistry();
    registerBuiltInTools(registry, { includeAgent: true, ...options });
    const agent = registry.get("Agent")?.metadata.description ?? "";
    const task = registry.get("Task")?.metadata.description ?? "";
    return { agent, task };
  }

  it("关闭时 Agent 与 Task 的描述都不再提 CreateWorkflow", () => {
    const { agent, task } = descriptionsOf({ includeDynamicWorkflow: false });
    expect(agent).not.toContain("CreateWorkflow");
    expect(task).not.toContain("CreateWorkflow");
    // 反向断言：只去掉那一行，描述本体还在。
    expect(agent).toContain("Launch a new agent");
    expect(task).toContain("Claude Code-compatible alias");
  });

  it.each([{ includeDynamicWorkflow: true }, {}])("开启或缺席时那一行保留：%j", (options) => {
    const { agent, task } = descriptionsOf(options);
    expect(agent).toContain("CreateWorkflow");
    expect(task).toContain("CreateWorkflow");
  });
});

it("normalizes LocalToolSearch scope rules to the existing search capability", () => {
  const allowedTools = resolveBuiltInToolAllowlist(
    config({
      toolset: "explore",
      toolAllowlist: ["LocalToolSearch", "Read"],
    }),
  );
  expect(allowedTools).toEqual(["ToolSearch", "Read"]);
  const registry = createToolRegistry();
  registerBuiltInTools(registry, { allowedTools });
  expect(registry.get("LocalToolSearch")).toBe(registry.get("ToolSearch"));
  const denied = createToolRegistry();
  registerBuiltInTools(denied, { disallowedTools: ["LocalToolSearch"] });
  expect(denied.has("ToolSearch")).toBe(false);
  expect(denied.has("LocalToolSearch")).toBe(false);
});
