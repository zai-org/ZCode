// Bash 结果的模型可见文本走真实 runtime、真实 Bash adapter 与 `anthropic-messages` wire：
// 硬超时（04-bash.md「模型 result 映射规则」）、后台命令改目录的 cwd 说明、前台长 sleep 拦截与 Bash 描述
// （04-bash.md「前台 sleep 拦截」「Prompt 约束」）、token 预算提醒默认关闭与静默提醒计时
// （loop/meta-user-context.md「Total-tokens reminder」「Silent-turn reminder」），以及错误结果跑的 Hook 事件
// （hooks.md「失败的定义」）。每个场景都在新 app 里冷恢复，检查已发出的消息逐字节回放。
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSqliteSessionStore } from "@zcode/adapters/storage";
import {
  createSessionId,
  type HookMatcherConfig,
  type HooksRuntimeConfigPatch,
} from "@zcode/contracts";
import {
  ApiKeyAccessConfig,
  ModelConfig,
  ModelOptionSpecsConfig,
  ModelPropertiesConfig,
  ProviderApiConfig,
  ProviderConfig,
  ProviderRegistry,
} from "@zcode/provider";
import { createZCodeApp } from "../src/app/create-app.js";
import { createRuntimeAiSdkModelExecutionConfig } from "../src/model-config.js";
import { createModelAdapter } from "../src/model-factory.js";

const PROVIDER_ID = "bash-wire";
const SLEEP_ADVICE =
  "To wait for a condition, run an until-loop with run_in_background: true (e.g. `until <check>; do sleep 2; done`); you are notified when it exits. To wait for a command you started, use run_in_background: true. Do not chain shorter sleeps to work around this block.";
const MODEL_ID = "bash-wire-model";

type Block = Record<string, unknown> & { type?: string };
type WireMessage = { role: string; content: string | Block[] };
type WireBody = {
  system?: Block[];
  messages: WireMessage[];
  tools?: Array<{ name: string; description?: string }>;
};
type Reply = { content: Block[]; stop: "tool_use" | "end_turn" };

interface Fixture {
  root: string;
  workspace: string;
  bodies: WireBody[];
  /** 按收到的请求序号（从 1 开始）给出回复；没有时回复一段文字。 */
  script: Map<number, Reply>;
  /** 按请求内容给出回复，优先于 script；返回 undefined 时再查 script。 */
  respond?: (body: WireBody) => Reply | undefined;
  /** 每次回复前把伪造的 Date 往后拨这么多毫秒（模拟模型响应耗时）；需要先 vi.useFakeTimers。 */
  responseMs?: number;
  /** until：关闭 app 之前等到满足条件的请求（例如后台任务的通知轮）。 */
  run(
    prompt: string,
    options?: { resume?: boolean; until?: (body: WireBody) => boolean },
  ): Promise<void>;
  close(): Promise<void>;
  /** recordHooks 时 Hook 收到的 stdin，按运行顺序。 */
  hookInputs(): Promise<Array<Record<string, unknown>>>;
}

let fixture: Fixture | undefined;
let previousStorageDir: string | undefined;

beforeEach(() => {
  previousStorageDir = process.env.ZCODE_STORAGE_DIR;
});

afterEach(async () => {
  if (previousStorageDir === undefined) delete process.env.ZCODE_STORAGE_DIR;
  else process.env.ZCODE_STORAGE_DIR = previousStorageDir;
  if (fixture) {
    await fixture.close();
    await rm(fixture.root, { recursive: true, force: true });
  }
  fixture = undefined;
});

