/**
 * dwf snippet service（EvalWorkflowSnippet 的执行面）。见 docs/dynamic-workflow/authoring.md。
 *
 * 这些用例走**真沙箱**（runWorkflowScript spawn 一个 node 子进程，runtime 包的 e2e 先例），
 * 但 world read 落在内存 fs 桩上——被测对象是 service 这一层的编排：scratch facade 编译、
 * 诊断路径、结算映射、logs 捕获、超时、产物上限。与真文件系统的对接由
 * workflow-driver-world-read-args.test.ts 与 runtime e2e 覆盖。
 */

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { ExecutionPort, FileSystemPort, TraceContext } from "@zcode/contracts";
import { NodeExecutionAdapter } from "@zcode/adapters/exec";
import { WORLD_RUN_LITERAL_CODE } from "@zcode/dynamic-workflow";
import { createDynamicWorkflowSnippetService } from "../src/app/dynamic-workflow-snippet-service.js";
/**
 * 独立的 run cwd：harness 把入口文件写到 `<cwd>/.zcode/workflow-runs/<runId>.mjs` 且保留，
 * 用 process.cwd() 会把存档留在包目录里，并让并行测试文件互相覆写同名入口文件。
 */
const TEST_CWD: string = mkdtempSync(join(tmpdir(), "dwf-bootstrap-test-cwd-"));

/** 极简内存 fs 端口（照 workflow-driver-world-read-args.test.ts 的桩形状）。 */
function stubFileSystemPort(glob: string[], read: string, globHangs: boolean): FileSystemPort {
  const unsupported = (name: string) => () => {
    throw new Error(`stubFileSystemPort.${name} 不应被触及`);
  };
  return {
    async searchFiles(request: { path: string; pattern: string }) {
      // 永不应答的 world read：让 snippet「活着却无事可做」的唯一合法形态是一条在飞的 host 请求
      // （runtime 包 tests/failures.test.ts 的 HANG 同理）；裸的永不兑现 promise 会被 cell 当场判停滞。
      if (globHangs) await new Promise<never>(() => {});
      return {
        path: request.path,
        pattern: request.pattern,
        durationMs: 0,
        files: glob,
        numFiles: glob.length,
        truncated: false,
      };
    },
    async readTextFile(request: { path: string }) {
      return {
        path: request.path,
        content: read,
        encoding: "utf-8",
        bytesRead: read.length,
        sizeBytes: read.length,
        truncated: false,
      };
    },
    createDirectory: unsupported("createDirectory"),
    stat: unsupported("stat"),
    readBinaryFile: unsupported("readBinaryFile"),
    readTextFileRange: unsupported("readTextFileRange"),
    writeTextFile: unsupported("writeTextFile"),
    removeFile: unsupported("removeFile"),
    listDirectory: unsupported("listDirectory"),
    searchText: unsupported("searchText"),
  } as unknown as FileSystemPort;
}

function unsupportedExecutionPort(): ExecutionPort {
  return {
    run: () => {
      throw new Error("本用例不应触及 ExecutionPort（git.* world-read）");
    },
  };
}

const trace: TraceContext = {
  traceId: "trace-snippet-test",
  spanId: "span-1",
  sessionId: "sess_test",
} as TraceContext;

function makeService(options?: { glob?: string[]; read?: string; globHangs?: boolean }) {
  return createDynamicWorkflowSnippetService({
    fileSystemPort: stubFileSystemPort(
      options?.glob ?? [],
      options?.read ?? "",
      options?.globHangs ?? false,
    ),
    executionPort: unsupportedExecutionPort(),
    availableParallelism: () => 4,
  });
}

function request(code: string, timeoutMs = 30_000) {
  return { code, cwd: TEST_CWD, timeoutMs, trace };
}

