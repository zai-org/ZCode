import { describe, expect, it, vi } from "vitest";
import { resolveEffectiveModelSelection, type ModelSelection } from "@zcode/provider";
import { createProtocolEffectiveModelSelectionResolver } from "../src/zcode-protocol-entrypoint.js";

const CODING_PLAN = "account:bigmodel-individual-coding-plan";

function model(modelId: string, values: string[]) {
  return { modelId, config: { optionSpecs: { reasoningLevel: { values } } } };
}

/** 用真实的 resolveEffectiveModelSelection 驱动 getView，只替换 Registry 快照。 */
function createFacade() {
  const registry = {
    revision: 1,
    providers: [
      {
        providerId: CODING_PLAN,
        config: { visibility: "visible" },
        models: [
          model("GLM-5.4", ["low", "high", "max"]),
          model("GLM-5.3-Flash", ["low", "high"]),
          model("no-levels", []),
        ],
      },
    ],
  };
  const getView = vi.fn(
    (_default?: ModelSelection, _revision?: number, input?: { selection: ModelSelection | null }) =>
      ({
        revision: registry.revision,
        providers: registry.providers,
        ...resolveEffectiveModelSelection({
          selection: input?.selection ?? null,
          registry: registry as never,
          accountStates: {
            [CODING_PLAN]: { availability: "available", entitled: true, current: true },
          } as never,
          classifyProvider: () => "account-plan",
        }),
      }) as never,
  );
  return { getView };
}

describe("Agent 的模型解析能力（zcode-protocol 入口注入）", () => {
  const flash = { providerId: CODING_PLAN, modelId: "GLM-5.3-Flash" };

  it("默认不补档位：缺档位照旧回 reasoning-level-missing（用户已存的显式选择）", () => {
    const facade = createFacade();
    const resolve = createProtocolEffectiveModelSelectionResolver(facade);
    expect(resolve(flash)).toEqual({
      effectiveSelection: flash,
      selectionIssue: "reasoning-level-missing",
    });
    expect(facade.getView).toHaveBeenCalledTimes(1);
  });

  it("声明 completeMissingReasoningLevel：补该模型最高档，结果可直接执行", () => {
    const resolve = createProtocolEffectiveModelSelectionResolver(createFacade());
    expect(resolve(flash, { completeMissingReasoningLevel: true })).toEqual({
      effectiveSelection: { ...flash, options: { reasoningLevel: "high" } },
      selectionIssue: undefined,
    });
  });

  it("已带档位时声明也不改档位", () => {
    const resolve = createProtocolEffectiveModelSelectionResolver(createFacade());
    const selection = { ...flash, options: { reasoningLevel: "low" } };
    expect(resolve(selection, { completeMissingReasoningLevel: true })).toEqual({
      effectiveSelection: selection,
      selectionIssue: undefined,
    });
  });

  it("模型不存在或没有可选档位：声明了也不伪造档位，问题原样返回", () => {
    const resolve = createProtocolEffectiveModelSelectionResolver(createFacade());
    expect(
      resolve(
        { providerId: CODING_PLAN, modelId: "missing" },
        { completeMissingReasoningLevel: true },
      ),
    ).toEqual({ effectiveSelection: null, selectionIssue: "model-not-found" });
    expect(
      resolve(
        { providerId: CODING_PLAN, modelId: "no-levels" },
        { completeMissingReasoningLevel: true },
      ).selectionIssue,
    ).toBe("reasoning-level-missing");
  });
});
