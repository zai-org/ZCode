import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ServiceChannels } from "@zcode/shared";
import { TID_V4_MODEL_CONFIG } from "@zcode/shared/test-ids";
import type { ProjectTree } from "@zcode/services";
import { clearAppData, DEFAULT_WORKSPACE, getE2EAppDataPaths } from "#e2e/helpers/desktop-app";
import {
  buildReadonlyToolPrompt,
  ensureReadonlyToolFixtureFile,
} from "#e2e/helpers/conversation-session-readonly-tool";
import { startDraftFromProject } from "#e2e/helpers/project-sidebar";
import {
  callHandoffHost,
  installHandoffRpcProbe,
  restoreHandoffProbes,
} from "#e2e/helpers/remote-project-handoff-probe";
import {
  appControlToolBlock,
  readAppControlToolResult,
  type AppControlToolEvidence,
} from "#e2e/helpers/app-control-evidence";
import type {
  E2ENetworkCaptureArtifact,
  E2ENetworkCaptureRecord,
} from "#e2e/helpers/network-capture-proxy";
import {
  assertUpstreamRequestCapture,
  assertUpstreamThoughtLevelCapture,
  waitForUpstreamNetworkCapture,
} from "#e2e/helpers/upstream-capture";
import {
  approveV4Permission,
  prepareV4ConversationE2E,
  selectV4TaskById,
  sendV4Prompt,
  waitForV4AssistantMessageContaining,
  waitForV4Pane,
} from "#e2e/helpers/v4-conversation";
import { restartIntoWorkspacePreservingProfile } from "#e2e/helpers/model-provider-restart-runtime";

const CASE = "E2E_SCT09";
// E2E 目录里唯一把四档写进请求参数的模型（wdio.conf 的 runtime catalog provider）。
// 通用夹具只声明 high/max，无法区分“点名 low”和“取最高档”。
const CATALOG_PROVIDER = "e2e-claude-runtime-catalog";
const CATALOG_MODEL_ID = "claude-opus-4-8";
const CATALOG_MODEL = `${CATALOG_PROVIDER}/${CATALOG_MODEL_ID}`;
const CATALOG_LEVELS = ["low", "medium", "high", "xhigh"];
// 回放预置里同一个模型 id 挂在两个 Provider 下的那一行（主 Provider 与 alternate Provider）。
const DUPLICATED_MODEL_ID = "deepseek-v4-pro";
const artifacts = process.env.ZCODE_E2E_ARTIFACT_DIR!;
const tools: AppControlToolEvidence = {};
const assertions: Record<string, unknown> = {};
const evidence = { tools, assertions };
interface Project {
  kind: "app";
  sourceServerId: string;
  projectId: string;
}
interface SessionRef {
  kind: "app";
  sourceServerId: string;
  workspacePath: string;
  sessionId: string;
  workspaceIdentity?: string;
  project?: Project;
}
interface Creation {
  creation: string;
  firstInput: string;
  delivery: string;
  session: SessionRef;
  operation: { session: SessionRef; commandId: string };
}
interface StoredSelection {
  providerId: string;
  modelId: string;
  options?: { reasoningLevel?: string };
}
interface ModelConfigAnchor {
  provider: string;
  model: string;
  thought: string;
}
type AppToolCall = { id?: string; name?: string; input?: Record<string, unknown> };
type AppToolResult = {
  content?: string | Array<{ type: string; text?: string }>;
  is_error?: boolean;
};
type UpstreamRequest = E2ENetworkCaptureRecord & { requestJson: { model?: string } };
const toolId = (key: string) => `toolu_sct09_${key}`;

