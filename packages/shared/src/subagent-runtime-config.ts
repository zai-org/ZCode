import { z } from "zod";
import { modelSelectionSchema } from "./model-selection.js";
import { agentProfileSchema, type AgentProfile } from "./subagent-profile.js";
import { createAgentStateId } from "./subagents-types.js";

export const subagentRuntimeStateSchema = z
  .object({
    disabledAgentIds: z.array(z.string()),
    builtInModelSelectionOverrides: z
      .object({
        Explore: modelSelectionSchema.optional(),
        "general-purpose": modelSelectionSchema.optional(),
      })
      .strict(),
    builtInModelInheritParent: z.array(z.enum(["general-purpose", "Explore"])),
    pluginAgentModelSelectionOverrides: z.record(z.string(), modelSelectionSchema),
  })
  .strict();
export type SubagentRuntimeState = z.infer<typeof subagentRuntimeStateSchema>;

/** snapshot 已经解析；读取失败的回退与 RPC 断连错误不能混为一谈。 */
export const subagentRuntimeConfigSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("ready"),
      profiles: z.array(agentProfileSchema.refine((profile) => profile.source !== "built-in")),
      builtInModelSelectionOverrides:
        subagentRuntimeStateSchema.shape.builtInModelSelectionOverrides,
      // 修复 CR-01：这是 Host ↔ CLI 的协议字段，schema 是 strict 的。新字段必填会让旧 Host 发来的快照
      // 在新 CLI 上解析失败，会话起不来；所以缺席时按「没有跟随主模型」处理。
      // Host 端列表为空时也不发这个字段（见 toSubagentRuntimeSnapshot），旧 CLI 只在用户真选了
      // 「跟随主模型」时才会读到它不认识的字段。
      builtInModelInheritParent:
        subagentRuntimeStateSchema.shape.builtInModelInheritParent.optional(),
      pluginAgentModelSelectionOverrides:
        subagentRuntimeStateSchema.shape.pluginAgentModelSelectionOverrides,
    })
    .strict(),
  z.object({ kind: z.literal("built-in-fallback") }).strict(),
]);
export type SubagentRuntimeConfig = z.infer<typeof subagentRuntimeConfigSchema>;

/**
 * Host 下发给 CLI 的 ready 快照。builtInModelInheritParent 为空时不写进协议（CR-01）：
 * 旧版 CLI 的 strict schema 不认识这个字段，只有用户真的选了「跟随主模型」才需要下发。
 */
export function toSubagentRuntimeSnapshot(
  resolved: ReturnType<typeof resolveSubagentRuntimeProfiles>,
): Extract<SubagentRuntimeConfig, { kind: "ready" }> {
  const { builtInModelInheritParent, ...rest } = resolved;
  return {
    kind: "ready",
    ...rest,
    ...(builtInModelInheritParent.length > 0 ? { builtInModelInheritParent } : {}),
  };
}

/** 仅从解析缓存组合结果；启停变化不重新读取或解析 Markdown。 */
export function resolveSubagentRuntimeProfiles(
  profiles: readonly AgentProfile[],
  state: SubagentRuntimeState,
) {
  const disabled = new Set(state.disabledAgentIds);
  return {
    profiles: profiles.filter(
      (profile) =>
        profile.source !== "user" ||
        !disabled.has(createAgentStateId({ name: profile.name, scope: "user", source: "user" })),
    ),
    builtInModelSelectionOverrides: state.builtInModelSelectionOverrides,
    builtInModelInheritParent: state.builtInModelInheritParent,
    pluginAgentModelSelectionOverrides: state.pluginAgentModelSelectionOverrides,
  };
}