describe.skipIf(process.platform === "win32")("Bash model result wire and cold resume", () => {
  it(
    "sends a hard timeout as Exit code 143 and replays it after a cold resume",
    { timeout: 30_000 },
    async () => {
      const f = await createFixture();
      f.script.set(1, bashCall("toolu_timeout", { command: "sleep 3", timeout: 1000 }));
      await f.run("run the timeout command");

      const live = f.bodies[1]!;
      expect(toolResult(live, "toolu_timeout")).toEqual({
        is_error: true,
        text: "Exit code 143\nCommand timed out after 1s",
      });
      await f.run("after resume", { resume: true });
      expectColdReplay(live, f.bodies[2]!);
      expectNoTotalTokens(f.bodies);
    },
  );

  it(
    "notes that a background command does not move the session cwd",
    { timeout: 30_000 },
    async () => {
      const f = await createFixture();
      await mkdir(join(f.workspace, "nested"));
      f.script.set(
        1,
        bashCall("toolu_bg_cd", { command: "cd nested && sleep 0.2", run_in_background: true }),
      );
      f.script.set(
        2,
        bashCall("toolu_bg_plain", { command: "sleep 0.2", run_in_background: true }),
      );
      // 两个后台任务完成后开启通知轮；等到第二个任务的通知送达再关闭 app、冷恢复。
      await f.run("run the background commands", {
        until: (body) => JSON.stringify(body).includes("toolu_bg_plain</tool-use-id>"),
      });

      const live = f.bodies.at(-1)!;
      const cdResult = toolResult(live, "toolu_bg_cd");
      expect(cdResult.is_error).toBe(false);
      expect(cdResult.text).toMatch(
        new RegExp(
          `^Command running in background with ID: \\S+\\. Output is being written to: \\S+\\. You will be notified when it completes\\. To check interim output, use Read on that file path\\.\\nSession cwd remains ${escapeRegExp(f.workspace)}; directory changes made by the backgrounded command do not apply to subsequent commands\\.$`,
        ),
      );
      // 没有改目录的后台命令不带这句。
      expect(toolResult(live, "toolu_bg_plain").text).not.toContain("Session cwd remains");
      const liveCount = f.bodies.length;
      await f.run("after resume", { resume: true });
      expectColdReplay(live, f.bodies[liveCount]!);
      expectNoTotalTokens(f.bodies);
    },
  );

  // hooks.md「失败的定义」：错误结果只跑 PostToolUseFailure，error 是模型看到的正文；
  // grep 退出 1 表示没有匹配，仍跑 PostToolUse。
  it(
    "runs PostToolUseFailure for a failed command and PostToolUse for grep without matches",
    { timeout: 30_000 },
    async () => {
      const f = await createFixture({ recordHooks: true });
      await writeFile(join(f.workspace, "sample.txt"), "AUDIT_SAMPLE first line\n");
      const missing = join(f.workspace, "deliberately-nonexistent");
      f.script.set(1, bashCall("toolu_hook_fail", { command: `ls ${missing}` }));
      f.script.set(
        2,
        bashCall("toolu_hook_grep", { command: "grep AUDIT_NO_SUCH_TEXT sample.txt" }),
      );
      await f.run("run the audit commands");

      const live = f.bodies[2]!;
      const failed = toolResult(live, "toolu_hook_fail");
      expect(failed.is_error).toBe(true);
      // ls 的退出码与错误文字随系统不同（macOS 1，Linux 2）。
      expect(failed.text).toMatch(/^Exit code \d+\nls: .*deliberately-nonexistent/u);
      expect(toolResult(live, "toolu_hook_grep")).toEqual({
        is_error: false,
        text: "(Bash completed with no output)",
      });
      expect(systemTexts(live).filter((text) => text.includes("hook additional context"))).toEqual([
        "PostToolUseFailure:Bash hook additional context: AUDIT_PostToolUseFailure",
        "PostToolUse:Bash hook additional context: AUDIT_PostToolUse",
      ]);
      const inputs = await f.hookInputs();
      expect(inputs.map((input) => [input.hook_event_name, input.tool_use_id])).toEqual([
        ["PostToolUseFailure", "toolu_hook_fail"],
        ["PostToolUse", "toolu_hook_grep"],
      ]);
      expect(inputs[0]).toMatchObject({ error: failed.text, is_interrupt: false });
      expect(inputs[0]).not.toHaveProperty("tool_response");

      await f.run("after resume", { resume: true });
      expectColdReplay(live, f.bodies[3]!);
    },
  );

  it(
    "blocks a long foreground sleep before it runs and replays the block after a cold resume",
    { timeout: 30_000 },
    async () => {
      const f = await createFixture();
      f.script.set(
        1,
        bashCall("toolu_sleep_block", { command: "sleep 30 && echo AUDIT_RAN > ran.txt" }),
      );
      // 后台与 25 秒以下的前台 sleep 照常运行。
      f.script.set(2, bashCall("toolu_sleep_bg", { command: "sleep 30", run_in_background: true }));
      f.script.set(3, bashCall("toolu_sleep_short", { command: "sleep 0.2 && echo AUDIT_SHORT" }));
      await f.run("wait for the build");

      const live = f.bodies[3]!;
      expect(toolResult(live, "toolu_sleep_block")).toEqual({
        is_error: true,
        text: `<tool_use_error>Blocked: sleep 30 followed by: echo AUDIT_RAN. ${SLEEP_ADVICE}</tool_use_error>`,
      });
      await expect(access(join(f.workspace, "ran.txt"))).rejects.toThrow();
      const background = toolResult(live, "toolu_sleep_bg");
      expect(background.is_error).toBe(false);
      expect(background.text).toMatch(/^Command running in background with ID: /u);
      expect(toolResult(live, "toolu_sleep_short")).toEqual({
        is_error: false,
        text: "AUDIT_SHORT",
      });
      const description = f.bodies[0]!.tools?.find((tool) => tool.name === "Bash")?.description;
      expect(description).toContain(
        "\n- `cd` carries to the next call only in the main session, if the command succeeds and ends inside the working directories.",
      );
      expect(description).toContain(
        "No `&` needed. You will be notified when it exits — do not poll its output file while waiting. Foreground `sleep` of 25 seconds or more is blocked; to wait on a condition, run an until-loop with `run_in_background`.\n",
      );
      expect(description).toContain(
        "\n- Use the `gh` CLI for GitHub operations (PRs, issues, API).\n- GitHub notifies the owner of any `@name` written in a PR, issue, or comment.",
      );
      expect(description).not.toContain("Working directory persists between calls");

      await f.run("after resume", { resume: true });
      expectColdReplay(live, f.bodies[4]!);
    },
  );

  // 静默提醒按时间判定：每次模型响应耗时 responseMs（伪造 Date）。25 秒一次时第 3 次响应后满 60 秒，
  // 第 4 个请求带提醒；很快的连续静默响应不带。冷恢复按原位置原字节回放。
  it.each([
    [25_000, [false, false, false, true]],
    [10, [false, false, false, false, false, false, false]],
  ])(
    "times the silent reminder with responses of %sms and replays it after a cold resume",
    { timeout: 30_000 },
    async (responseMs, expected) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const f = await createFixture();
        f.responseMs = responseMs;
        for (let request = 1; request < expected.length; request++) {
          f.script.set(request, bashCall(`toolu_quiet_${request}`, { command: "true" }));
        }
        await f.run("inspect quietly");

        const marker = "The user hasn't heard from you in a while.";
        expect(
          f.bodies.map((body) => systemTexts(body).some((text) => text.includes(marker))),
        ).toEqual(expected);
        const live = f.bodies.at(-1)!;
        const liveCount = f.bodies.length;
        await f.run("after resume", { resume: true });
        expectColdReplay(live, f.bodies[liveCount]!);
      } finally {
        vi.useRealTimers();
      }
    },
  );
});