/** 执行一步真实的 App 工具调用，返回含这次 tool_use 与 tool_result 的 provider 请求。 */
async function act(key: string, intent: string, approval = false): Promise<unknown> {
  await sendV4Prompt(
    `${CASE}_ACTION_${key.toUpperCase()}: ${intent} Use complete identities from the earlier actual tool results. Do not navigate or invent a result. After the tool returns reply exactly SCT09_${key.toUpperCase()}_RETURNED.`,
  );
  if (approval) expect(await approveV4Permission()).toBe(true);
  await waitForV4AssistantMessageContaining(`SCT09_${key.toUpperCase()}_RETURNED`, 90_000);
  await waitForV4Pane((value) => !value.canStop, `SCT09 ${key} caller has not completed`);
  return (await waitForUpstreamNetworkCapture(toolId(key))).requestJson;
}
function resultText(result: AppToolResult): string {
  return typeof result.content === "string"
    ? result.content
    : (result.content?.map((block) => block.text ?? "").join("\n") ?? "");
}
function recordTool(key: string, request: unknown) {
  tools[toolId(key)] = {
    call: appControlToolBlock(request, "tool_use", toolId(key)),
    result: appControlToolBlock(request, "tool_result", toolId(key)),
    parsed: null,
  };
  return tools[toolId(key)]!;
}
/** 期望工具调用失败：读回真实的 is_error 结果，并留给后面的步骤当上下文。 */
async function rejectCreate(key: string, intent: string, model: string) {
  const request = await act(key, intent, true);
  const { call, result } = recordTool(key, request);
  expect((call as AppToolCall).input?.model).toBe(model);
  expect((result as AppToolResult).is_error).toBe(true);
  tools[toolId(key)]!.parsed = resultText(result);
  return resultText(result);
}
function lastUserText(request: unknown): string {
  const messages = (request as { messages?: Array<{ role?: string; content?: unknown }> })
    ?.messages;
  const last = messages?.findLast((message) => message.role === "user");
  if (typeof last?.content === "string") return last.content;
  return Array.isArray(last?.content)
    ? last.content
        .filter((block) => block?.type === "text")
        .map((block) => String(block.text ?? ""))
        .join("\n")
    : "";
}
/**
 * 目标会话的一次模型请求。回放记录带 fixtureId，按它精确定位；没有回放标记时（live）
 * 这条请求的最后一条用户消息就是当时发送的 prompt，调用方的请求不满足这一条。
 */
async function waitForTargetRequest(fixtureId: string, prompt: string) {
  const capturePath = process.env.E2E_PROVIDER_CAPTURE_PATH?.trim();
  if (!capturePath) throw new Error("Upstream e2e capture path is not configured");
  let matched: UpstreamRequest | undefined;
  await browser.waitUntil(
    async () => {
      let artifact: E2ENetworkCaptureArtifact | null = null;
      try {
        artifact = JSON.parse(await readFile(capturePath, "utf-8")) as E2ENetworkCaptureArtifact;
      } catch {
        // 捕获文件在第一个请求之前还不存在。
      }
      matched = artifact?.records
        .filter(
          (record) =>
            record.method === "POST" &&
            record.path.includes("/messages") &&
            record.status === "complete",
        )
        .findLast((record) =>
          record.replay
            ? record.replay.fixtureId === fixtureId
            : lastUserText(record.requestJson) === prompt,
        ) as UpstreamRequest | undefined;
      return Boolean(matched);
    },
    { timeout: 60_000, timeoutMsg: `没有捕获到目标会话的模型请求：${prompt}` },
  );
  if (!matched) throw new Error("目标会话请求捕获记录在等待完成后仍不存在");
  return matched;
}
/** 会话面板锚点：Host 从会话快照的运行时配置解析出的模型与档位，不经过 Composer 草稿。 */
function readModelConfig(): Promise<ModelConfigAnchor> {
  return browser.execute((testId) => {
    const dataset = document.querySelector<HTMLElement>(`[data-testid="${testId}"]`)?.dataset;
    return {
      provider: dataset?.provider ?? "",
      model: dataset?.model ?? "",
      thought: dataset?.thought ?? "",
    };
  }, TID_V4_MODEL_CONFIG);
}
async function waitForModelConfig(expected: ModelConfigAnchor, message: string) {
  let latest: ModelConfigAnchor = { provider: "", model: "", thought: "" };
  await browser.waitUntil(
    async () => {
      latest = await readModelConfig();
      return (
        latest.provider === expected.provider &&
        latest.model === expected.model &&
        latest.thought === expected.thought
      );
    },
    { timeout: 30_000, timeoutMsg: `${message}（当前 ${JSON.stringify(latest)}）` },
  );
  return latest;
}
/** CLI 会话库里的常驻选择，冷恢复读的就是这一条。 */
function readStoredSelection(sessionId: string): StoredSelection | undefined {
  const db = new DatabaseSync(join(getE2EAppDataPaths().storageRoot, "cli", "db", "db.sqlite"), {
    readOnly: true,
  });
  try {
    const row = db
      .prepare(
        "SELECT data FROM session_entry WHERE session_id=? AND type='runtime/model_selection' ORDER BY id DESC LIMIT 1",
      )
      .get(sessionId) as { data: string } | undefined;
    return row ? (JSON.parse(row.data).modelSelection as StoredSelection) : undefined;
  } finally {
    db.close();
  }
}
async function waitForStoredSelection(
  sessionId: string,
  expected: StoredSelection,
  message: string,
) {
  let latest: StoredSelection | undefined;
  await browser.waitUntil(
    async () => {
      latest = readStoredSelection(sessionId);
      return JSON.stringify(latest) === JSON.stringify(expected);
    },
    { timeout: 30_000, timeoutMsg: `${message}（当前 ${JSON.stringify(latest)}）` },
  );
  return latest;
}
async function readTaskCount(): Promise<number> {
  // 只读 Host 的持久组织事实；被测动作全部来自真实 Agent 工具。
  const tree = await callHandoffHost<ProjectTree>(ServiceChannels.Project, "readTree", [{}]);
  return tree.tasks.length;
}
/**
 * 用 CreateSession 新建一个目标会话，并核对这个目标会话第一次上游请求的模型与档位。
 * 创建回执只证明会话建出来了；档位是否生效要看真实请求。
 */