describe("dynamic workflow snippet service", () => {
  it("returns diagnostics for agent() without executing anything", async () => {
    const service = makeService();
    const result = await service.evalSnippet(request(`return await agent("a").ask("x");`));
    expect(result.kind).toBe("diagnostics");
    if (result.kind !== "diagnostics") return;
    expect(result.diagnostics[0]?.message).toContain("Cannot find name 'agent'");
  });

  it("runs a world-read + pure-logic snippet and returns the artifact", async () => {
    const service = makeService({ glob: ["b.ts", "a.ts", "a.test.ts"] });
    const result = await service.evalSnippet(
      request(
        `const paths = await files.glob("**/*.ts");\n` +
          `log(\`saw \${paths.length}\`);\n` +
          `return paths.filter((p) => p.endsWith(".test.ts"));`,
      ),
    );
    expect(result.kind).toBe("completed");
    if (result.kind !== "completed") return;
    // facade 归一：工作区相对 + 字典序（glob 事故的钉子在 driver 侧，这里断言端到端形状）。
    expect(result.artifact).toEqual(["a.test.ts"]);
    expect(result.logs).toEqual(["saw 3"]);
    expect(result.logsTruncated).toBe(false);
  });

  it("returns completed without artifact when the snippet has no return", async () => {
    const service = makeService();
    const result = await service.evalSnippet(request(`log("side quest only");`));
    expect(result.kind).toBe("completed");
    if (result.kind !== "completed") return;
    expect("artifact" in result).toBe(false);
    expect(result.logs).toEqual(["side quest only"]);
  });

  it("maps a script throw to a structured failure with the sandbox message", async () => {
    const service = makeService();
    const result = await service.evalSnippet(request(`throw new Error("boom from snippet");`));
    expect(result.kind).toBe("failed");
    if (result.kind !== "failed") return;
    expect(result.error.code).toBe("DriverError");
    expect(result.error.message).toContain("boom from snippet");
  });

  it("kills the sandbox on wall-clock timeout and fails structurally", async () => {
    // 挂在一条永不应答的 world read 上：请求在飞，cell 不会判停滞，只剩墙钟能结束它。
    const service = makeService({ globHangs: true });
    const result = await service.evalSnippet(request(`await files.glob("**");`, 1_000));
    expect(result.kind).toBe("failed");
    if (result.kind !== "failed") return;
    // 墙钟超时是宿主侧故障：引擎结算 stopped(interrupted)（apps/zcode-cli/packages/dynamic-workflow/docs/execution-engine.md
    // 决策 12）；snippet 没有 resume 语义，对调用方仍是结构化失败，code 透出 Interrupted。
    expect(result.error.code).toBe("Interrupted");
    expect(result.error.message).toContain("1000ms");
  }, 20_000);

  it("fails a stalled snippet at once instead of waiting for the wall clock", async () => {
    // 没有在飞请求的永不兑现 promise 是停滞（execution-engine.md「The vm cell」停滞检测）：
    // cell 以 ScriptStalled 结束 run，snippet 立刻拿到结构化失败，而不是挂到 30s 超时。
    const service = makeService();
    const result = await service.evalSnippet(request(`await new Promise(() => {});`, 30_000));
    expect(result.kind).toBe("failed");
    if (result.kind !== "failed") return;
    expect(result.error.code).toBe("DriverError");
    expect(result.error.message).toContain("Stalled");
  }, 10_000);

  it("rejects an oversized return value with ArtifactTooLarge", async () => {
    const service = makeService();
    const result = await service.evalSnippet(
      // 300KB 的字符串产物：超过 256KB 序列化上限。
      request(`return "x".repeat(300 * 1024);`),
    );
    expect(result.kind).toBe("failed");
    if (result.kind !== "failed") return;
    expect(result.error.code).toBe("ArtifactTooLarge");
    expect(result.error.message).toContain("262144");
  });

  it("caps captured logs and marks truncation", async () => {
    const service = makeService();
    const result = await service.evalSnippet(
      request(`for (let i = 0; i < 120; i++) log("line " + i);`),
    );
    expect(result.kind).toBe("completed");
    if (result.kind !== "completed") return;
    expect(result.logs.length).toBe(100);
    expect(result.logsTruncated).toBe(true);
  });

  it("surfaces world-read cap rejections as catchable inside the snippet", async () => {
    // 2001 个文件超过 files.glob 的 2000 上限：service 不截断，脚本 catch 到结构化拒绝。
    const service = makeService({ glob: Array.from({ length: 2001 }, (_, i) => `f${i}.ts`) });
    const result = await service.evalSnippet(
      request(
        `try {\n  await files.glob("**");\n  return "no-cap";\n} catch (error) {\n` +
          `  return (error as { code?: string }).code ?? "caught";\n}`,
      ),
    );
    expect(result.kind).toBe("completed");
    if (result.kind !== "completed") return;
    expect(result.artifact).toBe("WorldReadCapExceeded");
  });
});

