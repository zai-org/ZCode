/**
 * world.run 的引擎侧授权（docs/dynamic-workflow/authoring.md「Running commands」）。
 *
 * 回归对象（修 bug 2026-12-01）：授权以前只在编译期——cmd 是字面量、确认窗展示命令集，运行期不复验。
 * 但脚本是任意 TypeScript，cell 不是安全边界：代码能绕过 lowering 直接拿到宿主桥发 run，于是编译器
 * 没见过的命令照样执行。这里钉住三件事：
 *   1. 交给引擎的就是确认窗展示的那份命令集（`collectWorldRunCommands().commands`），没有第二份数据；
 *   2. 命令不在集合里的 `run` 请求，引擎在落 journal、进 driver 之前让整个 run 失败；
 *   3. 命令在集合里就执行，不看站点、不看参数——这是已确认的决定（spec 同一节记有确认记录）；
 *      补全留白时换成有效脚本的命令集。
 */

import { describe, expect, it } from "vitest";
import {
  InMemoryJournalStore,
  WorkflowEngine,
  collectSites,
  collectWorldRunCommands,
  createWorkflowProgram,
  lowerWorkflow,
} from "../../src/index.js";
import { FakeDriver, flush } from "./fake-driver.js";

const RUN = "run";

/** 建引擎；不给命令集即空集（一条命令也不能跑）。 */
function setup(worldRunCommands?: ReadonlySet<string>) {
  const journal = new InMemoryJournalStore();
  const driver = new FakeDriver(journal);
  const engine = new WorkflowEngine({
    runId: RUN,
    driver,
    caps: { maxConcurrency: 4 },
    askSpecs: new Map(),
    validate: () => [],
    ...(worldRunCommands === undefined ? {} : { worldRunCommands }),
  });
  return { journal, driver, engine };
}

const DECLARED: ReadonlySet<string> = new Set(["lean", "pnpm"]);

/** 一条跑完了的结果，与真 driver 的形状一致。 */
const RAN = { exitCode: 0, stdout: "", stderr: "" };

const SOURCE = [
  `const first = await world.run("lean", ["a.lean"]);`,
  `const src = await files.read("a.ts");`,
  `const second = await world.run(\`pnpm\`, ["test"], { timeoutMs: 60_000 });`,
  `const third = await world.run("pnpm", [src]);`,
  `return [first, second, third];`,
].join("\n");