describe.skipIf(process.platform === "win32")(
  "Bash background text in subagents over the wire",
  () => {
    const BACKGROUND_LINE =
      "- `run_in_background` runs the command detached: it keeps running across turns and re-invokes you when it exits. No `&` needed. You will be notified when it exits — do not poll its output file while waiting. Foreground `sleep` of 25 seconds or more is blocked; to wait on a condition, run an until-loop with `run_in_background`.";
    const backgroundLine = (body: WireBody) =>
      body.tools
        ?.find((tool) => tool.name === "Bash")
        ?.description?.split("\n")
        .find((line) => line.startsWith("- `run_in_background`"));
    const SYNC_SENTENCE =
      "If it exits while you are still working you will be notified, but it is terminated when you give your final response and no notification can follow that \u2014 so do not end your turn to wait for it; if you need its result, wait for it before giving your final response.";

    it.each([
      [false, SYNC_SENTENCE],
      [true, "You will be notified when it completes."],
    ])(
      "an Agent with run_in_background=%s gets the matching child Bash text",
      { timeout: 30_000 },
      async (runInBackground, expected) => {
        // 修复原因：Agent 缺省总在后台运行后，run_in_background=false 也在后台启动，前台用例的前提不成立
        // （同步句从未出现，用例一直失败）。这里关掉开关，让 run_in_background 决定形态。
        const f = await createFixture({ agentAlwaysBackground: false });
        const isChild = (body: WireBody) =>
          !(body.tools ?? []).some((tool) => tool.name === "Agent");
        let parentCalls = 0;
        let childCalls = 0;
        f.respond = (body) => {
          if (isChild(body)) {
            childCalls += 1;
            return childCalls === 1
              ? bashCall("toolu_child_bg", { command: "sleep 0.2", run_in_background: true })
              : undefined;
          }
          parentCalls += 1;
          if (parentCalls !== 1) return undefined;
          return {
            content: [
              {
                type: "tool_use",
                id: "toolu_agent",
                name: "Agent",
                input: {
                  description: "child task",
                  prompt: "Start the command in the background.",
                  subagent_type: "general-purpose",
                  run_in_background: runInBackground,
                },
              },
            ],
            stop: "tool_use",
          };
        };
        await f.run("launch the child", {
          until: () => f.bodies.filter(isChild).length >= 2,
        });

        // Bash 描述的 run_in_background 一行在子代理与父会话相同（04-bash.md「Prompt 约束」）。
        expect(backgroundLine(f.bodies.find(isChild)!)).toBe(BACKGROUND_LINE);
        expect(backgroundLine(f.bodies.find((body) => !isChild(body))!)).toBe(BACKGROUND_LINE);

        const childResult = toolResult(f.bodies.filter(isChild)[1]!, "toolu_child_bg");
        expect(childResult.is_error).toBe(false);
        expect(childResult.text).toMatch(
          new RegExp(
            `^Command running in background with ID: \\S+\\. Output is being written to: \\S+\\. ${escapeRegExp(expected)} To check interim output, use Read on that file path\\.$`,
          ),
        );
      },
    );

    it("blocks a long foreground sleep in a subagent", { timeout: 30_000 }, async () => {
      const f = await createFixture({ agentAlwaysBackground: false });
      const isChild = (body: WireBody) => !(body.tools ?? []).some((tool) => tool.name === "Agent");
      let parentCalls = 0;
      let childCalls = 0;
      f.respond = (body) => {
        if (isChild(body)) {
          childCalls += 1;
          return childCalls === 1
            ? bashCall("toolu_child_sleep", { command: "sleep 120" })
            : undefined;
        }
        parentCalls += 1;
        if (parentCalls !== 1) return undefined;
        return {
          content: [
            {
              type: "tool_use",
              id: "toolu_agent_sleep",
              name: "Agent",
              input: {
                description: "child task",
                prompt: "Wait for two minutes.",
                subagent_type: "general-purpose",
                run_in_background: false,
              },
            },
          ],
          stop: "tool_use",
        };
      };
      await f.run("launch the child");

      expect(toolResult(f.bodies.filter(isChild)[1]!, "toolu_child_sleep")).toEqual({
        is_error: true,
        text: `<tool_use_error>Blocked: standalone sleep 120. ${SLEEP_ADVICE}</tool_use_error>`,
      });
    });
  },
);

