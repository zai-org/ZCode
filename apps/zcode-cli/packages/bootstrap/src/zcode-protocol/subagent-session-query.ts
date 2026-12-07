import { Buffer } from "node:buffer";
import {
  createSessionId,
  SessionEventType,
  selectActiveConversationBranch,
  type BackgroundTaskInfo,
  type MessageWithParts,
  type SessionEvent,
  type SessionInfo,
  type SessionProjection,
  type ToolPart,
  STREAM_RECOVERY_DISCARDED_ERROR_NAME,
} from "@zcode/contracts";
import {
  hasStructuredSubagentFacts,
  readLegacySubagentRunMetadata,
  readSubagentRunMetadata,
  type SubagentRunMetadata,
} from "@zcode/core";
import type { ZCodeSessionEndedSubagent, ZCodeSessionRunningSubagent } from "@zcode/shared";

const SUBAGENT_TOOL_NAMES = new Set(["Agent", "Task", "subagent"]);
const CANCELLATION_PATTERN = /abort|cancel|interrupt|stop/i;
const BACKGROUND_LAUNCH_ACK_PREFIX = "Async agent launched successfully.";

interface SubagentCandidate {
  parentMessageIds?: string[];
  agentId?: string;
  childSessionId: string;
  /** 父 tool part 记录的是后台启动（part.metadata.background；旧 part 是 launch ACK 前缀）：它的 completed 只表示「已启动」，不是 child 的终态。 */
  launchAcknowledged: boolean;
  /** 父 tool part 没有本次新增的结构化事实（升级前写下），按原来的方式读 launch ACK 文本。 */
  legacyReceipt: boolean;
  /** 后台启动时定下的输出文件（part.metadata.outputFile；旧 part 取 launch ACK 的 output_file；metadata.json 在同一目录）。 */
  outputFile?: string;
  output: Record<string, unknown> | null;
  part: ToolPart;
  subagentType: string;
  summary?: string;
  startedAt?: number;
  stoppedAt?: number;
  stoppedStatus?: "success" | "failed" | "cancelled";
  title: string;
}

interface SubagentEventRelation {
  agentId?: string;
  childSessionId?: string;
  description?: string;
  startedAt?: number;
  stoppedAt?: number;
  stoppedStatus?: "success" | "failed" | "cancelled";
  subagentType?: string;
  summary?: string;
}

export interface SessionSubagentProjection {
  revision: number;
  running: ZCodeSessionRunningSubagent[];
  ended: ZCodeSessionEndedSubagent[];
}

export interface ProjectSessionSubagentsInput {
  revision: number;
  parentSession: SessionInfo;
  messages: readonly MessageWithParts[];
  childSessionsById: ReadonlyMap<string, SessionInfo>;
  childMessagesById: ReadonlyMap<string, readonly MessageWithParts[]>;
  childProjectionsById: ReadonlyMap<string, SessionProjection>;
  parentProjection?: SessionProjection;
  parentEvents?: readonly SessionEvent[];
  /**
   * 父会话当前 runtime 的登记表里是否有该 agent 的任务记录（`runtime.hasRuntimeTask`，任何状态都算有，
   * SendMessage 冷恢复失败后写回的占位快照不算；取不到父会话 record 时恒为 false）。给出时它是「当前 runtime
   * 没有这个任务的活事实」的判据，只用于后台启动的 Agent：登记表里没有记录就是上一代 runtime 的遗留，
   * 不再算 running，终态读 metadata.json，读不到标 lost。进程重启和同一进程里会话 runtime 被常驻池回收后
   * 重建是同一条规则。
   */
  hasRuntimeTask?: (agentId: string) => boolean;
  /**
   * 当前 runtime 进程的启动时间（`performance.timeOrigin`）。没有给出 hasRuntimeTask 时，启动早于本进程、
   * 且本进程没有任何活事实的 Agent 判为上一代 runtime 的遗留，不再算 running；给出了 hasRuntimeTask 时，
   * 只有不走登记表分支的 Agent（前台 Agent）用它。两者都没有时不做该判断。
   */
  runtimeStartedAt?: number;
  /**
   * 上一代 runtime 遗留候选的 metadata.json（按 childSessionId），由异步层用
   * `loadPreviousRuntimeRunMetadata` 预读。它是唯一跨 runtime 实例保留的终态：登记表里没有任务时读不到
   * 内存里的 SubagentStopped，被停止、失败或完成的 Agent 只能从这里认出来。
   */
  previousRuntimeRunMetadata?: ReadonlyMap<string, SubagentRunMetadata>;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function stringField(source: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = nonEmptyString(source[key]);
    if (value) return value;
  }
  return undefined;
}

