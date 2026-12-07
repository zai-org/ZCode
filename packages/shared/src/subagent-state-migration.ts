import { modelSelectionSchema } from "./model-selection.js";
import {
  migrateLegacyModelProviderId,
  migrateLegacyOfficialGlmModelId,
} from "./legacy-model-provider-identity.js";
import { parseSubagentMarkdownSelection } from "./subagent-markdown-selection.js";
import {
  BUILT_IN_MODEL_DEFAULTS_REVISION,
  parsePluginSubagentModelSelectionOverrides,
  type BuiltInSubagentModelSelectionOverrides,
  type PluginSubagentModelSelectionOverrides,
} from "./subagents-types.js";

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** 仅存储迁移入口使用；正式 reader 不得再解释旧双 map 或旧 Provider。 */
export function importSubagentStateSelections(input: Record<string, unknown>): Record<
  string,
  unknown
> & {
  builtInModelSelectionOverrides: BuiltInSubagentModelSelectionOverrides;
  pluginAgentModelSelectionOverrides: PluginSubagentModelSelectionOverrides;
} {
  const current = Object.hasOwn(input, "builtInModelSelectionOverrides");
  const selections: BuiltInSubagentModelSelectionOverrides = {};
  for (const name of ["Explore", "general-purpose"] as const) {
    const selection = current
      ? modelSelectionSchema.safeParse(record(input.builtInModelSelectionOverrides)[name]).data
      : parseSubagentMarkdownSelection({
          model: record(input.builtInModelOverrides)[name],
          thoughtLevel: record(input.builtInThoughtLevelOverrides)[name],
        });
    if (!selection) continue;
    // 新 map 已是正式选择；不能把里面的旧 ID 当作未发布中间态继续兼容。
    const providerId =
      !current && selection.providerId.startsWith("builtin:")
        ? migrateLegacyModelProviderId(selection.providerId)
        : selection.providerId;
    selections[name] = providerId
      ? {
          ...selection,
          providerId,
          modelId: current
            ? selection.modelId
            : migrateLegacyOfficialGlmModelId(selection.providerId, selection.modelId),
        }
      : selection;
  }
  // 插件双 map 与内置覆盖一样只在存储导入时解释；
  // 正式 map 存在即为权威，空值/损坏值也不能复活旧 model 或档位。
  const pluginSelections = Object.hasOwn(input, "pluginAgentModelSelectionOverrides")
    ? parsePluginSubagentModelSelectionOverrides(input.pluginAgentModelSelectionOverrides)
    : Object.fromEntries(
        Object.entries(record(input.pluginAgentModelOverrides)).flatMap(([id, model]) => {
          const selection = parseSubagentMarkdownSelection({
            model,
            thoughtLevel: record(input.pluginAgentThoughtLevelOverrides)[id],
          });
          if (!id.startsWith("plugin:") || !selection) return [];
          const providerId = selection.providerId.startsWith("builtin:")
            ? migrateLegacyModelProviderId(selection.providerId)
            : selection.providerId;
          return [
            [
              id,
              providerId
                ? {
                    ...selection,
                    providerId,
                    modelId: migrateLegacyOfficialGlmModelId(
                      selection.providerId,
                      selection.modelId,
                    ),
                  }
                : selection,
            ],
          ];
        }),
      );
  // 新增「编程套餐默认用 GLM-5.3-Flash」后，老用户在旧默认下留下的内置覆盖会让新默认不生效。
  // 产品确认全部重置：文件缺少修订标记时清空内置覆盖并写入标记，之后用户新存的选择不再被清。
  // 只清内置覆盖；插件覆盖、禁用列表、跟随主模型列表都不动。重置放在这个唯一的存储导入边界，
  // 读取方不各自判断，也不依赖时间或启动次数。
  // 用 >= 判断：以后出现更高修订号时，旧版本读到它不能再清一次，也不能把标记降回去。
  const storedRevision =
    typeof input.builtInModelDefaultsRevision === "number" ? input.builtInModelDefaultsRevision : 0;
  const revisionApplied = storedRevision >= BUILT_IN_MODEL_DEFAULTS_REVISION;
  return {
    ...input,
    builtInModelDefaultsRevision: Math.max(storedRevision, BUILT_IN_MODEL_DEFAULTS_REVISION),
    builtInModelSelectionOverrides: revisionApplied ? selections : {},
    pluginAgentModelSelectionOverrides: pluginSelections,
  };
}