async function createFixture(
  options: { recordHooks?: boolean; agentAlwaysBackground?: boolean } = {},
): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "zcode-bash-wire-"));
  const workspace = join(root, "workspace");
  const storageDir = join(root, "storage");
  await mkdir(workspace, { recursive: true });
  process.env.ZCODE_STORAGE_DIR = storageDir;
  const hookLog = join(root, "hook-inputs.jsonl");
  const hooks = options.recordHooks ? await recordingHooks(root, hookLog) : undefined;
  // 在这里取值：下面 run 的参数也叫 options，会遮住本函数的 options。
  const subagents = {
    enabled: true,
    ...(options.agentAlwaysBackground === false ? { alwaysBackground: false } : {}),
  };
  const bodies: WireBody[] = [];
  const script = new Map<number, Reply>();
  const waiters: Array<() => void> = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    if (!req.url?.includes("/messages")) {
      res.writeHead(404).end("{}");
      return;
    }
    const body = JSON.parse(raw) as WireBody & { model: string };
    bodies.push(body);
    if (fixture?.responseMs) vi.setSystemTime(Date.now() + fixture.responseMs);
    for (const wake of waiters.splice(0)) wake();
    const reply = fixture?.respond?.(body) ??
      script.get(bodies.length) ?? {
        content: [{ type: "text", text: "done" }],
        stop: "end_turn",
      };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: `msg_${bodies.length}`,
        type: "message",
        role: "assistant",
        model: body.model,
        content: reply.content,
        stop_reason: reply.stop,
        stop_sequence: null,
        usage: { input_tokens: 100, output_tokens: 5 },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("mock server has no port");
  const registry = providerRegistry(`http://127.0.0.1:${address.port}/v1`);
  const sessionId = createSessionId("bash-wire");
  // shell 用隔离的 HOME，不读本机 shell 配置；PATH 等其余环境沿用测试进程。
  const home = join(root, "home");
  await mkdir(home, { recursive: true });
  const env = { ...process.env, HOME: home, ZCODE_STORAGE_DIR: storageDir };

  const waitForRequest = (predicate: (body: WireBody) => boolean) =>
    waitFor(() => bodies.some(predicate), waiters);

  const run = async (
    prompt: string,
    options: { resume?: boolean; until?: (body: WireBody) => boolean } = {},
  ) => {
    const sessionStore = await createSqliteSessionStore({ dbPath: join(root, "session.sqlite") });
    const app = await createZCodeApp({
      env,
      modelAdapter: createModelAdapter({
        env,
        executionConfig: createRuntimeAiSdkModelExecutionConfig(env),
      }),
      providerRegistry: registry,
      pluginStorageRoot: join(root, "plugins"),
      readSubagentRuntimeConfig: async () => ({ kind: "built-in-fallback" }),
      runtimeConfig: {
        mcp: { enabled: false },
        memory: { enabled: false },
        mode: "yolo",
        modelSelection: {
          providerId: PROVIDER_ID,
          modelId: MODEL_ID,
          options: { reasoningLevel: "disabled" },
        },
        modelStreaming: "off",
        storage: { dir: storageDir },
        subagents,
        titleGeneration: { enabled: false },
        workingDirectory: workspace,
        ...(hooks ? { hooks } : {}),
      },
      ...(options.resume ? { resume: true } : {}),
      sessionId,
      sessionStore,
      skipUserConfig: true,
    });
    try {
      await app.submitPrompt(prompt);
      if (options.until) {
        await waitForRequest(options.until);
        // 等这个请求所在的轮次结束再关闭；轮次中途关闭会留下中断标记，改变下一次请求。
        await waitFor(() => app.runtime.getActiveTurnInfo() === undefined);
      }
    } finally {
      await app.close?.();
      sessionStore.close();
    }
  };

  const close = async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  const hookInputs = async () =>
    (await readFile(hookLog, "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  fixture = { root, workspace, bodies, script, run, close, hookInputs };
  return fixture;
}

/**
 * PostToolUse 与 PostToolUseFailure 各挂一个 process Hook：把 stdin 追加到 log，
 * 返回 `AUDIT_<事件名>` 作为 additionalContext。
 */
async function recordingHooks(root: string, log: string): Promise<HooksRuntimeConfigPatch> {
  const script = join(root, "record-hook.mjs");
  await writeFile(
    script,
    [
      'import { appendFileSync } from "node:fs";',
      'let raw = "";',
      "for await (const chunk of process.stdin) raw += chunk;",
      "const input = JSON.parse(raw);",
      "appendFileSync(process.argv[2], JSON.stringify(input) + '\\n');",
      "const event = input.hook_event_name;",
      "process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: `AUDIT_${event}` } }));",
    ].join("\n"),
  );
  const matcher = (): HookMatcherConfig[] => [
    {
      matcher: "Bash",
      hooks: [
        { type: "process", command: process.execPath, args: [script, log], timeoutMs: 20_000 },
      ],
    },
  ];
  // runtimeConfig 直接传给 createZCodeApp，不经过默认配置层：输出上限与超时要写全，否则 stdout 读不到。
  return {
    enabled: true,
    events: { PostToolUse: matcher(), PostToolUseFailure: matcher() },
    maxOutputBytes: 32_768,
    timeoutMs: 60_000,
  };
}

/** 轮询条件；收到新请求时立即再查一次。 */
async function waitFor(check: () => boolean, waiters: Array<() => void> = []): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition was not reached");
    await new Promise<void>((resolve) => {
      waiters.push(resolve);
      setTimeout(resolve, 50);
    });
  }
}

