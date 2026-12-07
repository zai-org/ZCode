import { createCoreError, CoreErrorType, type ModelSelection } from "../deps.js";
import { cloneModelSelection } from "../model-selection.js";
import type {
  EffectiveModelSelectionResolver,
  EffectiveModelSelectionResult,
} from "@zcode/shared/model-selection";
import { BUILTIN_MODEL_PROVIDER_IDS, normalizeOfficialGlmModelId } from "@zcode/shared";

/**
 * 内置子智能体的默认模型规则（docs/subagents-built-in-model-overrides.md「默认行为」）：
 * 父会话在 Coding Plan 且用 GLM-5.4 / GLM-5.3 时，没有单独设置模型的内置子智能体改用同 Provider 的 Flash。
 * 这些常量只在这里定义，规则的判断与构造也只在这里，避免字面量散落。
 */
export const SUBAGENT_DEFAULT_FLASH_MODEL_ID = "GLM-5.3-Flash";

/** 触发默认规则的父模型（官方规范 ID，比较前先规范化大小写）。 */
const SUBAGENT_FLASH_DEFAULT_PARENT_MODEL_IDS: ReadonlySet<string> = new Set([
  "GLM-5.4",
  "GLM-5.3",
]);

/** Coding Plan 的 Provider：z.ai 与 BigModel 的个人版、团队版。Start Plan 不在其中。 */
const CODING_PLAN_PROVIDER_IDS: ReadonlySet<string> = new Set([
  BUILTIN_MODEL_PROVIDER_IDS.zaiIndividualCodingPlan,
  BUILTIN_MODEL_PROVIDER_IDS.zaiTeamCodingPlan,
  BUILTIN_MODEL_PROVIDER_IDS.bigmodelIndividualCodingPlan,
  BUILTIN_MODEL_PROVIDER_IDS.bigmodelTeamCodingPlan,
]);

/** 父模型命中规则时返回同 Provider 下的 Flash 选择（不带档位，档位由解析器补）；否则返回 undefined。 */
export function resolveSubagentDefaultFlashSelection(
  parentSelection: ModelSelection | null | undefined,
): ModelSelection | undefined {
  if (!parentSelection || !CODING_PLAN_PROVIDER_IDS.has(parentSelection.providerId)) {
    return undefined;
  }
  if (
    !SUBAGENT_FLASH_DEFAULT_PARENT_MODEL_IDS.has(
      normalizeOfficialGlmModelId(parentSelection.modelId),
    )
  ) {
    return undefined;
  }
  return { providerId: parentSelection.providerId, modelId: SUBAGENT_DEFAULT_FLASH_MODEL_ID };
}

const SUBAGENT_SELECTION_MESSAGES = {
  "selection-missing": "No model selected / 未选择模型",
  "account-connection-unavailable": "Account connection unavailable / 当前账号连接不可用",
  "provider-not-found": "Provider unavailable / 供应商不存在或不可用",
  "model-not-found": "Model unavailable / 模型不存在或不可用",
  "reasoning-level-missing": "No reasoning level selected / 未选择思考档位",
  "reasoning-level-not-supported": "Reasoning level unsupported / 不支持所选思考档位",
} satisfies Record<NonNullable<EffectiveModelSelectionResult["selectionIssue"]>, string>;

/** 显式 profile 是待解析意图；继承与内部 override 已有执行归属，不重新对应账号。 */
export function resolveSubagentSelection(input: {
  profileSelection?: ModelSelection | null;
  parentSelection?: ModelSelection | null;
  overrideSelection?: ModelSelection;
  /** 内置 profile 且没选「跟随主模型」：没有显式模型时允许套用默认模型规则。 */
  applyDefaultModelRule?: boolean;
  resolveSelection?: EffectiveModelSelectionResolver;
}): { hasConcreteModel: boolean; selection: ModelSelection } {
  const explicit = input.profileSelection;
  // 默认规则（Coding Plan + GLM-5.4/5.3 → 同 Provider 的 Flash）与显式模型走同一条解析路径，
  // 档位不沿用父会话档位：由解析器按「用户主动选模型」的同一规则补（该模型最高档），
  // 和用户在设置页手动选 Flash 拿到的档位一致。
  // 这里解析失败（模型列表没有 Flash 等）不能 throw：Flash 是系统替用户选的，用户没指定过，
  // 失败就退回原来的继承路径，不能让子任务整体起不来；显式覆盖失败要报错的语义不变。
  const defaultFlash =
    !explicit && !input.overrideSelection && input.applyDefaultModelRule && input.resolveSelection
      ? resolveSubagentDefaultFlashSelection(input.parentSelection)
      : undefined;
  if (defaultFlash) {
    // Flash 是系统选的，没有用户档位可沿用：请解析器补档位。
    // 必须声明 completeMissingReasoningLevel：生产解析器对缺档位默认回 reasoning-level-missing，
    // 不声明的话规则永远不会命中。
    const resolved = input.resolveSelection!(defaultFlash, {
      completeMissingReasoningLevel: true,
    });
    if (resolved.effectiveSelection && !resolved.selectionIssue) {
      return {
        hasConcreteModel: true,
        selection: cloneModelSelection(resolved.effectiveSelection),
      };
    }
  }
  const result: EffectiveModelSelectionResult = input.overrideSelection
    ? { effectiveSelection: input.overrideSelection }
    : explicit
      ? input.resolveSelection
        ? input.resolveSelection(cloneModelSelection(explicit))
        : { effectiveSelection: explicit }
      : { effectiveSelection: input.parentSelection ?? null };
  if (!result.effectiveSelection || result.selectionIssue) {
    const reason = result.selectionIssue ?? "selection-missing";
    const requested = input.overrideSelection ?? explicit ?? input.parentSelection;
    const identity = requested ? `; selection=${requested.providerId}/${requested.modelId}` : "";
    // 解析失败不能落回父模型，否则会悄悄改变用户显式指定的子任务模型。
    // 公共错误投影不读取结构化字段（只有 selectionIssue 时消费方看不到）；后台也只保留 message。
    // 因此同时给既有 reason 和消息补上原因，两个消费路径都能定位，不增加专用错误协议。
    throw createCoreError(
      CoreErrorType.ConfigurationError,
      `Cannot start subagent: ${SUBAGENT_SELECTION_MESSAGES[reason]} [reason=${reason}${identity}]`,
      {
        recoverable: true,
        context: {
          selectionIssue: reason,
          reason,
          ...(result.effectiveSelection
            ? {
                providerId: result.effectiveSelection.providerId,
                modelId: result.effectiveSelection.modelId,
              }
            : {}),
        },
      },
    );
  }
  return {
    hasConcreteModel: explicit != null,
    selection: cloneModelSelection(result.effectiveSelection),
  };
}