function parseJsonObject(value: string | undefined): Record<string, unknown> | null {
  if (!value) return null;
  try {
    return asRecord(JSON.parse(value) as unknown);
  } catch {
    return null;
  }
}

// 只给没有结构化事实的旧 part 用：与引入 part.metadata 事实之前的读法一模一样。
function agentIdFromLaunchAcknowledgement(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return nonEmptyString(value.match(/(?:^|\n)agentId:\s*([^\s(]+)/)?.[1]);
}

function contentBlocksToText(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined;
  const text = value
    .map((block) => nonEmptyString(asRecord(block).text))
    .filter((item): item is string => Boolean(item))
    .join("\n\n");
  return text || undefined;
}

function subagentEventRelations(
  events: readonly SessionEvent[] | undefined,
): ReadonlyMap<string, SubagentEventRelation> {
  const relations = new Map<string, SubagentEventRelation>();
  for (const event of events ?? []) {
    if (
      event.type !== SessionEventType.SubagentSpawned &&
      event.type !== SessionEventType.SubagentStopped
    ) {
      continue;
    }
    const payload = asRecord(event.payload);
    const parentToolCallId = stringField(payload, "parentToolCallId");
    if (!parentToolCallId) continue;
    const current = relations.get(parentToolCallId) ?? {};
    if (event.type === SessionEventType.SubagentSpawned) {
      relations.set(parentToolCallId, {
        ...current,
        agentId: stringField(payload, "agentId") ?? current.agentId,
        childSessionId: stringField(payload, "childSessionId") ?? current.childSessionId,
        description: stringField(payload, "description", "prompt") ?? current.description,
        startedAt: event.timestamp.getTime(),
        subagentType: stringField(payload, "agentType") ?? current.subagentType,
      });
      continue;
    }
    const status = stringField(payload, "status");
    relations.set(parentToolCallId, {
      ...current,
      agentId: stringField(payload, "agentId") ?? current.agentId,
      childSessionId: stringField(payload, "childSessionId") ?? current.childSessionId,
      stoppedAt: event.timestamp.getTime(),
      stoppedStatus:
        status === "cancelled" || status === "stopped"
          ? "cancelled"
          : status === "failed" || status === "error"
            ? "failed"
            : "success",
      summary:
        stringField(payload, "summaryText", "result", "error", "description") ?? current.summary,
    });
  }
  return relations;
}

function activeBranchMessages(
  session: SessionInfo,
  messages: readonly MessageWithParts[],
): MessageWithParts[] {
  return selectActiveConversationBranch(messages, {
    branchCutAfterMessageId: session.revert?.branchCutAfterMessageID,
    rewindCreatedMessageId: session.revert?.createdMessageID,
    rewindKeptMessageIds: session.revert?.keptMessageIDs,
    rewindTargetMessageId: session.revert?.targetMessageID,
  });
}

function candidateFromToolPart(
  part: ToolPart,
  relation?: SubagentEventRelation,
): SubagentCandidate | null {
  if (!SUBAGENT_TOOL_NAMES.has(part.tool)) return null;
  const completedOutput =
    part.state.status === "completed" ? nonEmptyString(part.state.output) : undefined;
  const output = parseJsonObject(completedOutput);
  const input = asRecord(part.state.input);
  const stateMetadata = "metadata" in part.state ? asRecord(part.state.metadata) : {};
  const metadata = { ...asRecord(part.metadata), ...stateMetadata };
  // 修复原因（2026-11-10）：原来按启动回执前缀判断后台启动、用正则从回执文本里取 agentId 与 output_file；
  // 文本格式会变、超长会被截断，父代理没有 Read / Bash 时回执不带 output_file 行。现在结算把身份与后台
  // 启动事实写进 part.metadata（agentId / childSessionId / outputFile 一起写，后台再加 background），先读它们。
  // 修复原因（2026-11-11，!3624 评审 CR-01）：升级前写下的旧 part 没有这些字段，只读结构化字段时旧 Agent
  // 在子会话目录里不再列出；没有这些字段时按原来的逻辑读回执文本，与之前一模一样。
  const legacyReceipt = !hasStructuredSubagentFacts(part.metadata);
  const agentId = legacyReceipt
    ? (stringField(output ?? {}, "agentId") ??
      agentIdFromLaunchAcknowledgement(completedOutput) ??
      stringField(metadata, "agentId") ??
      relation?.agentId)
    : (stringField(metadata, "agentId") ??
      stringField(output ?? {}, "agentId") ??
      relation?.agentId);
  const childSessionId =
    stringField(output ?? {}, "childSessionId") ??
    stringField(metadata, "childSessionId") ??
    relation?.childSessionId ??
    (agentId ? createSessionId(`subagent_${agentId}`) : undefined);
  if (!childSessionId) return null;
  const title =
    stringField(output ?? {}, "description") ??
    stringField(input, "description") ??
    stringField(metadata, "description") ??
    relation?.description ??
    stringField(input, "prompt") ??
    "Subagent";
  const launchAcknowledged = legacyReceipt
    ? completedOutput?.startsWith(BACKGROUND_LAUNCH_ACK_PREFIX) === true
    : part.state.status === "completed" && metadata.background === true;
  const outputFile = !launchAcknowledged
    ? undefined
    : legacyReceipt
      ? // 取到行尾：Windows 的用户目录可能带空格。
        nonEmptyString(completedOutput?.match(/(?:^|\n)output_file:[ \t]*([^\r\n]+)/)?.[1]?.trim())
      : stringField(metadata, "outputFile");
  return {
    childSessionId,
    launchAcknowledged,
    legacyReceipt,
    ...(outputFile ? { outputFile } : {}),
    part,
    output,
    agentId: agentId ?? part.callID,
    subagentType:
      stringField(output ?? {}, "agentType") ??
      stringField(metadata, "agentType") ??
      relation?.subagentType ??
      stringField(input, "subagent_type", "agent", "agentType") ??
      "subagent",
    title,
    summary:
      contentBlocksToText(output?.content) ??
      stringField(output ?? {}, "result", "summary") ??
      (part.state.status === "error" ? nonEmptyString(part.state.error) : undefined) ??
      relation?.summary,
    ...(relation?.startedAt !== undefined ? { startedAt: relation.startedAt } : {}),
    ...(relation?.stoppedAt !== undefined ? { stoppedAt: relation.stoppedAt } : {}),
    ...(relation?.stoppedStatus ? { stoppedStatus: relation.stoppedStatus } : {}),
  };
}

function collectCandidates(
  session: SessionInfo,
  messages: readonly MessageWithParts[],
  parentEvents?: readonly SessionEvent[],
): SubagentCandidate[] {
  const candidates = new Map<string, SubagentCandidate>();
  const relations = subagentEventRelations(parentEvents);
  for (const message of activeBranchMessages(session, messages)) {
    for (const part of message.parts) {
      if (part.type !== "tool") continue;
      const candidate = candidateFromToolPart(part, relations.get(part.callID));
      if (candidate) {
        const previous = candidates.get(candidate.childSessionId);
        candidates.set(candidate.childSessionId, {
          ...candidate,
          parentMessageIds: [
            ...new Set([...(previous?.parentMessageIds ?? []), String(message.info.id)]),
          ],
        });
      }
    }
  }
  return [...candidates.values()];
}

/** 与身份候选共用解析和活动分支筛选，不能用投影行是否存在代替持久来源。 */
export function collectSubagentParentMessageIds(
  session: SessionInfo,
  messages: readonly MessageWithParts[],
  parentEvents?: readonly SessionEvent[],
): Record<string, string[]> {
  return Object.fromEntries(
    collectCandidates(session, messages, parentEvents).map((candidate) => [
      candidate.childSessionId,
      candidate.parentMessageIds ?? [],
    ]),
  );
}

export function collectSubagentChildSessionIds(
  session: SessionInfo,
  messages: readonly MessageWithParts[],
  parentEvents?: readonly SessionEvent[],
): string[] {
  return collectCandidates(session, messages, parentEvents).map(
    (candidate) => candidate.childSessionId,
  );
}

function lastChildOutcome(messages: readonly MessageWithParts[] | undefined): {
  endedAt?: number;
  status?: "success" | "failed" | "cancelled";
  summary?: string;
} {
  if (!messages || messages.length === 0) return {};
  const assistantMessages = messages.filter((message) => message.info.role === "assistant");
  const last = assistantMessages.at(-1);
  if (!last || last.info.role !== "assistant") return {};
  // stream recovery 作废的半截 assistant 带 error 落盘，但子会话紧接着会从锚点
  // 重发；它是最后一条只说明恢复仍在进行或进程已退出，都不是「子会话失败」的终态。
  if (last.info.error && last.info.error.name === STREAM_RECOVERY_DISCARDED_ERROR_NAME) {
    return {};
  }
  const text = last.parts
    .flatMap((part) => (part.type === "text" && part.ignored !== true ? [part.text.trim()] : []))
    .filter(Boolean)
    .join("\n\n");
  const errorName = last.info.error?.name;
  const errorSummary = last.info.error
    ? (stringField(last.info.error.data ?? {}, "message", "error", "detail") ?? errorName)
    : undefined;
  const hasToolRound = last.parts.some((part) => part.type === "tool");
  return {
    ...(last.info.time.completed ? { endedAt: last.info.time.completed } : {}),
    ...(text || errorSummary ? { summary: text || errorSummary } : {}),
    ...(errorName
      ? { status: CANCELLATION_PATTERN.test(errorName) ? "cancelled" : "failed" }
      : // Bug 根因：assistant 发出 tool call 后，该 model step 也会写 completed/finish；
        // 但 child session 仍在执行 Bash 等工具，不能把“本轮结束”当成“子会话终态”。
        // 只有不含 tool part 的最终 assistant message 才能提供成功 outcome。
        !hasToolRound && (last.info.time.completed || last.info.finish)
        ? { status: "success" }
        : {}),
  };
}

function findBackgroundTask(
  projection: SessionProjection | undefined,
  candidate: SubagentCandidate,
): BackgroundTaskInfo | undefined {
  return projection?.backgroundTasks.find(
    (task) =>
      task.taskKind === "subagent" &&
      (task.childSessionId === candidate.childSessionId ||
        task.toolCallId === candidate.part.callID ||
        task.taskId === candidate.agentId),
  );
}

/**
 * 上一代 runtime 进程启动、且之后再没有活动的 Agent。child 只在启动它的进程里运行，进程退出
 * （崩溃、被杀）后不可能仍在跑；新进程的 registry 是空的，持久化的 launch ACK / running part
 * 又不会被改写，旧逻辑因此把它们永久显示成 running（停止按钮也找不到目标）。
 * 在本进程里被 SendMessage 恢复过的 Agent 带本进程的 spawn 事件，startedAt 晚于进程启动；
 * child session 在本进程启动后仍有更新时（另一个进程正在跑它）同样不判为遗留。
 * 这是时间判据自己的定义：给出 hasRuntimeTask 时后台 Agent 不走它，改看登记表（见 isFromPreviousRuntime）。
 */
function candidateLaunchedAt(candidate: SubagentCandidate): number | undefined {
  return (
    candidate.startedAt ??
    ("time" in candidate.part.state ? candidate.part.state.time.start : undefined)
  );
}

function isFromPreviousRuntime(input: {
  candidate: SubagentCandidate;
  childSession: SessionInfo;
  hasRuntimeTask?: (agentId: string) => boolean;
  runtimeStartedAt?: number;
}): boolean {
  // 修复原因（2026-11-24）：原来只按进程启动时间判断遗留。进程不变、父会话 runtime 被常驻池回收后
  // 重建时，登记表同样是空的，却不按遗留处理，已停止的后台 Agent 被启动回执判回 running。
  // 现在，后台启动的 Agent 以调用方给出的登记表为准：没有它的任务记录就是遗留。前台 Agent 的 part 在会话
  // 被回收时已经结算，不在这里判，仍只按下面的时间判据。
  const agentId = input.candidate.agentId;
  if (input.candidate.launchAcknowledged && agentId !== undefined && input.hasRuntimeTask) {
    return !input.hasRuntimeTask(agentId);
  }
  if (input.runtimeStartedAt === undefined) return false;
  const launchedAt = candidateLaunchedAt(input.candidate);
  return (
    launchedAt !== undefined &&
    launchedAt < input.runtimeStartedAt &&
    input.childSession.time.updated < input.runtimeStartedAt
  );
}

function runningStatus(input: {
  background?: BackgroundTaskInfo;
  candidate: SubagentCandidate;
  childOutcome: ReturnType<typeof lastChildOutcome>;
  childProjection?: SessionProjection;
  fromPreviousRuntime: boolean;
  parentProjection?: SessionProjection;
}): ZCodeSessionRunningSubagent["status"] | undefined {
  if (input.background?.status === "running") {
    // parked 的后台子代理也报 running：本查询的 schema 是 strict，status 新值和新字段都会让旧桌面拒收
    // （07-subagent.md「子代理自己的后台工作」）。
    return input.background.blocked ? "blocked" : "running";
  }
  if (input.childProjection?.status === "waiting") return "waiting";
  if (input.childProjection?.status === "running") return "running";
  // async Agent 的父 tool part 在 launch ACK 后立即标成 completed，
  // partial parent projection 又可能暂时不带仍运行的 background task。此时仅按
  // tool part 会把 child 误判为 ended，并在 cold seed 时清空 V4 running 行。
  // child 还没有终态输出、spawn relation 也没有 stop 时，后台启动事实本身
  // 是可恢复的 running 事实；真实终态仍由 background/child projection/outcome 优先。
  // 修复原因：这里原来读原始输入的 run_in_background === true。Agent 总在后台运行后输入里没有
  // 这个字段，冷启动 seed 时运行中的后台子代理被判为已结束；现在读结构化的后台启动事实。
  // 已知且接受的边界：启动回执返回前的毫秒级窗口里 launchAcknowledged 仍为 false，此时交给下面的
  // 父 projection 判断；旧逻辑在这个窗口会把启动失败也判成 running。
  if (
    input.candidate.launchAcknowledged &&
    input.background === undefined &&
    input.childProjection === undefined &&
    input.candidate.stoppedStatus === undefined &&
    input.childOutcome.status === undefined &&
    !input.fromPreviousRuntime
  ) {
    return "running";
  }
  if (
    input.parentProjection?.activeToolCalls.some(
      (tool) =>
        tool.toolCallId === input.candidate.part.callID &&
        (tool.status === "pending" || tool.status === "running"),
    )
  ) {
    return "running";
  }
  return input.parentProjection &&
    !input.fromPreviousRuntime &&
    (input.candidate.part.state.status === "pending" ||
      input.candidate.part.state.status === "running")
    ? "running"
    : undefined;
}

function terminalBackgroundStatus(
  task: BackgroundTaskInfo | undefined,
): ZCodeSessionEndedSubagent["status"] | undefined {
  switch (task?.status) {
    case "completed":
      return "success";
    case "cancelled":
      return "cancelled";
    case "failed":
    case "timed_out":
    case "spawn_error":
      return "failed";
    case "lost":
      return "lost";
    default:
      return undefined;
  }
}

/**
 * 上一代进程退出时 metadata.json 的状态映射到子代理目录的状态。running 不是终态，交给后面的判断。
 * parked（07-subagent.md「子代理自己的后台工作」）标 lost：这次运行没有结束，child 最后一条回复可能是
 * parked 前那一轮的完成回复，不能据此判 success。
 */
function runMetadataEndedStatus(
  metadata: SubagentRunMetadata | undefined,
): ZCodeSessionEndedSubagent["status"] | undefined {
  switch (metadata?.status) {
    case "completed":
      return "success";
    case "failed":
      return "failed";
    case "stopped":
      return "cancelled";
    case "parked":
      return "lost";
    default:
      return undefined;
  }
}

function endedStatus(input: {
  background?: BackgroundTaskInfo;
  candidate: SubagentCandidate;
  childOutcome: ReturnType<typeof lastChildOutcome>;
  childProjection?: SessionProjection;
  fromPreviousRuntime: boolean;
  runMetadata?: SubagentRunMetadata;
}): ZCodeSessionEndedSubagent["status"] {
  const backgroundStatus = terminalBackgroundStatus(input.background);
  if (backgroundStatus) return backgroundStatus;
  if (input.childProjection?.status === "error") return "failed";
  if (input.childProjection?.status === "completed") return "success";
  if (input.candidate.part.state.status === "error") {
    return CANCELLATION_PATTERN.test(input.candidate.part.state.error) ? "cancelled" : "failed";
  }
  if (input.candidate.stoppedStatus) return input.candidate.stoppedStatus;
  // 上一代进程写下的终态（正常关闭时的统一停止、失败、完成）只在 metadata.json 里跨进程保留，
  // 与恢复时的对账同一事实源（!3562 评审第二轮 CR-01）。
  const metadataStatus = input.fromPreviousRuntime
    ? runMetadataEndedStatus(input.runMetadata)
    : undefined;
  if (metadataStatus) return metadataStatus;
  // 上一代进程退出时没有写下终态：后台 Agent 的 launch ACK 也是 completed，不能据此判 success。
  // 排在已知终态（child projection、工具错误、SubagentStopped、metadata.json）之后，只补「没有任何
  // 终态」的情况，不覆盖它们（!3562 评审 SG-01）。
  if (input.fromPreviousRuntime && input.childOutcome.status === undefined) return "lost";
  const outputStatus = stringField(input.candidate.output ?? {}, "status");
  if (outputStatus === "cancelled" || outputStatus === "stopped") return "cancelled";
  if (outputStatus === "failed" || outputStatus === "error") return "failed";
  // 后台启动记录（part.metadata.background；旧 part 是纯文本 launch ACK）与结构化的 async_launched 同义：completed 只表示已启动，终态看 child。
  // 修复原因：之前按 tool part 的 completed 判 success，冷查询里 child 已失败的后台 Agent 显示为成功。
  if (outputStatus === "async_launched" || input.candidate.launchAcknowledged) {
    return input.childOutcome.status ?? "lost";
  }
  if (input.candidate.part.state.status === "completed") return "success";
  return input.childOutcome.status ?? "lost";
}

function startedAt(
  candidate: SubagentCandidate,
  background?: BackgroundTaskInfo,
): number | undefined {
  if (background?.startedAt) return background.startedAt.getTime();
  if (candidate.startedAt !== undefined) return candidate.startedAt;
  return "time" in candidate.part.state ? candidate.part.state.time.start : undefined;
}

/**
 * 为后台启动的 Agent 预读 metadata.json，交给 `projectSessionSubagents` 的
 * `previousRuntimeRunMetadata`。是否算上一代 runtime 的遗留由投影按登记表判断，这里只负责把文件读好：
 * 同一进程里父会话 runtime 被常驻池回收后重建时，启动时间在本进程启动之后，按时间预读会漏掉它。
 * 传出 `runtimeStartedAt` 的调用方只预读启动早于它的 Agent（按时间判断的旧调用方式）。
 * 路径用启动时记在 part 上的 outputFile：之后改了存储配置也不受影响。没有结构化事实的旧 part 按原来的
 * 逻辑：先用 launch ACK 的 output_file，没有时按 runner 的目录布局 `<outputRootDir>/<父会话>/<agentId>`；
 * `outputRootDir` 只在需要时才解析。读不到的不放进结果，投影按原判据处理。
 */
export async function loadPreviousRuntimeRunMetadata(input: {
  parentSession: SessionInfo;
  messages: readonly MessageWithParts[];
  parentEvents?: readonly SessionEvent[];
  runtimeStartedAt?: number;
  resolveOutputRootDir?: () => string | undefined;
}): Promise<Map<string, SubagentRunMetadata>> {
  const result = new Map<string, SubagentRunMetadata>();
  const launchedBefore = input.runtimeStartedAt;
  const launches = collectCandidates(
    input.parentSession,
    input.messages,
    input.parentEvents,
  ).filter((candidate) => {
    if (!candidate.launchAcknowledged || candidate.agentId === undefined) return false;
    if (launchedBefore === undefined) return true;
    const launchedAt = candidateLaunchedAt(candidate);
    return launchedAt !== undefined && launchedAt < launchedBefore;
  });
  let outputRootDir: string | undefined;
  let outputRootResolved = false;
  await Promise.all(
    launches.map(async (candidate) => {
      if (!candidate.legacyReceipt) {
        if (!candidate.outputFile) return;
        const metadata = await readSubagentRunMetadata({
          agentId: candidate.agentId!,
          outputFile: candidate.outputFile,
        });
        if (metadata) result.set(candidate.childSessionId, metadata);
        return;
      }
      if (!candidate.outputFile && !outputRootResolved) {
        outputRootResolved = true;
        outputRootDir = input.resolveOutputRootDir?.();
      }
      if (!candidate.outputFile && !outputRootDir) return;
      const metadata = await readLegacySubagentRunMetadata({
        agentId: candidate.agentId!,
        ...(candidate.outputFile ? { outputFile: candidate.outputFile } : {}),
        ...(outputRootDir ? { outputRootDir } : {}),
        parentSessionId: input.parentSession.id,
      });
      if (metadata) result.set(candidate.childSessionId, metadata);
    }),
  );
  return result;
}

/** 目录查询需要的 runtime 读能力：只读本实例的任务登记表。 */
export interface SubagentRuntimeTaskRegistryReader {
  hasRuntimeTask?(taskId: string): boolean;
}

/**
 * 取子代理目录查询判断「上一代 runtime 遗留」要用的两个事实，交给 `projectSessionSubagents`。
 *
 * - 后台启动的 Agent 以父会话 runtime 的登记表为准：没有这个任务的记录就是上一代 runtime 的遗留。
 *   本次查询在协议服务端的会话表里取不到父会话 record 时登记表按空处理；runtime 没有登记表查询
 *   （旧测试桩）时退回时间判据。
 * - 前台 Agent 不看登记表，只按进程启动时间判断遗留，所以这里的每个分支都带上 `runtimeStartedAt`。
 *   修复原因（2026-11-24，终审 P1）：原来只返回登记表判据，前台 Agent 的时间判据在生产入口整个失效，
 *   进程崩溃时还在运行的前台 Agent 又一直显示 running（!3562 的回退）。
 */
export function resolveSubagentLeftoverInput(
  runtime: SubagentRuntimeTaskRegistryReader | undefined,
): Pick<ProjectSessionSubagentsInput, "hasRuntimeTask" | "runtimeStartedAt"> {
  const runtimeStartedAt = performance.timeOrigin;
  if (!runtime) return { hasRuntimeTask: () => false, runtimeStartedAt };
  if (typeof runtime.hasRuntimeTask !== "function") return { runtimeStartedAt };
  return { hasRuntimeTask: (taskId) => runtime.hasRuntimeTask!(taskId), runtimeStartedAt };
}

export function projectSessionSubagents(
  input: ProjectSessionSubagentsInput,
): SessionSubagentProjection {
  const running: ZCodeSessionRunningSubagent[] = [];
  const ended: ZCodeSessionEndedSubagent[] = [];
  for (const candidate of collectCandidates(
    input.parentSession,
    input.messages,
    input.parentEvents,
  )) {
    const childSession = input.childSessionsById.get(candidate.childSessionId);
    if (!childSession || childSession.taskType !== "subagent_child") continue;
    const childProjection = input.childProjectionsById.get(candidate.childSessionId);
    const background = findBackgroundTask(input.parentProjection, candidate);
    const childOutcome = lastChildOutcome(input.childMessagesById.get(candidate.childSessionId));
    const fromPreviousRuntime = isFromPreviousRuntime({
      candidate,
      childSession,
      hasRuntimeTask: input.hasRuntimeTask,
      runtimeStartedAt: input.runtimeStartedAt,
    });
    const liveStatus = runningStatus({
      background,
      candidate,
      childOutcome,
      childProjection,
      fromPreviousRuntime,
      parentProjection: input.parentProjection,
    });
    const common = {
      childSessionId: candidate.childSessionId,
      ...(candidate.agentId ? { agentId: candidate.agentId } : {}),
      toolCallId: candidate.part.callID,
      subagentType: candidate.subagentType,
      title: candidate.title,
      ...(startedAt(candidate, background) !== undefined
        ? { startedAt: startedAt(candidate, background) }
        : {}),
    };
    if (liveStatus) {
      running.push({ ...common, status: liveStatus });
      continue;
    }
    const stateEndedAt =
      "time" in candidate.part.state && "end" in candidate.part.state.time
        ? candidate.part.state.time.end
        : undefined;
    const runMetadata = input.previousRuntimeRunMetadata?.get(candidate.childSessionId);
    const persistedStatus = endedStatus({
      background,
      candidate,
      childOutcome,
      childProjection,
      fromPreviousRuntime,
      runMetadata,
    });
    // 首次前台 Agent 的 tool end 早于 SendMessage 恢复后的 child 终态；
    // 冷查询必须采用新一轮持久化结果，否则清除时间会误过滤新结果。
    const resumedOutcome =
      !candidate.launchAcknowledged &&
      fromPreviousRuntime &&
      childOutcome.status !== undefined &&
      (childOutcome.endedAt ?? 0) > (stateEndedAt ?? 0)
        ? childOutcome
        : undefined;
    const status = resumedOutcome?.status ?? persistedStatus;
    const summary = resumedOutcome?.summary ?? candidate.summary ?? childOutcome.summary;
    const metadataEndedAt =
      fromPreviousRuntime && runMetadataEndedStatus(runMetadata) === status
        ? runMetadata?.completedAt
        : undefined;
    ended.push({
      ...common,
      status,
      ...(summary ? { summary } : {}),
      endedAt:
        // 遗留 Agent 停在旧进程退出前最后一次落盘的时刻，launch ACK 的时间不是它的结束时间。
        (fromPreviousRuntime && status === "lost"
          ? (childOutcome.endedAt ?? childSession.time.updated)
          : undefined) ??
        metadataEndedAt ??
        resumedOutcome?.endedAt ??
        background?.completedAt?.getTime() ??
        candidate.stoppedAt ??
        stateEndedAt ??
        childOutcome.endedAt ??
        childSession.time.updated,
    });
  }
  running.sort(
    (left, right) =>
      (right.startedAt ?? 0) - (left.startedAt ?? 0) ||
      right.childSessionId.localeCompare(left.childSessionId),
  );
  ended.sort(
    (left, right) =>
      (right.endedAt ?? 0) - (left.endedAt ?? 0) ||
      right.childSessionId.localeCompare(left.childSessionId),
  );
  return { revision: input.revision, running, ended };
}

function encodeCursor(item: ZCodeSessionEndedSubagent): string {
  return Buffer.from(
    JSON.stringify({ childSessionId: item.childSessionId, endedAt: item.endedAt ?? 0 }),
  ).toString("base64url");
}

function decodeCursor(cursor: string | undefined): {
  childSessionId: string;
  endedAt: number;
} | null {
  if (!cursor) return null;
  try {
    const value = asRecord(
      JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as unknown,
    );
    const childSessionId = nonEmptyString(value.childSessionId);
    const endedAt = value.endedAt;
    return childSessionId && typeof endedAt === "number" ? { childSessionId, endedAt } : null;
  } catch {
    return null;
  }
}

export function paginateEndedSubagents(
  ended: readonly ZCodeSessionEndedSubagent[],
  options: { cursor?: string; limit: number },
): { items: ZCodeSessionEndedSubagent[]; nextCursor?: string } {
  const cursor = decodeCursor(options.cursor);
  const start = cursor
    ? ended.findIndex(
        (item) =>
          (item.endedAt ?? 0) < cursor.endedAt ||
          ((item.endedAt ?? 0) === cursor.endedAt &&
            item.childSessionId.localeCompare(cursor.childSessionId) < 0),
      )
    : 0;
  if (start < 0) return { items: [] };
  const items = ended.slice(start, start + options.limit);
  const last = items.at(-1);
  return {
    items,
    ...(last && start + items.length < ended.length ? { nextCursor: encodeCursor(last) } : {}),
  };
}
