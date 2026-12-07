import { z } from "zod";

/** Composer 可以显式提交的 Agent mode；auto 是 Runtime 内部状态，不进入用户 Submission。 */
export const submissionModeSchema = z.enum(["build", "edit", "plan", "yolo", "guarded"]);
export type SubmissionMode = z.infer<typeof submissionModeSchema>;

export type V4VisibleSlashCommand =
  | { kind: "compact"; displayText: string }
  | { kind: "sendGoalCommand"; objective: string; displayText: string }
  | { kind: "resumeGoal"; displayText: string }
  | { kind: "emptyGoal"; displayText: string }
  | { kind: "unsupportedGoal"; action: string; displayText: string };

export interface V4VisibleSlashCommandParseOptions {
  contextAttachmentCount?: number;
}

export interface SelectionSideSlashCommand {
  command: "side" | "btw";
  text: string;
  displayText: string;
}

export interface SelectionSideSlashCommandParseOptions {
  contextAttachmentCount?: number;
  enabledCommandNames?: readonly string[];
}

export function parseV4VisibleSlashCommand(
  content: string,
  attachments: readonly unknown[] = [],
  options: V4VisibleSlashCommandParseOptions = {},
): V4VisibleSlashCommand | null {
  const displayText = content.trim();
  const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(displayText);
  if (!match || attachments.length || (options.contextAttachmentCount ?? 0) > 0) return null;
  const commandName = match[1]?.toLowerCase() ?? "";
  const args = match[2]?.trim() ?? "";
  if (commandName === "compact" || commandName === "compress")
    return { kind: "compact", displayText };
  if (commandName !== "goal" && commandName !== "target") return null;
  if (!args) return { kind: "emptyGoal", displayText };
  const action = args.split(/\s+/, 1)[0]?.toLowerCase() ?? "";
  if (action === "resume") return { kind: "resumeGoal", displayText };
  if (action === "pause" || action === "clear" || action === "show") {
    return { kind: "unsupportedGoal", action, displayText };
  }
  const objective = action === "replace" ? args.replace(/^replace\s*/i, "").trim() : args;
  if (!objective) return { kind: "emptyGoal", displayText };
  return { kind: "sendGoalCommand", objective, displayText };
}

export function parseSelectionSideSlashCommand(
  content: string,
  attachments: readonly unknown[] = [],
  options: SelectionSideSlashCommandParseOptions = {},
): SelectionSideSlashCommand | null {
  if (attachments.length || (options.contextAttachmentCount ?? 0) > 0) return null;
  const displayText = content.trim();
  const match = /^\/(side|btw)(?:\s+([\s\S]*))?$/i.exec(displayText);
  if (!match) return null;
  const command = match[1]?.toLowerCase() as SelectionSideSlashCommand["command"] | undefined;
  if (
    options.enabledCommandNames &&
    !options.enabledCommandNames.some(
      (name) => name.trim().replace(/^\/+/, "").toLowerCase() === command,
    )
  )
    return null;
  const text = match[2]?.trim() ?? "";
  return text && command ? { command, text, displayText } : null;
}

export const replacementInputKindSchema = z.enum([
  "sendText",
  "sendGoalCommand",
  "compact",
  "resumeGoal",
  "createSelectionSideSession",
]);
export type ReplacementInputKind = z.infer<typeof replacementInputKindSchema>;

/** 新输入的解析与原消息类型无关；副会话能力由调用方的 catalog/平台门禁提供。 */
export function resolveConversationSubmission(
  text: string,
  attachments: readonly unknown[] = [],
  options: SelectionSideSlashCommandParseOptions = {},
):
  | V4VisibleSlashCommand
  | { kind: "sendText"; text: string }
  | (SelectionSideSlashCommand & { kind: "createSelectionSideSession" }) {
  const side = options.enabledCommandNames?.length
    ? parseSelectionSideSlashCommand(text, attachments, options)
    : null;
  if (side) return { kind: "createSelectionSideSession", ...side };
  return parseV4VisibleSlashCommand(text, attachments, options) ?? { kind: "sendText", text };
}

/** 旧客户端的 bare goal objective 仍按旧 kind 解码；新客户端明确提交本次解析的类型。 */
export function resolveReplacementSubmission(input: {
  text: string;
  replacementKind?: ReplacementInputKind;
  originalKind: "sendText" | "sendGoalCommand";
  attachments?: readonly unknown[];
  contextAttachmentCount?: number;
}): ReturnType<typeof resolveConversationSubmission> {
  if (input.replacementKind === undefined) {
    const parsed = parseV4VisibleSlashCommand(input.text, input.attachments, input);
    if (parsed?.kind === "compact") return parsed;
    if (input.originalKind === "sendGoalCommand") {
      return parsed?.kind === "sendGoalCommand"
        ? parsed
        : { kind: "sendGoalCommand", objective: input.text, displayText: input.text };
    }
    return { kind: "sendText", text: input.text };
  }
  return resolveConversationSubmission(input.text, input.attachments, {
    contextAttachmentCount: input.contextAttachmentCount,
    enabledCommandNames:
      input.replacementKind === "createSelectionSideSession" ? ["side", "btw"] : [],
  });
}
