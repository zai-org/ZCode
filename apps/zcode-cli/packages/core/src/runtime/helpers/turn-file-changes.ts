import { structuredPatch } from "diff";
import type { DiffHunk, TurnFileChangeSummary } from "../deps.js";
import type { RuntimeTurnFileChangeMap } from "../types.js";

const DIFF_TIMEOUT_MS = 5_000;

export function recordTurnFileChange(
  changes: RuntimeTurnFileChangeMap,
  input: {
    messageId?: string;
    afterContent?: string | null;
    beforeContent: string | null;
    path: string;
    structuredPatch: DiffHunk[];
    toolName: string;
  },
): void {
  const fallback = countPatchLines(input.structuredPatch);
  const key = input.messageId ? `${input.messageId}\0${input.path}` : input.path;
  const existing = changes.get(key);
  if (!existing) {
    changes.set(key, {
      messageId: input.messageId,
      afterContent: input.afterContent,
      beforeContent: input.beforeContent,
      fallbackAdditions: fallback.additions,
      fallbackDeletions: fallback.deletions,
      path: input.path,
      toolNames: new Set([input.toolName]),
      writeCount: 1,
    });
    return;
  }

  // 外部写入夹在两次工具修改之间时，不能跨越外部内容计算 Agent 净 diff。
  existing.discontinuous ||=
    existing.afterContent !== undefined && existing.afterContent !== input.beforeContent;
  // null 是已完成删除，不能被空值回退吞掉；undefined 才表示未知。
  if (input.afterContent !== undefined) existing.afterContent = input.afterContent;
  existing.fallbackAdditions += fallback.additions;
  existing.fallbackDeletions += fallback.deletions;
  existing.toolNames.add(input.toolName);
  existing.writeCount += 1;
}

export function buildTurnFileChangeSummary(
  changes: RuntimeTurnFileChangeMap,
  messageId?: string,
): TurnFileChangeSummary | undefined {
  if (changes.size === 0) return undefined;

  const items = Array.from(changes.values())
    .filter((entry) => messageId === undefined || entry.messageId === messageId)
    .map((entry) => {
      const stat =
        entry.afterContent === undefined || entry.discontinuous === true
          ? {
              additions: entry.fallbackAdditions,
              deletions: entry.fallbackDeletions,
            }
          : diffLineStat(entry.beforeContent ?? "", entry.afterContent ?? "", entry.path);
      return {
        ...(entry.checkpointMissing ? { checkpointMissing: true } : {}),
        additions: stat.additions,
        deletions: stat.deletions,
        path: entry.path,
        ...(entry.discontinuous ? { discontinuous: true } : {}),
        toolNames: Array.from(entry.toolNames).sort(),
        writeCount: entry.writeCount,
      };
    })
    .sort((left, right) => left.path.localeCompare(right.path));

  return {
    ...(messageId ? { messageId } : {}),
    ...(items.some((item) => item.discontinuous) ? { discontinuous: true } : {}),
    version: items.reduce((total, item) => total + item.writeCount, 0),
    additions: items.reduce((total, item) => total + item.additions, 0),
    deletions: items.reduce((total, item) => total + item.deletions, 0),
    files: items.length,
    items,
  };
}

function diffLineStat(
  beforeContent: string,
  afterContent: string,
  filePath: string,
): { additions: number; deletions: number } {
  return countPatchLines(
    structuredPatch(filePath, filePath, beforeContent, afterContent, undefined, undefined, {
      timeout: DIFF_TIMEOUT_MS,
    })?.hunks ?? [],
  );
}

function countPatchLines(hunks: DiffHunk[]): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;

  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      if (line.startsWith("+")) additions += 1;
      if (line.startsWith("-")) deletions += 1;
    }
  }

  return { additions, deletions };
}
