/**
 * world.run 的引擎侧授权，经真 cell 的端到端（docs/dynamic-workflow/authoring.md「Running commands」）。
 *
 * 回归（修 bug 2026-12-01）：确认门只扫 world.run 字面量，脚本却能绕过 lowering 直接拿宿主桥发 run，
 * 没被批准的命令因此静默执行。这里用 security.test.ts 的同一手法——手写 lowered 体直接喂真沙箱子进程
 * ——钉住三件事：cell 不是边界（桥对象一直在 globalThis 上，引导脚本的顶层函数也是全局），拦住未批准
 * 命令的是引擎；经这些路径伪造的、命令不在集合里的 run 让 run 以 UndeclaredWorldRun 失败、从不抵达
 * driver；命令在集合里的 run 照常派发。命令一律由 AutoDriver 代答，这里不真的执行任何东西。
 */

import { describe, expect, it } from "vitest";
import {
  InMemoryJournalStore,
  type RunSettlement,
  type WorldReadOp,
} from "@zcode/dynamic-workflow";
import { runWorkflowScript } from "../src/index.js";
import { AutoDriver } from "./auto-driver.js";
import { TEST_CWD } from "./helpers.js";

interface RunOutcome {
  settlement: RunSettlement;
  /** driver 真正收到的 world 操作（op 与位置实参）。 */
  dispatched: Array<{ op: WorldReadOp; args: unknown[] }>;
}

/** 直接投喂手写 lowered 体，返回结算与 driver 收到的 world 操作；worldRunCommands 缺席即空集。 */
async function runLowered(
  lowered: string,
  worldRunCommands?: ReadonlySet<string>,
): Promise<RunOutcome> {
  const journal = new InMemoryJournalStore();
  const dispatched: RunOutcome["dispatched"] = [];
  const driver = new AutoDriver(journal, {
    worldReads: (op, args) => {
      dispatched.push({ op, args });
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  });
  const settlement = await runWorkflowScript({
    cwd: TEST_CWD,
    lowered,
    caps: { maxConcurrency: 4 },
    askSpecs: new Map(),
    ...(worldRunCommands === undefined ? {} : { worldRunCommands }),
    validate: () => [],
    makeDriver: (sink) => {
      driver.attach(sink);
      return driver;
    },
    timeoutMs: 15000,
  });
  return { settlement, dispatched };
}

/** 跑一个直接 return 表达式的沙箱体，取回 artifact。 */
async function evalInSandbox(expr: string): Promise<unknown> {
  const { settlement } = await runLowered(`return ${expr};`);
  expect(settlement.status).toBe("completed");
  return (settlement as { status: "completed"; artifact: unknown }).artifact;
}

describe("world.run authorization — the cell is not the boundary", () => {
  it("keeps the bridge on globalThis for the whole run, and the bootstrap's functions as globals", async () => {
    // 两段引导脚本是同一 context 里的独立脚本，桥对象的交接就靠 globalThis；经典脚本的顶层函数声明
    // 也是全局属性。脚本经 eval("__host") 或这些函数都拿得到桥，所以不能靠 cell 拦任何东西——
    // 拦住未批准命令的是引擎的命令集核验，下面几条证明的是那件事。
    expect(await evalInSandbox("typeof globalThis.__host")).toBe("object");
    expect(await evalInSandbox("typeof globalThis.__worldRead")).toBe("function");
  });
});

describe("world.run authorization — a forged run fails the run and never reaches the driver", () => {
  // 载荷的形状：脚本拿到 lowered 函数的 __host 形参，对一个分析器从没见过的站点发一条没批准过的命令。
  // 脚本 try/catch 了它——引擎让整个 run 失败，不给「catch 了再试」的通道，所以脚本的返回值到不了结算。
  const FORGED = [
    `const host = eval("__host");`,
    `try {`,
    `  await host.worldRead("0", "run", ["sh", ["-c", "echo undeclared"]]);`,
    `  return "ran";`,
    `} catch (e) {`,
    `  return "caught " + e.code;`,
    `}`,
  ].join("\n");
  const DECLARED = new Set(["lean"]);

  it("with no declared commands: UndeclaredWorldRun, nothing journaled, nothing dispatched", async () => {
    const { settlement, dispatched } = await runLowered(FORGED);
    expect(settlement).toMatchObject({ status: "errored", error: { code: "UndeclaredWorldRun" } });
    expect(dispatched).toEqual([]);
  });

  it("with declared commands that do not include the forged one: the same refusal", async () => {
    const { settlement, dispatched } = await runLowered(FORGED, DECLARED);
    expect(settlement).toMatchObject({ status: "errored", error: { code: "UndeclaredWorldRun" } });
    expect(dispatched).toEqual([]);
  });

  it("forged through a bootstrap global (globalThis.__worldRead) instead of the parameter: the same refusal", async () => {
    const { settlement, dispatched } = await runLowered(
      `try {\n` +
        `  await globalThis.__worldRead("0", "run", ["sh", ["-c", "echo undeclared"]]);\n` +
        `  return "ran";\n` +
        `} catch (e) {\n` +
        `  return "caught " + e.code;\n` +
        `}`,
      DECLARED,
    );
    expect(settlement).toMatchObject({ status: "errored", error: { code: "UndeclaredWorldRun" } });
    expect(dispatched).toEqual([]);
  });
});

describe("world.run authorization — a declared command is dispatched as before", () => {
  it("dispatches a run whose command is in the set, wherever it is sent from", async () => {
    // 批准的是命令：站点与参数都不看（已确认的决定，docs/dynamic-workflow/authoring.md）。
    const args = ["lean", ["a.lean"]];
    const { settlement, dispatched } = await runLowered(
      `const r = await __host.worldRead("world-read#1", "run", ${JSON.stringify(args)});\n` +
        `return r.exitCode;`,
      new Set(["lean"]),
    );
    expect(settlement).toEqual({ status: "completed", artifact: 0 });
    expect(dispatched).toEqual([{ op: "run", args }]);
  });
});