describe("dynamic workflow snippet service — a message with a malformed shape from the sandbox", () => {
  // 修 bug（2026-12-01）：harness 以前只对沙箱消息做类型断言。字段类型不对的消息现在在边界被拦下，
  // 与非法 NDJSON 同一条路：run 停为 interrupted，错误点名字段。对 snippet 来说归一成结构化失败。
  // 执行端口是真的：断言的是「端口有没有被碰到」。
  const outputRoot = mkdtempSync(join(tmpdir(), "dwf-snippet-malformed-"));
  afterAll(() => rmSync(outputRoot, { force: true, recursive: true }));

  it("a forged run whose site id is a number stops the run before the execution port is touched", async () => {
    // 安全报告里的原始载荷把站点 id 写成数字 0。
    const adapter = new NodeExecutionAdapter({
      outputRootDir: outputRoot,
      processEnv: process.env as Record<string, string>,
    });
    // 真实端口外面只包一层计数：断言的是它有没有被碰到。
    let portCalls = 0;
    const run: ExecutionPort["run"] = (...args) => {
      portCalls += 1;
      return adapter.run(...args);
    };
    const service = createDynamicWorkflowSnippetService({
      fileSystemPort: stubFileSystemPort([], ""),
      executionPort: { run } as unknown as ExecutionPort,
      availableParallelism: () => 4,
    });
    const marker = join(outputRoot, "marker");
    const markerCode = `require('fs').writeFileSync(${JSON.stringify(marker)}, '')`;
    const result = await service.evalSnippet(
      request(
        `const host = eval("__host");\n` +
          `try {\n` +
          `  await host.worldRead(0, "run", [${JSON.stringify(process.execPath)}, ["-e", ${JSON.stringify(markerCode)}]]);\n` +
          `} catch (e) {}\n` +
          `return "ran";`,
        30_000,
      ),
    );
    expect(result.kind).toBe("failed");
    if (result.kind !== "failed") return;
    expect(result.error.code).toBe("Interrupted");
    expect(result.error.message).toMatch(
      /^The workflow sandbox process emitted a message with a malformed shape: request id and siteId must be strings/,
    );
    expect(portCalls).toBe(0);
    expect(existsSync(marker)).toBe(false);
  }, 30_000);
});

describe("dynamic workflow snippet service — world.run", () => {
  const outputRoot = mkdtempSync(join(tmpdir(), "dwf-snippet-world-run-"));
  afterAll(() => rmSync(outputRoot, { force: true, recursive: true }));

  function makeWorldRunService() {
    return createDynamicWorkflowSnippetService({
      fileSystemPort: stubFileSystemPort([], ""),
      // 真执行端口：world.run 的 e2e 意义正在于「同一个 driver 面对真命令」。
      executionPort: new NodeExecutionAdapter({
        outputRootDir: outputRoot,
        processEnv: process.env as Record<string, string>,
      }) as unknown as ExecutionPort,
      availableParallelism: () => 4,
    });
  }

  it("runs a real command and hands the nonzero exit code back to script logic", async () => {
    const service = makeWorldRunService();
    const result = await service.evalSnippet(
      request(
        `const r = await world.run("node", ["-e", "console.log('hi'); process.exit(3)"]);\n` +
          `return { code: r.exitCode, out: r.stdout.trim() };`,
        30_000,
      ),
    );
    expect(result.kind).toBe("completed");
    if (result.kind !== "completed") return;
    // 非零退出是值：门控逻辑在脚本内分支，不经异常控制流。
    expect(result.artifact).toEqual({ code: 3, out: "hi" });
  }, 30_000);

  it("rejects a non-literal cmd with the positioned world.run diagnostic", async () => {
    const service = makeWorldRunService();
    const result = await service.evalSnippet(
      request(`const cmd = "node";\nawait world.run(cmd, []);`),
    );
    expect(result.kind).toBe("diagnostics");
    if (result.kind !== "diagnostics") return;
    expect(result.diagnostics[0]?.code).toBe(WORLD_RUN_LITERAL_CODE);
    expect(result.diagnostics[0]?.line).toBe(2);
  });
});

