/**
 * cell → parent 消息的线形状校验（`malformedChildMessage`，protocol.ts）。
 *
 * 回归对象（修 bug 2026-12-01）：接收端以前只有 `JSON.parse(line) as ChildMessage`，形状全靠类型断言。
 * cell 不可信，一条 `args: {}` 的 world-read 让宿主在 readline 的 line 回调里同步抛出 `args is not
 * iterable`，外面没有 try/catch：成了进程级未捕获异常，run 永远停在 pending。这里逐种消息钉住
 * 「什么样的算合格」，以及每一种用错类型的字段都会被点出来。经真实子进程的那一例在 failures.test.ts。
 */

import { describe, expect, it } from "vitest";
import { malformedChildMessage, type ChildMessage } from "../src/protocol.js";

describe("malformedChildMessage — what the harness accepts", () => {
  it("passes every well-formed message through, with optional fields present or absent", () => {
    const wellFormed: ChildMessage[] = [
      { kind: "create-actor", localId: "local#1", siteId: "actor#1" },
      {
        kind: "create-actor",
        localId: "local#1",
        siteId: "actor#1",
        name: "judge",
        persona: { x: 1 },
      },
      {
        kind: "request",
        id: "1",
        type: "ask",
        siteId: "ask#1",
        actor: "local#1",
        instructions: "go",
      },
      // args 的元素可以是任何 JSON 值：run 的 opts 是对象，形态归 driver 管。
      {
        kind: "request",
        id: "2",
        type: "world-read",
        siteId: "world-read#1",
        op: "run",
        args: ["lean", ["a.lean"], { timeoutMs: 5 }],
      },
      // 无参的 op 不带 args。
      { kind: "request", id: "3", type: "world-read", siteId: "world-read#2", op: "git.status" },
      {
        kind: "request",
        id: "4",
        type: "publish-artifact",
        siteId: "a#1",
        artifactOp: "file",
        args: ["x"],
      },
      { kind: "request", id: "5", type: "hole", siteId: "hole#1", name: "deploy", prompt: "how?" },
      { kind: "event", type: "log", message: "hi" },
      { kind: "event", type: "phase-entered", name: "plan" },
      { kind: "event", type: "report", siteId: "r#1", item: { a: 1 }, artifactId: "perf" },
      { kind: "event", type: "report", siteId: "r#1", item: [1, 2] },
      { kind: "event", type: "declare-artifact", siteId: "a#1", op: "chart", args: ["c", {}] },
      { kind: "complete", ok: true, value: 1 },
      { kind: "complete", ok: false },
      { kind: "complete", ok: false, error: { name: "Error", message: "x" } },
      { kind: "complete", ok: false, error: { name: "Error", message: "x", stack: "…\n…" } },
    ];
    for (const message of wellFormed) {
      expect(malformedChildMessage(message), JSON.stringify(message)).toBeUndefined();
    }
  });

  it("names the field that has the wrong type", () => {
    const cases: Array<[unknown, RegExp]> = [
      [null, /^the message must be an object$/],
      [[], /^the message must be an object$/],
      ["request", /^the message must be an object$/],
      [{}, /^message kind must be a supported value$/],
      [{ kind: "response" }, /^message kind must be a supported value$/],
      [{ kind: {} }, /^message kind must be a supported value$/],
      [
        { kind: "create-actor", localId: "local#1", siteId: 4 },
        /^create-actor localId and siteId must be strings$/,
      ],
      [
        { kind: "create-actor", localId: "local#1", siteId: "a#1", name: 4 },
        /^create-actor name must be a string$/,
      ],
      // 修 bug 的那一例：args 不是数组。
      [
        {
          kind: "request",
          id: "1",
          type: "world-read",
          siteId: "world-read#1",
          op: "read",
          args: {},
        },
        /^request args must be an array$/,
      ],
      [
        {
          kind: "request",
          id: "1",
          type: "world-read",
          siteId: "world-read#1",
          op: "run",
          args: 5,
        },
        /^request args must be an array$/,
      ],
      [
        { kind: "request", type: "world-read", siteId: "s" },
        /^request id and siteId must be strings$/,
      ],
      [
        { kind: "request", id: "1", type: "hole", siteId: 7 },
        /^request id and siteId must be strings$/,
      ],
      [
        { kind: "request", id: "1", type: "nope", siteId: "s" },
        /^request type must be a supported value$/,
      ],
      [{ kind: "request", id: "1", siteId: "s" }, /^request type must be a supported value$/],
      [
        { kind: "request", id: "1", type: {}, siteId: "s" },
        /^request type must be a supported value$/,
      ],
      [
        { kind: "request", id: "1", type: "ask", siteId: "a#1", actor: 3 },
        /^actor must be a string$/,
      ],
      [
        { kind: "request", id: "1", type: "world-read", siteId: "s", op: 9 },
        /^op must be a string$/,
      ],
      [
        { kind: "request", id: "1", type: "publish-artifact", siteId: "s", artifactOp: [] },
        /^artifactOp must be a string$/,
      ],
      [{ kind: "event", type: "log", message: 4 }, /^log message must be a string$/],
      [{ kind: "event", type: "phase-entered", name: 4 }, /^phase-entered name must be a string$/],
      [{ kind: "event", type: "report", siteId: 4, item: 1 }, /^report siteId must be a string$/],
      [
        { kind: "event", type: "report", siteId: "s", item: 1, artifactId: 1 },
        /^report artifactId must be a string$/,
      ],
      [
        { kind: "event", type: "declare-artifact", siteId: "s", op: "chart", args: {} },
        /^declare-artifact siteId and op, and args must be strings and an array$/,
      ],
      [{ kind: "event" }, /^event type must be a supported value$/],
      [{ kind: "event", type: {} }, /^event type must be a supported value$/],
      [{ kind: "complete", ok: "yes" }, /^complete ok must be a boolean$/],
      [{ kind: "complete", ok: false, error: [] }, /^complete error must be an object$/],
      [
        { kind: "complete", ok: false, error: { name: 42, message: "x" } },
        /^complete error\.name must be a string$/,
      ],
      [
        { kind: "complete", ok: false, error: { name: "Error", message: {} } },
        /^complete error\.message must be a string$/,
      ],
      [
        { kind: "complete", ok: false, error: { name: "Error", message: "x", stack: [] } },
        /^complete error\.stack must be a string$/,
      ],
    ];
    for (const [message, expected] of cases) {
      expect(malformedChildMessage(message), JSON.stringify(message)).toMatch(expected);
    }
  });
});