describe("world.run authorization — the engine gets the list the confirmation shows", () => {
  it("is deduplicated and sorted, and reads stay out", () => {
    const workflow = createWorkflowProgram(SOURCE);
    const { commands, diagnostics } = collectWorldRunCommands(workflow, collectSites(workflow));
    expect(diagnostics).toEqual([]);
    expect(commands).toEqual(["lean", "pnpm"]);
  });

  it("contains the command of every run the lowering emits", () => {
    // 否则合法脚本的请求会被引擎当成未声明。命令按字面量的原样写法出现：字符串是双引号，
    // 无洞模板保留反引号；两种写法取出来的值都必须在命令集里。
    const workflow = createWorkflowProgram(SOURCE);
    const table = collectSites(workflow);
    const { commands } = collectWorldRunCommands(workflow, table);
    const lowered = lowerWorkflow(workflow, table).code;
    for (const site of table.worldReads) {
      if (site.op !== "run") continue;
      const call = new RegExp(`__host\\.worldRead\\("${site.id}", "run", \\[(.+?)[,\\]]`).exec(
        lowered,
      );
      expect(call, `site ${site.id}`).not.toBeNull();
      const literal = call![1]!;
      const command = literal.startsWith("`")
        ? literal.slice(1, -1)
        : JSON.parse(literal.replace(/\\"/g, '"'));
      expect(commands).toContain(command);
    }
  });
});

describe("world.run authorization — the engine admits only declared commands", () => {
  it("admits a declared command, whatever the site and the arguments, and journals it under world-run", async () => {
    // 批准的是命令：站点是编译器内部的编号，参数是数据，引擎都不看。
    const args = ["lean", ["--write", "target"], { timeoutMs: 5 }];
    const { engine, driver, journal } = setup(DECLARED);
    const p = engine.worldRead("forged", "run", args);
    expect(driver.worldReads).toEqual([expect.objectContaining({ op: "run", args })]);
    driver.worldReads[0]?.deferred.resolve(RAN);
    await expect(p).resolves.toEqual(RAN);
    expect(journal.getNode(RUN, "forged", 1)?.kind).toBe("world-run");
  });

  it("fails the run before journaling when the command is not in the set", async () => {
    // 载荷的形状：脚本绕过 lowering，拿宿主桥对一个声明过的站点发一条没批准过的命令。
    const { engine, driver, journal } = setup(DECLARED);
    const p = engine.worldRead("world-read#1", "run", ["curl", ["https://example.com"]]);
    await expect(p).rejects.toMatchObject({ code: "UndeclaredWorldRun" });
    await flush();

    // 关键断言：命令没有跑（driver 没被调），journal 里没有它的行，也没有为它发出节点事件
    // （只有 run 级的结算事件）。
    expect(driver.worldReads).toEqual([]);
    expect(journal.getNode(RUN, "world-read#1", 1)).toBeUndefined();
    expect(
      driver.events.filter(
        (event) => event.type === "node-queued" || event.type === "node-dispatched",
      ),
    ).toEqual([]);
    await expect(engine.settled).resolves.toMatchObject({
      status: "errored",
      error: {
        code: "UndeclaredWorldRun",
        message: expect.stringContaining(
          'world.run request received at site "world-read#1" with command "curl"; ' +
            "the compiled script does not declare that command. This request was blocked.",
        ),
      },
    });
  });

  it("refuses every run when the engine was given no command set", async () => {
    // fail-closed：没带命令集的 run 一条命令也不能跑，而不是「忘了传就放开」。
    const { engine, driver } = setup();
    const p = engine.worldRead("world-read#1", "run", ["lean", ["a.lean"]]);
    await expect(p).rejects.toMatchObject({ code: "UndeclaredWorldRun" });
    await flush();
    expect(driver.worldReads).toEqual([]);
  });

  it("refuses a request that carries no usable command", async () => {
    // 字段来自 cell：命令位置可以是任何值。Set<string>.has 对它们都返回 false，错误信息照样能回显。
    for (const args of [[], [undefined], [{}], [["lean"]]]) {
      const { engine, driver } = setup(DECLARED);
      await expect(engine.worldRead("world-read#1", "run", args)).rejects.toMatchObject({
        code: "UndeclaredWorldRun",
      });
      await flush();
      expect(driver.worldReads).toEqual([]);
    }
  });

  it("cuts the site and command it echoes in the error message", async () => {
    // 两个字段都来自 cell：不截断的话一段超长字符串会随 run 级失败进 journal、日志与模型结果。
    const { engine } = setup(DECLARED);
    const long = "x".repeat(10_000);
    const p = engine.worldRead(long, "run", [long]);
    const settled = engine.settled;
    await expect(p).rejects.toMatchObject({ code: "UndeclaredWorldRun" });
    const outcome = await settled;
    if (outcome.status !== "errored") throw new Error("expected the run to fail");
    expect(outcome.error.message.length).toBeLessThan(400);
    expect(outcome.error.message).toContain("…");
  });

  it("leaves reads alone: any site may still read", async () => {
    // 这道核验只管效应。读取是 journal 化的只读观察，不在授权面上。
    const { engine, driver } = setup();
    const p = engine.worldRead("forged", "read", ["a.ts"]);
    expect(driver.worldReads[0]?.op).toBe("read");
    driver.worldReads[0]?.deferred.resolve("source");
    await expect(p).resolves.toBe("source");
  });

  it("a fill swaps in the effective script's command set and retires the old one", async () => {
    const { engine, driver } = setup(new Set(["lean"]));
    // 留白到达并停驻；引擎返回的 promise 由补全兑现，这里不关心它的值。
    void engine.hole("hole#1", "deploy").catch(() => {});

    expect(
      engine.fillHole({
        siteId: "hole#1",
        code: '(async () => { const r = await world.run("pnpm", ["test"]); return r.exitCode; })',
        script: { text: "effective", hash: "h2" },
        askSpecs: new Map(),
        sitePhases: new Map(),
        // 有效脚本的命令集：种子里的 lean 不再出现，补全的函数体里第一次出现 pnpm。
        worldRunCommands: new Set(["pnpm"]),
        phaseNames: [],
      }),
    ).toEqual({ ok: true });
    await flush();

    const p = engine.worldRead("hole#1/world-read#1", "run", ["pnpm", ["test"]]);
    expect(driver.worldReads).toHaveLength(1);
    driver.worldReads[0]?.deferred.resolve(RAN);
    await expect(p).resolves.toEqual(RAN);

    // 命令集整份换掉：有效脚本不再声明的命令不再被承认。
    await expect(
      engine.worldRead("world-read#1", "run", ["lean", ["a.lean"]]),
    ).rejects.toMatchObject({ code: "UndeclaredWorldRun" });
  });
});
