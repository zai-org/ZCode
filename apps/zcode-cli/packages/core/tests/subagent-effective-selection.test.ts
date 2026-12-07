import { describe, expect, it, vi } from "vitest";
import {
  resolveSubagentDefaultFlashSelection,
  resolveSubagentSelection,
  SUBAGENT_DEFAULT_FLASH_MODEL_ID,
} from "../src/runtime/helpers/subagent-selection.js";
import { projectExecutionErrorPayload } from "../src/errors/error-payload.js";
import { createErrorResult } from "../src/tool/executor/errors.js";
import type { EffectiveModelSelectionResult } from "@zcode/shared/model-selection";
import { modelContentForToolResult } from "../src/runtime/helpers/tool-result.js";

describe("显式 Subagent 选择使用注入的公共解析", () => {
  const original = Object.freeze({
    providerId: "account:bigmodel-individual-coding-plan",
    modelId: "GLM-5.3",
    options: Object.freeze({ reasoningLevel: "high" }),
  });
  const effective = { ...original, providerId: "account:bigmodel-team-coding-plan" };

  it.each([
    "selection-missing",
    "account-connection-unavailable",
    "provider-not-found",
    "model-not-found",
    "reasoning-level-missing",
    "reasoning-level-not-supported",
  ] as const)("真实错误投影与工具结果保留原因 %s", (reason) => {
    let caught: Error | undefined;
    try {
      resolveSubagentSelection({
        profileSelection: original,
        resolveSelection: () => ({ effectiveSelection: effective, selectionIssue: reason }),
      });
    } catch (error) {
      caught = error as Error;
    }
    expect(caught).toBeDefined();
    const projected = projectExecutionErrorPayload(caught);
    expect(projected.attribution).toMatchObject({
      reason,
      providerId: effective.providerId,
      modelId: effective.modelId,
    });
    expect(projected.detail).toContain(`reason=${reason}`);
    expect(projected.message).toContain(reason);
    expect(projected.message).toContain(original.providerId);
    expect(projected.message).toMatch(/[\u4e00-\u9fff]/);
    const result = createErrorResult(
      { id: "tool-selection", name: "Agent", input: {} } as Parameters<typeof createErrorResult>[0],
      caught!,
    );
    expect(result.error?.message).toBe(projected.message);
    expect(result.error?.detail).toContain(reason);
    expect(modelContentForToolResult(result)).toContain(reason);
    expect(result.success).toBe(false);
  });

  it("没有有效身份时只描述原选择，不冒充已重映射执行身份", () => {
    let caught: unknown;
    try {
      resolveSubagentSelection({
        profileSelection: original,
        resolveSelection: (): EffectiveModelSelectionResult => ({
          effectiveSelection: null,
          selectionIssue: "account-connection-unavailable",
        }),
      });
    } catch (error) {
      caught = error;
    }
    const projected = projectExecutionErrorPayload(caught);
    expect(projected.message).toContain(original.providerId);
    expect(projected.attribution).not.toHaveProperty("providerId");
  });

  it("只解析本次显式意图，保留原 profile", () => {
    const resolveSelection = vi.fn(() => ({ effectiveSelection: effective }));
    expect(resolveSubagentSelection({ profileSelection: original, resolveSelection })).toEqual({
      selection: effective,
      hasConcreteModel: true,
    });
    expect(resolveSelection).toHaveBeenCalledWith(original);
  });

  it("无有效同模型时阻断，不能回退父模型", () => {
    expect(() =>
      resolveSubagentSelection({
        profileSelection: original,
        parentSelection: effective,
        resolveSelection: () => ({ effectiveSelection: null, selectionIssue: "model-not-found" }),
      }),
    ).toThrow();
  });

  it("继承和已明确的内部 override 不重解析", () => {
    const resolveSelection = vi.fn(() => ({ effectiveSelection: null }));
    expect(
      resolveSubagentSelection({ parentSelection: original, resolveSelection }).selection,
    ).toEqual(original);
    expect(
      resolveSubagentSelection({
        profileSelection: original,
        overrideSelection: effective,
        resolveSelection,
      }).selection,
    ).toEqual(effective);
    expect(resolveSelection).not.toHaveBeenCalled();
  });

  it("未注入服务的独立 CLI 保持原行为", () => {
    expect(resolveSubagentSelection({ profileSelection: original }).selection).toEqual(original);
  });

  it("公共解析返回缺档位的部分结果时保留原因并阻断执行", () => {
    expect(() =>
      resolveSubagentSelection({
        profileSelection: original,
        resolveSelection: () => ({
          effectiveSelection: { providerId: effective.providerId, modelId: effective.modelId },
          selectionIssue: "reasoning-level-not-supported",
        }),
      }),
    ).toThrow(
      expect.objectContaining({
        context: expect.objectContaining({ selectionIssue: "reasoning-level-not-supported" }),
      }),
    );
  });
});