async function createTarget(
  key: string,
  prompt: string,
  model: string | undefined,
  expectedModel: string,
  expectedLevel: string | undefined,
) {
  const request = await act(
    key,
    `Call CreateSession in that project with prompt ${prompt} (step marker ${CASE}_${key.toUpperCase()}). ${
      model ? `Pass model ${model} exactly as written.` : "Do not pass model."
    } Do not pass requestId.`,
    true,
  );
  const { call } = recordTool(key, request);
  expect((call as AppToolCall).input?.model).toBe(model);
  const created = readAppControlToolResult<Creation>(request, toolId(key), tools);
  expect(created).toMatchObject({
    creation: "created",
    firstInput: "accepted",
    delivery: "start_now",
  });
  const record = await waitForTargetRequest(`sct09-target-${key.replace("create_", "")}`, prompt);
  assertUpstreamRequestCapture(record, { expectedText: prompt, model: expectedModel });
  if (expectedLevel) assertUpstreamThoughtLevelCapture(record, expectedLevel);
  return { created, record };
}
async function sendInOpenSession(prompt: string, reply: string) {
  await sendV4Prompt(prompt);
  await waitForV4AssistantMessageContaining(reply, 90_000);
  await waitForV4Pane((value) => !value.canStop, `SCT09 发送 ${prompt} 后会话没有结束`);
}

