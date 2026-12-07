import { z } from "zod";
import { toolResultDisplaySchema } from "./zcode-protocol-v4/toolDisplay.js";

// 从正式 display 的严格成员派生公开白名单，不另造工具结果协议。
const OMIT = new Set(["outputPath", "input", "targetApp", "media", "ui", "permissionStatus"]);
// 工作流专用成员沿用既有公开 workflow 块；这里承载其余终态 display。
const PUBLIC_KINDS = new Set([
  "bash_output",
  "file_diff",
  "local_agent_message",
  "task_stop",
  "task_output",
  "respond_to_coordinator",
  "mcp_tool",
  "cua",
]);
export const shareToolDisplaySchema = z.union(
  toolResultDisplaySchema.options
    .filter((schema) => PUBLIC_KINDS.has(schema.shape.kind.value))
    .map((schema) =>
      z
        .object(Object.fromEntries(Object.entries(schema.shape).filter(([key]) => !OMIT.has(key))))
        .strict(),
    ) as unknown as [z.ZodType, z.ZodType, ...z.ZodType[]],
);
export const shareToolPresentationPayloadSchema = z
  .object({
    display: shareToolDisplaySchema.optional(),
    agent_type: z.string().trim().min(1).max(256).optional(),
    app_name: z.string().trim().min(1).max(512).optional(),
    images: z
      .array(
        z
          .object({
            resource_id: z.string().regex(/^share-artifact-[1-9]\d*$/u),
            mime_type: z.string().regex(/^image\/[a-z0-9.+-]+$/iu),
          })
          .strict(),
      )
      .max(32)
      .optional(),
  })
  .strict();
export type ShareToolPresentationPayload = z.infer<typeof shareToolPresentationPayloadSchema>;

/** 来源可能含旧协议字段；只复制正式 schema 的公开键，图片由 artifact 通道承载。 */
export function projectShareToolDisplay(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const schema = toolResultDisplaySchema.options.find(
    (option) => option.shape.kind.value === record.kind,
  );
  if (!schema || !PUBLIC_KINDS.has(String(record.kind))) return undefined;
  const publicFields = Object.fromEntries(
    Object.keys(schema.shape)
      .filter((key) => !OMIT.has(key) && record[key] !== undefined)
      .map((key) => [key, record[key]]),
  );
  const parsed = shareToolDisplaySchema.safeParse(publicFields);
  if (!parsed.success) return undefined;
  const display = parsed.data as { kind: string; structuredPatch?: ShareDiffHunk[] };
  return display.kind === "file_diff" && display.structuredPatch
    ? { ...display, structuredPatch: shareChangedDiffHunks(display.structuredPatch) }
    : display;
}

interface ShareDiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: string[];
}

/**
 * 只保留改动行：上下文行（` ` 开头）是被编辑文件未修改的原文，不进入分享。
 * 每个 hunk 按上下文行切成只含连续 `+`/`-` 的子 hunk，起始行号按原 hunk 逐行推算，
 * 分享页仍按真实行号展示；`\ No newline at end of file` 不对应文件行，一并去掉。
 * 服务端 WithPublicPayload 对已发布的旧客户端做同样的清洗，两端规则必须一致。
 */
function shareChangedDiffHunks(hunks: readonly ShareDiffHunk[]): ShareDiffHunk[] {
  const result: ShareDiffHunk[] = [];
  for (const hunk of hunks) {
    let oldLine = hunk.oldStart;
    let newLine = hunk.newStart;
    let run: ShareDiffHunk | undefined;
    for (const line of hunk.lines) {
      const mark = line[0];
      // `\ No newline at end of file` 只标注上一行，不对应文件行，也不打断当前改动段：
      // `-x`、标记、`+x` 仍是同一处改动。
      if (mark === "\\") continue;
      if (mark !== "+" && mark !== "-") {
        run = undefined;
        oldLine += 1;
        newLine += 1;
        continue;
      }
      if (!run) {
        run = { oldStart: oldLine, oldLines: 0, newStart: newLine, newLines: 0, lines: [] };
        result.push(run);
      }
      run.lines.push(line);
      if (mark === "-") {
        run.oldLines += 1;
        oldLine += 1;
      } else {
        run.newLines += 1;
        newLine += 1;
      }
    }
  }
  return result;
}