describe("内置默认模型规则的选择解析", () => {
  const parent = {
    providerId: "account:zai-team-coding-plan",
    modelId: "GLM-5.4",
    options: { reasoningLevel: "high" },
  };
  // 与生产解析器同一语义：缺档位默认回 reasoning-level-missing，调用方声明后才补档位。
  const flashResolved = (
    selection: { providerId: string; modelId: string; options?: { reasoningLevel?: string } },
    options?: { completeMissingReasoningLevel?: boolean },
  ) =>
    selection.options?.reasoningLevel
      ? { effectiveSelection: selection }
      : options?.completeMissingReasoningLevel
        ? { effectiveSelection: { ...selection, options: { reasoningLevel: "max" } } }
        : { effectiveSelection: selection, selectionIssue: "reasoning-level-missing" as const };

  it("命中规则：解析同 Provider 的 Flash，hasConcreteModel 为真，档位来自解析结果", () => {
    const resolveSelection = vi.fn(flashResolved);
    expect(
      resolveSubagentSelection({
        parentSelection: parent,
        applyDefaultModelRule: true,
        resolveSelection,
      }),
    ).toEqual({
      hasConcreteModel: true,
      selection: {
        providerId: parent.providerId,
        modelId: "GLM-5.3-Flash",
        options: { reasoningLevel: "max" },
      },
    });
    // Flash 是系统选的：请求不带档位，并声明由解析器补档位。
    expect(resolveSelection).toHaveBeenCalledTimes(1);
    expect(resolveSelection).toHaveBeenCalledWith(
      { providerId: parent.providerId, modelId: "GLM-5.3-Flash" },
      { completeMissingReasoningLevel: true },
    );
  });

  it("没开规则（自定义/插件 profile 或跟随主模型）：不解析，继承父选择", () => {
    const resolveSelection = vi.fn(flashResolved);
    const result = resolveSubagentSelection({ parentSelection: parent, resolveSelection });
    expect(result).toEqual({ hasConcreteModel: false, selection: parent });
    expect(resolveSelection).not.toHaveBeenCalled();
  });

  it("未注入解析器：规则不生效，保持原继承", () => {
    expect(
      resolveSubagentSelection({ parentSelection: parent, applyDefaultModelRule: true }),
    ).toEqual({ hasConcreteModel: false, selection: parent });
  });

  it("解析有 selectionIssue 或无结果：退回继承，不抛错", () => {
    for (const result of [
      { effectiveSelection: null, selectionIssue: "model-not-found" as const },
      { effectiveSelection: parent, selectionIssue: "model-not-found" as const },
      { effectiveSelection: null },
    ]) {
      expect(
        resolveSubagentSelection({
          parentSelection: parent,
          applyDefaultModelRule: true,
          resolveSelection: () => result,
        }),
      ).toEqual({ hasConcreteModel: false, selection: parent });
    }
  });

  it("显式 profile 选择与内部 override 优先于规则", () => {
    const explicit = {
      providerId: parent.providerId,
      modelId: "GLM-5.1",
      options: { reasoningLevel: "high" },
    };
    const resolveSelection = vi.fn(flashResolved);
    expect(
      resolveSubagentSelection({
        profileSelection: explicit,
        parentSelection: parent,
        applyDefaultModelRule: true,
        resolveSelection,
      }).selection.modelId,
    ).toBe("GLM-5.1");
    expect(resolveSelection).toHaveBeenCalledTimes(1);
    expect(
      resolveSubagentSelection({
        overrideSelection: explicit,
        parentSelection: parent,
        applyDefaultModelRule: true,
        resolveSelection,
      }).selection,
    ).toEqual(explicit);
    expect(resolveSelection).toHaveBeenCalledTimes(1);
  });
});

describe("内置子智能体默认 Flash 规则的触发条件", () => {
  it.each([
    "account:zai-individual-coding-plan",
    "account:zai-team-coding-plan",
    "account:bigmodel-individual-coding-plan",
    "account:bigmodel-team-coding-plan",
  ])("%s 下 GLM-5.4 / GLM-5.3（大小写不敏感）落到同 Provider 的 Flash", (providerId) => {
    for (const modelId of ["GLM-5.4", "GLM-5.3", "glm-5.4", "glm-5.3"]) {
      expect(resolveSubagentDefaultFlashSelection({ providerId, modelId })).toEqual({
        providerId,
        modelId: SUBAGENT_DEFAULT_FLASH_MODEL_ID,
      });
    }
  });

  it.each([
    ["Start Plan", { providerId: "account:zai-start-plan", modelId: "GLM-5.4" }],
    ["三方 API", { providerId: "personal:openrouter", modelId: "GLM-5.4" }],
    ["其他模型", { providerId: "account:zai-individual-coding-plan", modelId: "GLM-4.7" }],
    [
      "父模型已是 Flash",
      { providerId: "account:zai-individual-coding-plan", modelId: "GLM-5.3-Flash" },
    ],
  ])("%s 不触发规则", (_label, parent) => {
    expect(resolveSubagentDefaultFlashSelection(parent)).toBeUndefined();
  });

  it("没有父模型时不触发规则", () => {
    expect(resolveSubagentDefaultFlashSelection(null)).toBeUndefined();
    expect(resolveSubagentDefaultFlashSelection(undefined)).toBeUndefined();
  });
});
