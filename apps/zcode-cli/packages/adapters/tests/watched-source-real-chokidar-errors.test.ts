import fsp, { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { Logger } from "@zcode/contracts";
import type { WatchedEntry, WatchedLoad } from "../src/watch/watched-source.js";

// 回归（2026-11-23，v3.19.1 线上）：这里用真实 chokidar，不替换它。
//
// 根因：bind() 的 error 处理器收到第一个错误就中止并 close() watcher。chokidar 的 close() 会移除全部
// 监听，而它对目录条目是并发 stat 的：仍在途的第二个 stat 之后报错，照样 emit("error")，没有监听者
// 就按 Node 语义抛出，落在它内部一个没人接管的 Promise 上，成为进程级未处理拒绝。用户技能目录里有两
// 个 stat 报 EACCES 的条目时，CLI 进程创建技能目录即崩。
//
// 旧的失败用例（watched-source-failures.test.ts）用 EventEmitter 假 watcher：每个 watcher 只发一次
// error、close 只改标志，所以看不到这条路径。这里保留真实库，只让指定路径的 stat 失败。
//
// 约束：
// - 注入必须异步拒绝。同步 Promise.reject 会让第一个错误在第二个 stat 发出之前就被处理，竞态被掩盖。
// - 注入要在被测模块加载之前装好。chokidar 一旦先加载，之后替换 fs/promises 的导出对它不再生效
//   （2026-11-23 实测）；所以先替换，再动态 import 被测模块。
// - vi.mock("node:fs/promises") 替换不到 chokidar 的导入：它的入口按名字导出内置模块的函数。这里改写
//   CJS 导出后 syncBuiltinESMExports() 同步到 ESM 绑定，做法同 skill-catalog.test.ts。
// - 不替换 chokidar：补丁加在已安装的库上（patches/chokidar@4.0.3.patch），用例要对真实构建生效。

type Failure = () => NodeJS.ErrnoException;
/** 路径 → 注入的错误。 */
const failures = new Map<string, Failure>();
/** 路径 → stat 返回前的延迟（毫秒）。 */
const delays = new Map<string, number>();
/** 注入的失败被真实库抛出的次数：每个用例都断言它，证明注入确实作用到了被测路径上。 */
let injected = 0;
/** 加载器被完整读取的次数：用来断言文件事件确实触发了重读（监听有效）。 */
let loads = 0;

const originalStat = fsp.stat;

function installStatInjection(): void {
  fsp.stat = (async (path: Parameters<typeof fsp.stat>[0], ...rest: unknown[]) => {
    const target = String(path);
    const failure = failures.get(target);
    // 没有配置延迟也给一次事件循环：保持真实的线程池异步时序。
    await new Promise<void>((resolve) => setTimeout(resolve, delays.get(target) ?? 5));
    if (failure) {
      injected += 1;
      throw failure();
    }
    return (originalStat as (...args: unknown[]) => Promise<unknown>)(target, ...rest);
  }) as typeof fsp.stat;
  syncBuiltinESMExports();
}

installStatInjection();
const { createWatchedEntry } = await import("../src/watch/watched-source.js");

function errno(code: string, path: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: injected for ${path}`), { code });
}

interface Fixture {
  root: string;
  anchor: string;
  logger: Logger & { warn: ReturnType<typeof vi.fn> };
}

let fixture: Fixture;
let entry: WatchedEntry<WatchedLoad> | undefined;
const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => {
  unhandled.push(reason);
};

/** 让在途的 fs 回调和迟到的拒绝都有机会跑完。 */
const settle = (ms = 150) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * 等到注入的失败真的被真实库抛出，不看固定的等待时间：机器负载高时定时器会被推迟，
 * 固定时长会造成假失败。前置条件成立后再留一小段时间收迟到的拒绝。
 */
async function untilInjected(count: number): Promise<void> {
  await vi.waitFor(() => expect(injected).toBeGreaterThanOrEqual(count), {
    timeout: 10_000,
    interval: 20,
  });
  await settle();
}

const warnMessages = () => fixture.logger.warn.mock.calls.map((call) => String(call[0]));
const watcherWarns = () =>
  warnMessages().filter(
    (message) => message.includes("watcher") && !message.includes("bind timed out"),
  );

beforeAll(() => {
  process.on("unhandledRejection", onUnhandled);
});

beforeEach(async () => {
  failures.clear();
  delays.clear();
  injected = 0;
  loads = 0;
  unhandled.length = 0;
  const root = await mkdtemp(join(tmpdir(), "watched-source-real-"));
  const anchor = join(root, "home", ".zcode", "skills");
  await mkdir(join(anchor, "good"), { recursive: true });
  await writeFile(join(anchor, "good", "SKILL.md"), "---\nname: good\n---\nbody\n");
  // 读不了的条目：真实环境里是指向无权限目录的链接，这里用普通目录配合注入的 stat 失败。
  await mkdir(join(anchor, "dev"), { recursive: true });
  await mkdir(join(anchor, "do"), { recursive: true });
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => logger,
  } as unknown as Logger & { warn: ReturnType<typeof vi.fn> };
  fixture = { root, anchor, logger };
  entry = undefined;
});

afterEach(async () => {
  entry?.close();
  entry = undefined;
  // 先撤掉注入再清理目录，避免异常路径下的 stat 失败干扰清理。
  failures.clear();
  delays.clear();
  await rm(fixture.root, { recursive: true, force: true });
});

afterAll(async () => {
  // 迟到的拒绝已经在用例里等到并断言过；这里只恢复导出。
  process.off("unhandledRejection", onUnhandled);
  fsp.stat = originalStat;
  syncBuiltinESMExports();
});

async function open(options: { bindTimeoutMs?: number } = {}) {
  entry = await createWatchedEntry({
    load: async () =>
      ({
        files: new Set<string>(),
        directories: new Set([fixture.anchor]),
        commit() {
          loads++;
        },
      }) as WatchedLoad,
    bounds: [join(fixture.root, "home", ".zcode")],
    childName: (name) => !name.startsWith("."),
    label: "Skill catalog",
    logger: fixture.logger,
    ...options,
  });
  return entry;
}

it("两个以上条目的 stat 报 EACCES 时条目照常创建，权限错误不算监听失败", async () => {
  failures.set(join(fixture.anchor, "dev"), () => errno("EACCES", "dev"));
  failures.set(join(fixture.anchor, "do"), () => errno("EACCES", "do"));

  await open();
  await untilInjected(2);

  expect(unhandled).toEqual([]);
  // ignorePermissionErrors：读不出来的条目不发事件，也不计入失败次数。
  expect(watcherWarns()).toEqual([]);
  // 只看「没有告警」不够：绑定超时同样没有 watcher failed 告警，却意味着没有监听。
  // 所以再验证同根其它条目的监听是有效的：新建一个技能目录，必须触发重读。
  const before = loads;
  await mkdir(join(fixture.anchor, "zz"));
  await vi.waitFor(() => expect(loads).toBeGreaterThan(before), { timeout: 10_000, interval: 25 });
}, 30_000);

it("两个以上条目的 stat 报非权限错误码时条目照常创建，迟到的错误不泄漏", async () => {
  failures.set(join(fixture.anchor, "dev"), () => errno("EIO", "dev"));
  failures.set(join(fixture.anchor, "do"), () => errno("EMFILE", "do"));

  await open();
  // 第一个错误就让条目中止，此时第二个 stat 还在途；要等它也返回。
  await untilInjected(2);

  expect(unhandled).toEqual([]);
}, 30_000);

it("bind 截止之后单个迟到的 stat 失败不泄漏", async () => {
  const path = join(fixture.anchor, "dev");
  failures.set(path, () => errno("EIO", "dev"));
  delays.set(path, 400);

  await open({ bindTimeoutMs: 100 });
  // 截止时间先到（条目按超时断路），注入的失败之后才返回。
  expect(warnMessages()).toContain("Skill catalog watcher bind timed out");
  await untilInjected(1);

  expect(unhandled).toEqual([]);
}, 30_000);
