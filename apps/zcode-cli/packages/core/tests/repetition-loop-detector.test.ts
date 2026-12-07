import { describe, expect, it } from "vitest";
import {
  createModelRepetitionLoopError,
  createRepetitionLoopDetector,
  isModelRepetitionLoopError,
} from "../src/runtime/helpers/repetition-loop.js";

// 规格：docs/design/v2/loop/model-anomaly-fallbacks.md §5.2。
const PROSE =
  "The parser reads one token at a time and keeps a stack of open scopes; on a closing brace it pops the " +
  "innermost scope, checks that its kind matches, and attaches the finished node to its parent. ";

function feed(
  detector: ReturnType<typeof createRepetitionLoopDetector>,
  stream: "reasoning" | "text" | "tool_input",
  key: string,
  text: string,
  chunk = 7,
) {
  for (let index = 0; index < text.length; index += chunk) {
    const detection = detector.observeDelta(stream, key, text.slice(index, index + chunk));
    if (detection) return { detection, consumed: index + chunk };
  }
  return undefined;
}

describe("repetition loop detector", () => {
  it.each(["reasoning", "text", "tool_input"] as const)(
    "detects a verbatim loop in %s soon after the window fills",
    (stream) => {
      const detector = createRepetitionLoopDetector();
      const hit = feed(detector, stream, "k", PROSE.repeat(3) + "Go. Emit. Now. ".repeat(4_000));

      expect(hit?.detection).toMatchObject({ kind: "compressible_tail", stream });
      expect(hit?.detection.compressionRatio).toBeLessThan(0.08);
      expect(hit?.detection.unitPreview).toContain("Emit");
      // 窗口 4,000 字：在循环写到约一个窗口时触发，而不是等到写满输出上限。
      expect(hit?.consumed).toBeLessThan(PROSE.length * 3 + 6_000);
    },
  );

  it("keeps normal long prose, code and regular tables untouched", () => {
    const detector = createRepetitionLoopDetector();
    const words = Array.from({ length: 6_000 }, (_, index) => `value_${(index * 7_919) % 10_007}`);
    const code = Array.from(
      { length: 800 },
      (_, index) => `def f${index}(x):\n    return x * ${(index * 31) % 97} + ${index}`,
    ).join("\n");
    const table = Array.from(
      { length: 400 },
      (_, index) => `| case_${index} | ${(index * 37) % 101} | ${index % 3 ? "pass" : "fail"} |`,
    ).join("\n");

    expect(feed(detector, "reasoning", "r", words.join(" "))).toBeUndefined();
    expect(feed(detector, "tool_input", "t0", JSON.stringify({ content: code }))).toBeUndefined();
    expect(feed(detector, "text", "x", table)).toBeUndefined();
  });

  it("measures each stream on its own", () => {
    const detector = createRepetitionLoopDetector();
    // 两路交替各写一半：单看合并文本会更重复，但每一路都还没满窗口，不能触发。
    for (let index = 0; index < 3_900; index += 13) {
      expect(detector.observeDelta("tool_input", "a", "hmm, hmm, hm,")).toBeUndefined();
      expect(detector.observeDelta("tool_input", "b", PROSE.slice(0, 13))).toBeUndefined();
    }
  });

  it("flags the fifth identical tool call in one response", () => {
    const detector = createRepetitionLoopDetector();
    for (let index = 0; index < 4; index += 1) {
      expect(detector.observeToolCall("Bash", '{"command":"ls"}')).toBeUndefined();
    }
    expect(detector.observeToolCall("Bash", '{"command":"pwd"}')).toBeUndefined();
    expect(detector.observeToolCall("Bash", '{"command":"ls"}')).toMatchObject({
      kind: "duplicate_tool_calls",
      toolName: "Bash",
    });
  });

  it("keeps memory bounded on very long outputs", () => {
    const detector = createRepetitionLoopDetector();
    const varied = Array.from(
      { length: 40_000 },
      (_, index) => `w${(index * 7_919) % 104_729}`,
    ).join(" ");
    // 不触发、不抛错，即使输出远超缓冲上限。
    expect(feed(detector, "text", "x", varied, 997)).toBeUndefined();
  });

  it("wraps a detection in a retryable error the recovery path recognizes", () => {
    const error = createModelRepetitionLoopError({
      kind: "compressible_tail",
      stream: "tool_input",
      generatedChars: 5_000,
      unitPreview: "Go. Emit.",
    });

    expect(isModelRepetitionLoopError(error)).toBe(true);
    expect(error.retryable).toBe(true);
    expect(isModelRepetitionLoopError(new Error("other"))).toBe(false);
  });
});
