// PLM-EXT-H10L：扩展经 ctx.sessions.* 使用档位后缀（docs/plugins/extension-host.md §18.1 H10）。
// 隔离 HOME：
// - 复用 PLM-EXT-P3C 的纯 JS fixture 扩展 e2e-ext-writes：状态栏命令按步骤文件执行 ctx.sessions.*，
//   结果或错误码写日志。授权记录预先写进隔离 HOME 的 grants.json。
// - 模型用 replay（plugin-extension-sessions-reasoning-level.json）：首轮停在受控流闸门上，其余各一次回复。
// - 目标模型是四档目录模型 e2e-claude-runtime-catalog/claude-opus-4-8，所选档位会写进上游请求参数。
// 运行时证据：扩展日志、上游请求捕获、会话配置锚点、CLI 持久选择、桌面 DOM、截图。
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { EXTENSION_SESSION_CONSENT_REVISION } from "@zcode/shared/extension-host";
import { TID_V4_MODEL_CONFIG } from "@zcode/shared/test-ids";
import { DEFAULT_WORKSPACE, clearAppData, getE2EAppDataPaths } from "#e2e/helpers/desktop-app";
import { resolveE2EStorageRoot } from "#e2e/helpers/e2e-runtime-paths";
import { restartIntoWorkspacePreservingProfile } from "#e2e/helpers/model-provider-restart-runtime";
import {
  clickSlot,
  createExtensionLog,
  waitForSlot,
  writePluginDirsConfig,
} from "#e2e/helpers/extension-host-views";
import { releaseControlledReplay, waitForControlledReplay } from "#e2e/helpers/controlled-replay";
import { restoreHandoffProbes } from "#e2e/helpers/remote-project-handoff-probe";
import {
  prepareV4ConversationE2E,
  waitForV4AssistantMessageContaining,
  waitForV4Pane,
} from "#e2e/helpers/v4-conversation";
import {
  requirePluginManualReview,
  setPluginPresentation,
} from "#e2e/helpers/plugin-management-lifecycle";
import type {
  E2ENetworkCaptureArtifact,
  E2ENetworkCaptureRecord,
} from "#e2e/helpers/network-capture-proxy";
import {
  assertUpstreamRequestCapture,
  assertUpstreamThoughtLevelCapture,
} from "#e2e/helpers/upstream-capture";

// WDIO 以 packages/desktop 为 cwd；按 cwd 解析，转正移动 spec 后路径不变。
const FIXTURE_ROOT = resolve(process.cwd(), "test/e2e/fixtures/fs/plugins/plugin-extension-writes");
const PLUGIN = "e2e-ext-writes";
const PLUGIN_ID = `${PLUGIN}@inline`;
const SLOT_ITEM = `${PLUGIN_ID}/run`;
// E2E 目录里唯一把四档写进请求参数的模型（wdio.conf 的 runtime catalog provider）。
const CATALOG_PROVIDER = "e2e-claude-runtime-catalog";
const MODEL_ID = "claude-opus-4-8";
const MODEL = `${CATALOG_PROVIDER}/${MODEL_ID}`;
const BUSY_PROMPT = "E2E_EXTL_BUSY: start a long reply.";
const BUSY_REPLY = "E2E_EXTL_BUSY_DONE";
const QUEUED_PROMPT = "E2E_EXTL_LOW_QUEUED: reply with the queued marker.";
const QUEUED_REPLY = "E2E_EXTL_LOW_QUEUED_DONE";
const IDLE_PROMPT = "E2E_EXTL_LOW_IDLE: reply with the idle marker.";
const IDLE_REPLY = "E2E_EXTL_LOW_IDLE_DONE";
const RESIDENT_PROMPT = "E2E_EXTL_RESIDENT: reply with the resident marker.";
const RESIDENT_REPLY = "E2E_EXTL_RESIDENT_DONE";
// 这条输入不该存在，所以不带 E2E_ 标记：夹具校验会要求每个标记都有应答。
const BAD_PROMPT = "EXTL_BAD_LEVEL must never run.";
const artifacts = process.env.ZCODE_E2E_ARTIFACT_DIR ?? process.cwd();

