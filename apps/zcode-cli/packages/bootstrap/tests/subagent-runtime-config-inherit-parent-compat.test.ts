import {
  resolveSubagentRuntimeProfiles,
  subagentRuntimeConfigSchema,
  toSubagentRuntimeSnapshot,
} from "@zcode/shared";
import { describe, expect, it } from "vitest";
import { subagentProfilesFromSnapshot } from "../src/runtime-subagents/index.js";

/**
 * CR-01 回归：subagents/readRuntimeConfig 是 Host ↔ CLI 协议，schema 是 strict 的。
 * builtInModelInheritParent 是新字段，Host 与 CLI 版本不一致时不能让会话起不来。
 */
const EMPTY_STATE = {
  disabledAgentIds: [],
  builtInModelSelectionOverrides: {},
  builtInModelInheritParent: [],
  pluginAgentModelSelectionOverrides: {},
};

describe("subagent runtime config: builtInModelInheritParent 兼容", () => {
  it("旧 Host 不发这个字段时，新 CLI 照样解析成功，按没有跟随主模型处理", () => {
    const parsed = subagentRuntimeConfigSchema.parse({
      kind: "ready",
      profiles: [],
      builtInModelSelectionOverrides: {},
      pluginAgentModelSelectionOverrides: {},
    });
    const outcome = subagentProfilesFromSnapshot(parsed);
    expect(outcome.builtInModelInheritParent ?? []).toEqual([]);
  });

  it("Host 列表为空时不发字段，旧 CLI 的 strict schema 不会碰到未知字段", () => {
    const snapshot = toSubagentRuntimeSnapshot(resolveSubagentRuntimeProfiles([], EMPTY_STATE));
    expect(snapshot).not.toHaveProperty("builtInModelInheritParent");
  });

  it("选了跟随主模型时照常下发并能解析", () => {
    const snapshot = toSubagentRuntimeSnapshot(
      resolveSubagentRuntimeProfiles([], {
        ...EMPTY_STATE,
        builtInModelInheritParent: ["Explore"],
      }),
    );
    const parsed = subagentRuntimeConfigSchema.parse(snapshot);
    expect(parsed.kind === "ready" && parsed.builtInModelInheritParent).toEqual(["Explore"]);
  });
});