function providerRegistry(baseUrl: string): ProviderRegistry {
  return new ProviderRegistry([
    {
      providerId: PROVIDER_ID,
      config: new ProviderConfig({
        access: new ApiKeyAccessConfig({ apiKey: "wire-local-fake" }),
        api: new ProviderApiConfig({ type: "anthropic-messages", baseUrl }),
        models: [MODEL_ID],
        enabled: true,
      }),
      models: [
        {
          modelId: MODEL_ID,
          config: new ModelConfig({
            properties: new ModelPropertiesConfig({
              contextWindow: 1_000_000,
              inputFormat: { supportsText: true },
              outputFormat: { supportsText: true },
              supportsToolCall: true,
              supportsJsonSchemaOutput: true,
              supportsNativeWebSearch: false,
              supportsMidConversationSystem: true,
            }),
            optionSpecs: new ModelOptionSpecsConfig({
              reasoningLevel: { values: ["disabled"], map: "{}" },
              maxOutputTokens: { max: 10_000, map: '{"max_tokens": maxOutputTokens}' },
            }),
          }),
        },
      ],
    },
  ]);
}

function bashCall(id: string, input: Record<string, unknown>): Reply {
  return {
    content: [{ type: "tool_use", id, name: "Bash", input: { description: id, ...input } }],
    stop: "tool_use",
  };
}