interface SessionRef {
  kind: "app";
  sourceServerId: string;
  workspacePath: string;
  sessionId: string;
  workspaceIdentity?: string;
  project?: { kind: "app"; sourceServerId: string; projectId: string };
}
interface Op {
  name: string;
  input: Record<string, unknown>;
}
interface OpResult {
  ok?: Record<string, unknown> & {
    session?: SessionRef;
    requestId?: string;
    admission?: string;
    delivery?: string;
    creation?: string;
    messages?: Array<{ id: string; role: string; text: string }>;
  };
  error?: string;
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
type UpstreamRequest = E2ENetworkCaptureRecord & { requestJson: { model?: string } };

const evidence: Record<string, unknown> = {};
const log = createExtensionLog();
let seq = 0;

function fixturesDir(): string {
  return join(getE2EAppDataPaths().homeDir, "fixtures", "extension-writes");
}
function extensionsDataPath(...parts: string[]): string {
  return join(resolveE2EStorageRoot(), "v2", "extensions", ...parts);
}

/** 与 PLM-EXT-P3C 相同的装配：fixture 插件进 plugins.dirs，授权记录预先写好。 */
async function seedPlugin(): Promise<void> {
  const target = fixturesDir();
  await mkdir(target, { recursive: true });
  await cp(join(FIXTURE_ROOT, PLUGIN), join(target, PLUGIN), { recursive: true, force: true });
  await writePluginDirsConfig([join(target, PLUGIN)], [PLUGIN_ID]);
  await mkdir(extensionsDataPath(), { recursive: true });
  await writeFile(
    extensionsDataPath("grants.json"),
    JSON.stringify({
      version: 1,
      plugins: {
        [PLUGIN_ID]: {
          grants: ["sessions.write"],
          consentedVersion: "1.0.0",
          consentedAt: Date.now(),
          consentRevision: EXTENSION_SESSION_CONSENT_REVISION,
        },
      },
    }),
  );
}

/** 写步骤文件，点状态栏命令，等这一步执行完，按操作序号返回结果（日志里的 JSON 与错误码）。 */
async function runStep(label: string, ops: Op[]): Promise<OpResult[]> {
  seq += 1;
  const current = seq;
  await writeFile(
    join(fixturesDir(), "e2e-ext-writes-step.json"),
    JSON.stringify({ seq: current, ops }),
  );
  const from = (await log.lines()).length;
  await waitForSlot(SLOT_ITEM, (slot) => slot.text.includes("E2E writes"), "the run slot");
  await clickSlot(SLOT_ITEM);
  let finished = "";
  await browser.waitUntil(
    async () => {
      finished =
        (await log.lines())
          .slice(from)
          .find((line) => line.includes(`E2E_WRITES_DONE seq=${current}`)) ?? "";
      return Boolean(finished);
    },
    { timeout: 120000, timeoutMsg: `${label}: the extension should finish step ${current}` },
  );
  const lines = (await log.lines()).slice(from);
  const results = ops.map((_op, index): OpResult => {
    const marker = `E2E_WRITES_RESULT seq=${current} index=${index} `;
    const line = lines.find((entry) => entry.includes(marker)) ?? "";
    const ok = /\bok=(.*)$/.exec(line)?.[1];
    const error = /\berror=(\S+)/.exec(line)?.[1];
    return {
      ...(ok !== undefined ? { ok: JSON.parse(ok) as OpResult["ok"] } : {}),
      ...(error ? { error } : {}),
    };
  });
  evidence[`step-${current}-${label}`] = results;
  return results;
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
 * 这条请求的最后一条用户消息就是当时发送的 prompt。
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
/** CLI 会话库里的常驻选择：单轮覆盖不得改写它。 */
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
async function waitForIdle(sessionId: string, message: string) {
  await waitForV4Pane(
    (snapshot) => snapshot.sessionId === sessionId && !snapshot.canStop,
    message,
    60000,
  );
}

// H10：sendToSession 的 model 只作用于这一条输入，不改会话的常驻选择。创建回执和接纳回执都不证明
// 档位生效，所以每条输入都核对它自己的上游请求参数。
describe("PLM-EXT-H10L 扩展 sendToSession 的 model 带档位后缀", () => {
  after(async () => {
    await writeFile(
      join(artifacts, "plm-ext-h10l-evidence.json"),
      JSON.stringify(evidence, null, 2),
    ).catch(() => undefined);
    await restoreHandoffProbes().catch(() => undefined);
    await clearAppData();
  });

  it("applies $<level> to that input only, queued or immediate, and leaves the session's own level", async function () {
    this.timeout(900000);
    requirePluginManualReview();
    expect(process.env.E2E_PROVIDER_CAPTURE_MODE).toBe("replay");
    await seedPlugin();
    await restartIntoWorkspacePreservingProfile(DEFAULT_WORKSPACE, {
      afterElectronProcessExit: async () => {
        await log.mark();
      },
    });
    await prepareV4ConversationE2E();
    await setPluginPresentation({ locale: "zh-CN", theme: "zai-light", width: 1400, height: 900 });
    await log.waitFor(
      (line) => line.includes(`E2E_WRITES_ACTIVATED plugin=${PLUGIN_ID}`),
      "the write fixture should activate",
      90000,
    );

    const [projects] = await runStep("projects", [
      { name: "listProjects", input: { query: "ZCodeProject" } },
    ]);
    const project = (
      projects!.ok as { projects: Array<{ project: NonNullable<SessionRef["project"]> }> }
    ).projects[0]!.project;

    // 新建：常驻档位也是经后缀点名的 high。首轮停在闸门上，会话保持忙碌。
    const [created] = await runStep("create", [
      {
        name: "createSession",
        input: { project, prompt: BUSY_PROMPT, model: `${MODEL}$high` },
      },
    ]);
    expect(created!.ok).toMatchObject({
      creation: "created",
      firstInput: "accepted",
      delivery: "start_now",
    });
    const sessionId = created!.ok!.session!.sessionId;
    await runStep("open", [{ name: "openSession", input: { sessionId } }]);
    await waitForV4Pane(
      (snapshot) => snapshot.sessionId === sessionId,
      "the desktop should open the plugin session",
      30000,
    );
    await waitForControlledReplay("ext-level-busy");
    const resident: StoredSelection = {
      providerId: CATALOG_PROVIDER,
      modelId: MODEL_ID,
      options: { reasoningLevel: "high" },
    };
    const residentAnchor: ModelConfigAnchor = {
      provider: CATALOG_PROVIDER,
      model: MODEL_ID,
      thought: "high",
    };
    evidence.residentAtCreate = {
      anchor: await waitForModelConfig(residentAnchor, "新建会话的常驻档位不是 high"),
      stored: await waitForStoredSelection(sessionId, resident, "常驻选择没有写入 CLI"),
    };

    // 忙时：带 $low 的输入应当入队，等当前轮结束才执行。
    const [queued, bad] = await runStep("queued-low-and-bad", [
      {
        name: "sendToSession",
        input: { sessionId, prompt: QUEUED_PROMPT, model: `${MODEL}$low` },
      },
      { name: "sendToSession", input: { sessionId, prompt: BAD_PROMPT, model: `${MODEL}$ultra` } },
    ]);
    expect(queued!.ok).toMatchObject({ admission: "accepted", delivery: "queued" });
    // App 侧解析失败在发命令之前：没有接纳回执，只有一个错误。线上错误码写作连字符形式。
    expect(bad!.ok).toBeUndefined();
    expect(bad!.error).toBe("invalid-input");
    evidence.rejected = { error: bad!.error };

    // 放行：忙碌轮先结束，入队的 low 输入随后执行。
    await releaseControlledReplay("ext-level-busy");
    await waitForV4AssistantMessageContaining(BUSY_REPLY, 90000);
    await waitForV4AssistantMessageContaining(QUEUED_REPLY, 90000);
    await waitForIdle(sessionId, "the queued low input should finish");
    const busyRequest = await waitForTargetRequest("ext-level-busy", BUSY_PROMPT);
    assertUpstreamRequestCapture(busyRequest, { expectedText: BUSY_PROMPT, model: MODEL_ID });
    assertUpstreamThoughtLevelCapture(busyRequest, "high");
    const queuedRequest = await waitForTargetRequest("ext-level-low-queued", QUEUED_PROMPT);
    assertUpstreamRequestCapture(queuedRequest, { expectedText: QUEUED_PROMPT, model: MODEL_ID });
    assertUpstreamThoughtLevelCapture(queuedRequest, "low");

    // 单轮 low 没有改写常驻选择：会话面板仍显示 high。
    await waitForModelConfig(residentAnchor, "单轮 low 输入之后，会话的常驻档位变了");

    // 空闲时：带 $low 的输入立即执行，同样用 low。
    const [idle] = await runStep("idle-low", [
      {
        name: "sendToSession",
        input: { sessionId, prompt: IDLE_PROMPT, model: `${MODEL}$low` },
      },
    ]);
    expect(idle!.ok).toMatchObject({ admission: "accepted", delivery: "start_now" });
    await waitForV4AssistantMessageContaining(IDLE_REPLY, 90000);
    await waitForIdle(sessionId, "the idle low input should finish");
    const idleRequest = await waitForTargetRequest("ext-level-low-idle", IDLE_PROMPT);
    assertUpstreamRequestCapture(idleRequest, { expectedText: IDLE_PROMPT, model: MODEL_ID });
    assertUpstreamThoughtLevelCapture(idleRequest, "low");

    // 之后省略 model：回到会话自己的常驻 high。
    const [plain] = await runStep("resident", [
      { name: "sendToSession", input: { sessionId, prompt: RESIDENT_PROMPT } },
    ]);
    expect(plain!.ok).toMatchObject({ admission: "accepted", delivery: "start_now" });
    await waitForV4AssistantMessageContaining(RESIDENT_REPLY, 90000);
    await waitForIdle(sessionId, "the resident input should finish");
    const residentRequest = await waitForTargetRequest("ext-level-resident", RESIDENT_PROMPT);
    assertUpstreamRequestCapture(residentRequest, {
      expectedText: RESIDENT_PROMPT,
      model: MODEL_ID,
    });
    assertUpstreamThoughtLevelCapture(residentRequest, "high");
    evidence.afterAll = {
      anchor: await waitForModelConfig(residentAnchor, "全部输入结束后，会话的常驻档位变了"),
      stored: await waitForStoredSelection(sessionId, resident, "常驻选择被单轮覆盖改写"),
    };

    // 非法档位没有留下输入：会话里只有四条用户消息，都不含那条 BAD 输入。
    const [history] = await runStep("history", [
      { name: "readSession", input: { sessionId, view: "messages", limit: 200 } },
    ]);
    const userTexts = (history!.ok!.messages ?? [])
      .filter((message) => message.role === "user")
      .map((message) => message.text);
    evidence.userTexts = userTexts;
    expect(userTexts).toEqual([BUSY_PROMPT, QUEUED_PROMPT, IDLE_PROMPT, RESIDENT_PROMPT]);
    await browser.saveScreenshot(join(artifacts, "PLM-EXT-H10L-desktop.png"));
  });
});
