import { parseV4VisibleSlashCommand } from "@zcode/shared/zcode-protocol-v4";
export {
  parseV4VisibleSlashCommand,
  parseSelectionSideSlashCommand,
  resolveConversationSubmission,
  type V4VisibleSlashCommand,
  type V4VisibleSlashCommandParseOptions,
  type SelectionSideSlashCommand,
  type SelectionSideSlashCommandParseOptions,
} from "@zcode/shared/zcode-protocol-v4";

const GOAL_COMMAND_RE = /^\/(?:goal|target)(?:\s|$)/i;

export function v4QueuedCommandText(kind: "sendText" | "sendGoalCommand", text: string): string {
  if (kind !== "sendGoalCommand") return text;
  const trimmed = text.trim();
  if (!trimmed) return text;
  return GOAL_COMMAND_RE.test(trimmed) ? text : `/goal ${trimmed}`;
}

export function extractV4GoalObjective(text: string): string {
  const parsed = parseV4VisibleSlashCommand(v4QueuedCommandText("sendGoalCommand", text));
  return parsed?.kind === "sendGoalCommand" ? parsed.objective : text.trim();
}