function toolResult(body: WireBody, toolUseId: string): { is_error: boolean; text: string } {
  for (const message of body.messages) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block.type !== "tool_result" || block.tool_use_id !== toolUseId) continue;
      const content = block.content;
      const text = Array.isArray(content)
        ? (content as Block[]).map((item) => String(item.text ?? "")).join("")
        : String(content ?? "");
      return { is_error: block.is_error === true, text };
    }
  }
  throw new Error(`${toolUseId} has no tool_result`);
}

function systemTexts(body: WireBody): string[] {
  return body.messages
    .filter((message) => message.role === "system")
    .map((message) =>
      typeof message.content === "string"
        ? message.content
        : message.content.map((block) => String(block.text ?? "")).join(""),
    );
}

/**
 * 冷恢复后的首个请求：重启前最后一个请求的 system 与 messages 原样在前，只在后面追加。
 * 缓存断点会移到最新的消息上，不算内容。is_error 也要相同：错误结果的标记随 completed part 持久化。
 */
function expectColdReplay(live: WireBody, resumed: WireBody) {
  expect(withoutVolatile(resumed.system)).toEqual(withoutVolatile(live.system));
  expect(withoutVolatile(resumed.messages.slice(0, live.messages.length))).toEqual(
    withoutVolatile(live.messages),
  );
}

function withoutVolatile(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutVolatile);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "cache_control")
      .map(([key, item]) => [key, withoutVolatile(item)]),
  );
}

function expectNoTotalTokens(bodies: WireBody[]) {
  for (const body of bodies) expect(JSON.stringify(body)).not.toContain("<total_tokens>");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