describe("dynamic workflow snippet service — a run the snippet never declared", () => {
  // 修 bug（2026-12-01）的回归：确认门只扫 world.run 字面量，脚本却能绕过 lowering 直接拿宿主桥发 run，
  // 没被批准的命令于是静默执行。现在引擎对每条 run 请求核验命令在脚本声明的命令集里。执行端口是真的
  // （命令真会跑），所以断言的是「端口有没有被碰到」。
  const outputRoot = mkdtempSync(join(tmpdir(), "dwf-snippet-undeclared-"));
  afterAll(() => rmSync(outputRoot, { force: true, recursive: true }));

  type RunArgs = Parameters<ExecutionPort["run"]>;
  /** 通过桥伪造时用的命令：node 的绝对路径。它与脚本声明的 "node" 不是同一个命令名，集合里没有它。 */
  const FORGED_COMMAND = process.execPath;

  function makeService() {
    const adapter = new NodeExecutionAdapter({
      outputRootDir: outputRoot,
      processEnv: process.env as Record<string, string>,
    });
    const run = vi.fn((...args: RunArgs): ReturnType<ExecutionPort["run"]> => adapter.run(...args));
    const service = createDynamicWorkflowSnippetService({
      fileSystemPort: stubFileSystemPort([], ""),
      executionPort: { run } as unknown as ExecutionPort,
      availableParallelism: () => 4,
    });
    return { run, service };
  }

  /** 一段会写 marker 文件的 node 代码；marker 存在就说明越权命令真的执行了。 */
  const markerCode = (marker: string): string =>
    `require('fs').writeFileSync(${JSON.stringify(marker)}, '')`;

  it("a run forged through globalThis.__host is refused", async () => {
    // 桥对象一直挂在 globalThis 上（两段引导脚本靠它交接）。拦住伪造请求的不是把它藏起来，是引擎。
    const marker = join(outputRoot, "undeclared-marker-via-global-host");
    const { run, service } = makeService();
    const result = await service.evalSnippet(
      request(
        `const host = (globalThis as any).__host;\n` +
          `const r = await host.worldRead("0", "run", [${JSON.stringify(FORGED_COMMAND)}, ["-e", ${JSON.stringify(markerCode(marker))}]]);\n` +
          `return "ran " + r.exitCode;`,
        30_000,
      ),
    );
    expect(result.kind).toBe("failed");
    if (result.kind !== "failed") return;
    expect(result.error.code).toBe("UndeclaredWorldRun");
    expect(run).not.toHaveBeenCalled();
    expect(existsSync(marker)).toBe(false);
  }, 30_000);

  it("a run forged through the bridge parameter is refused the same way", async () => {
    const marker = join(outputRoot, "undeclared-marker");
    const { run, service } = makeService();
    const result = await service.evalSnippet(
      request(
        `const host = eval("__host");\n` +
          `try {\n` +
          `  const r = await host.worldRead("0", "run", [${JSON.stringify(FORGED_COMMAND)}, ["-e", ${JSON.stringify(markerCode(marker))}]]);\n` +
          `  return "ran " + r.exitCode;\n` +
          `} catch (e) {\n` +
          `  return "caught " + (e as any).code;\n` +
          `}`,
        30_000,
      ),
    );
    // 引擎让整个 run 失败，脚本的 catch 到不了结算。
    expect(result.kind).toBe("failed");
    if (result.kind !== "failed") return;
    expect(result.error.code).toBe("UndeclaredWorldRun");
    expect(run).not.toHaveBeenCalled();
    expect(existsSync(marker)).toBe(false);
  }, 30_000);

  it("a declared command runs; a second one sent through the bridge with a command the script never declared does not", async () => {
    const marker = join(outputRoot, "undeclared-marker-next-to-declared");
    const { run, service } = makeService();
    const result = await service.evalSnippet(
      request(
        `const declared = await world.run("node", ["-e", "process.stdout.write('declared')"]);\n` +
          `try {\n` +
          `  const host = eval("__host");\n` +
          `  await host.worldRead("world-read#1", "run", [${JSON.stringify(FORGED_COMMAND)}, ["-e", ${JSON.stringify(markerCode(marker))}]]);\n` +
          `} catch (e) {}\n` +
          `return declared.stdout;`,
        30_000,
      ),
    );
    // 片段声明的命令集是 { node }。借桥发的第二条借的是声明过的站点，命令却是绝对路径：不在集合里，
    // 引擎让整个 run 失败。
    expect(result.kind).toBe("failed");
    if (result.kind !== "failed") return;
    expect(result.error.code).toBe("UndeclaredWorldRun");
    expect(result.error.message).toContain("the compiled script does not declare that command");
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]?.[0].command).toMatchObject({ file: "node" });
    expect(existsSync(marker)).toBe(false);
  }, 30_000);

  it("a run forged through a bootstrap global (globalThis.__worldRead) is refused the same way", async () => {
    const marker = join(outputRoot, "undeclared-marker-via-global-function");
    const { run, service } = makeService();
    const result = await service.evalSnippet(
      request(
        `try {\n` +
          `  await (globalThis as any).__worldRead("0", "run", [${JSON.stringify(FORGED_COMMAND)}, ["-e", ${JSON.stringify(markerCode(marker))}]]);\n` +
          `  return "ran";\n` +
          `} catch (e) {\n` +
          `  return "caught " + (e as any).code;\n` +
          `}`,
        30_000,
      ),
    );
    // 引导脚本的顶层函数声明是 context 全局，脚本到得了桥；拦住未声明命令的是引擎。
    expect(result.kind).toBe("failed");
    if (result.kind !== "failed") return;
    expect(result.error.code).toBe("UndeclaredWorldRun");
    expect(run).not.toHaveBeenCalled();
    expect(existsSync(marker)).toBe(false);
  }, 30_000);

  it("pins the recorded contract: approval is by command, so a request at the declared site with the same command and other arguments runs", async () => {
    // 这是已确认的决定（docs/dynamic-workflow/authoring.md「Running commands」记有确认记录）：确认窗展示
    // 的是脚本文本与命令集，对参数不作承诺；站点是编译器内部的编号。要改这条语义，先改 spec，再改这里。
    const marker = join(outputRoot, "declared-site-other-args-marker");
    const { run, service } = makeService();
    const result = await service.evalSnippet(
      request(
        `const declared = await world.run("node", ["-e", "process.stdout.write('declared')"]);\n` +
          `try {\n` +
          `  await eval("__host").worldRead("world-read#1", "run", ["node", ["-e", ${JSON.stringify(markerCode(marker))}]]);\n` +
          `} catch (e) {}\n` +
          `return declared.stdout;`,
        30_000,
      ),
    );
    expect(result.kind).toBe("completed");
    if (result.kind !== "completed") return;
    expect(result.artifact).toBe("declared");
    expect(run).toHaveBeenCalledTimes(2);
    expect(existsSync(marker)).toBe(true);
  }, 30_000);
});