// 语义见 docs/plugins/extension-host.md §18.1 H10「`$<level>` 选推理档位」。
// 首轮请求由 firstInput 单独携带档位，常驻配置没写成功时首轮也可能通过；所以创建后先查
// 会话快照解析出的配置和 CLI 持久选择，再核对普通续发与冷恢复后的真实请求。
describe(`${CASE}: App CreateSession with an explicit reasoning level`, () => {
  after(async () => {
    if (artifacts) {
      await mkdir(artifacts, { recursive: true });
      await writeFile(
        join(artifacts, "SCT09-reasoning-level.json"),
        JSON.stringify(evidence, null, 2),
      );
      await browser.saveScreenshot(join(artifacts, "SCT09-desktop.png"));
    }
    await restoreHandoffProbes();
    await clearAppData();
  });

  it("keeps the requested level as the session's own, and the default stays the highest", async function () {
    this.timeout(900_000);
    await ensureReadonlyToolFixtureFile();
    await prepareV4ConversationE2E();
    await startDraftFromProject(DEFAULT_WORKSPACE);
    await sendV4Prompt(buildReadonlyToolPrompt(`${CASE}_CALLER`));
    await waitForV4AssistantMessageContaining("upstream-e2e-ok", 90_000);
    await waitForV4Pane(
      (value) => !value.canStop && value.sessionId !== "draft",
      "SCT09 caller missing",
    );
    await installHandoffRpcProbe();
    const tasksBefore = await readTaskCount();
    // 发起会话自己用的就是 Host 的偏好选择：省略 model 时新会话应当按照它创建。
    const preferred = await readModelConfig();

    const projectsRequest = await act("projects", "Call ListProjects with query=ZCodeProject.");
    const projects = readAppControlToolResult<{ projects: Array<{ project: Project }> }>(
      projectsRequest,
      toolId("projects"),
      tools,
    );
    expect(projects.projects).toHaveLength(1);

    // Agent 先从 ListModels 拿到这个模型的档位，再决定后缀。ListModels 回给模型的是文本行。
    const modelsRequest = await act("models", "Call ListModels.");
    const models = recordTool("models", modelsRequest);
    models.parsed = resultText(models.result);
    const catalogLine = resultText(models.result)
      .split("\n")
      .find((line) => line.startsWith(`${CATALOG_MODEL} `));
    expect(catalogLine).toContain(`levels: ${CATALOG_LEVELS.join(",")} (default xhigh)`);
    // 回放目录里同一个模型 id 恰好挂在两个 Provider 下。这是重名断言的前提；夹具变了就在这里
    // 直接失败，不能跳过后面的裸 id 拒绝断言还通过。
    const duplicated = resultText(models.result)
      .split("\n")
      .filter((line) => line.includes(`/${DUPLICATED_MODEL_ID} `)).length;
    expect(duplicated).toBe(2);
    assertions.catalog = { line: catalogLine, duplicatedProviders: duplicated };

    const low = await createTarget(
      "create_low",
      "E2E_SCT09_LOW_TARGET",
      `${CATALOG_MODEL}$low`,
      CATALOG_MODEL_ID,
      "low",
    );
    expect(low.created.session.project).toEqual(projects.projects[0]!.project);

    const omitted = await createTarget(
      "create_omit",
      "E2E_SCT09_OMIT_TARGET",
      undefined,
      preferred.model,
      undefined,
    );

    await createTarget(
      "create_bare",
      "E2E_SCT09_BARE_TARGET",
      `${CATALOG_MODEL_ID}$medium`,
      CATALOG_MODEL_ID,
      "medium",
    );

    // 裸 modelId 在两个 Provider 下都有：不替调用方挑一个，也不发命令。
    const rejected = await rejectCreate(
      "create_bare_dup",
      `Call CreateSession in that project with prompt SCT09_DUP_TARGET (step marker ${CASE}_CREATE_BARE_DUP). Pass model ${DUPLICATED_MODEL_ID}$high exactly as written. Do not pass requestId.`,
      `${DUPLICATED_MODEL_ID}$high`,
    );
    expect(rejected).toContain("Model selection is missing or ambiguous");
    expect(await readTaskCount()).toBe(tasksBefore + 3);
    assertions.duplicatedBareId = { providers: duplicated, result: rejected };

    const highest = await createTarget(
      "create_default",
      "E2E_SCT09_DEFAULT_TARGET",
      CATALOG_MODEL,
      CATALOG_MODEL_ID,
      "xhigh",
    );

    const unknown = await rejectCreate(
      "create_unknown",
      `Call CreateSession in that project with prompt SCT09_UNKNOWN_TARGET (step marker ${CASE}_CREATE_UNKNOWN). Pass model ${CATALOG_MODEL}$ultra exactly as written. Do not pass requestId.`,
      `${CATALOG_MODEL}$ultra`,
    );
    expect(unknown).toContain(`is not a reasoning level of ${CATALOG_MODEL}`);
    expect(unknown).toContain(`Its levels are: ${CATALOG_LEVELS.join(", ")}`);
    // App 侧解析失败在发命令之前，两个被拒绝的请求都不得留下任务。
    await browser.waitUntil(async () => (await readTaskCount()) === tasksBefore + 4, {
      timeout: 30_000,
      timeoutMsg: "SCT09 四个目标会话没有都进入任务列表",
    });
    assertions.unknownLevel = { result: unknown, taskCount: tasksBefore + 4 };

    // 点名的档位成为目标会话自己的配置，并且已持久化：首轮之外它还必须活到续发和冷恢复。
    const lowSelection: StoredSelection = {
      providerId: CATALOG_PROVIDER,
      modelId: CATALOG_MODEL_ID,
      options: { reasoningLevel: "low" },
    };
    const lowConfig: ModelConfigAnchor = {
      provider: CATALOG_PROVIDER,
      model: CATALOG_MODEL_ID,
      thought: "low",
    };
    await selectV4TaskById(low.created.session.sessionId);
    const lowAnchor = await waitForModelConfig(lowConfig, "low 会话的配置不是点名的那一档");
    const lowStored = await waitForStoredSelection(
      low.created.session.sessionId,
      lowSelection,
      "low 会话的常驻选择没有写入 CLI",
    );
    assertions.resident = { anchor: lowAnchor, stored: lowStored };
    await sendInOpenSession("E2E_SCT09_FOLLOWUP", "SCT09_FOLLOWUP_DONE");
    const followup = await waitForTargetRequest("sct09-target-low-followup", "E2E_SCT09_FOLLOWUP");
    assertUpstreamRequestCapture(followup, {
      expectedText: "E2E_SCT09_FOLLOWUP",
      model: CATALOG_MODEL_ID,
    });
    assertUpstreamThoughtLevelCapture(followup, "low");

    // 同一 Host 上另一个会话是 xhigh：来回切换后，low 会话仍是 low。
    await selectV4TaskById(highest.created.session.sessionId);
    await waitForModelConfig(
      { provider: CATALOG_PROVIDER, model: CATALOG_MODEL_ID, thought: "xhigh" },
      "不带后缀创建的会话没有停在最高档",
    );
    await selectV4TaskById(low.created.session.sessionId);
    await waitForModelConfig(lowConfig, "切换到 xhigh 会话再切回后，low 会话的档位变了");
    await selectV4TaskById(omitted.created.session.sessionId);
    const omittedAnchor = await waitForModelConfig(
      { provider: preferred.provider, model: preferred.model, thought: preferred.thought },
      "省略 model 创建的会话没有使用偏好选择",
    );
    assertions.omittedModel = { preferred, anchor: omittedAnchor };

    // 冷恢复：Host 重启后会话配置只能来自持久选择。
    await restartIntoWorkspacePreservingProfile(DEFAULT_WORKSPACE);
    await selectV4TaskById(low.created.session.sessionId);
    const coldAnchor = await waitForModelConfig(lowConfig, "冷恢复后 low 会话的档位变了");
    const coldStored = readStoredSelection(low.created.session.sessionId);
    expect(coldStored).toEqual(lowSelection);
    await sendInOpenSession("E2E_SCT09_COLD_FOLLOWUP", "SCT09_COLD_FOLLOWUP_DONE");
    const cold = await waitForTargetRequest("sct09-target-low-cold", "E2E_SCT09_COLD_FOLLOWUP");
    assertUpstreamRequestCapture(cold, {
      expectedText: "E2E_SCT09_COLD_FOLLOWUP",
      model: CATALOG_MODEL_ID,
    });
    assertUpstreamThoughtLevelCapture(cold, "low");
    assertions.coldResume = { anchor: coldAnchor, stored: coldStored };
  });
});
