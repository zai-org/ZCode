import fsp, { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Logger } from "@zcode/contracts";

// 回归（2026-11-23）：实时目录采纳快照时，新增的 skill 诊断要记 warn。
//
// 原因：改动前加载器只把 skill 诊断放进快照，主路径上没有任何日志；用户目录里有读不了的条目时，日志里
// 查不到是哪一个。只记上次采纳时没有的诊断：内容不变的重读（文件事件、新会话获取 view）不重复写日志。
// 「上次采纳」属于同一个加载器：加载器跟着共用条目建与销毁。条目存活期间的反复读取（文件事件、新会话
// 获取 view）不重复记；条目关闭后再读会新建加载器，同样的诊断会再记一次，进程重启同理。
//
// 注入方式同 skills-entry-errors.test.ts，必须在被测模块加载之前装好。

type Failure = () => NodeJS.ErrnoException;
const failures = new Map<string, Failure>();
const originalStat = fsp.stat;

fsp.stat = (async (path: Parameters<typeof fsp.stat>[0], ...rest: unknown[]) => {
  const target = String(path);
  const failure = failures.get(target);
  await new Promise<void>((resolve) => setTimeout(resolve, 5));
  if (failure) throw failure();
  return (originalStat as (...args: unknown[]) => Promise<unknown>)(target, ...rest);
}) as typeof fsp.stat;
syncBuiltinESMExports();

const { createSkillCatalogLoader } = await import("../src/skills/catalog.js");

type Options = Parameters<typeof createSkillCatalogLoader>[0];

interface Fixture {
  root: string;
  skills: string;
  logger: Logger & { warn: ReturnType<typeof vi.fn> };
  loader: ReturnType<typeof createSkillCatalogLoader>;
}

let fixture: Fixture;

beforeEach(async () => {
  failures.clear();
  const root = await mkdtemp(join(tmpdir(), "skill-catalog-diagnostics-"));
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  const userConfig = join(home, ".zcode", "cli", "config.json");
  const plugins = join(home, ".zcode", "cli", "plugins");
  const skills = join(home, ".zcode", "skills");
  await mkdir(plugins, { recursive: true });
  await mkdir(join(skills, "good"), { recursive: true });
  await writeFile(
    join(skills, "good", "SKILL.md"),
    "---\nname: good\ndescription: good skill\n---\nbody\n",
  );
  await mkdir(join(skills, "dev"), { recursive: true });
  await mkdir(join(skills, "do"), { recursive: true });
  await mkdir(join(workspace, ".git"), { recursive: true });
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => logger,
  } as unknown as Logger & { warn: ReturnType<typeof vi.fn> };
  const options: Options = {
    homeDirectory: home,
    workingDirectory: workspace,
    configPaths: [join(workspace, ".zcode", "config.json"), userConfig],
    userConfigPath: userConfig,
    pluginStorageRoot: plugins,
    pluginRoots: [],
    bundledRoots: [],
    logger,
  };
  fixture = { root, skills, logger, loader: createSkillCatalogLoader(options) };
});

afterEach(() => rm(fixture.root, { recursive: true, force: true }));

afterAll(() => {
  failures.clear();
  fsp.stat = originalStat;
  syncBuiltinESMExports();
});

function failEntry(entry: string) {
  failures.set(join(fixture.skills, entry, "SKILL.md"), () =>
    Object.assign(new Error(`EACCES: injected for ${entry}`), { code: "EACCES" }),
  );
}

/** 只统计 skill 诊断的 warn；插件配置类警告不在这个用例的范围内。 */
type DiagnosticWarn = [string, { code: string; path?: string; message: string }];
const diagnosticWarns = () =>
  fixture.logger.warn.mock.calls.filter(
    (call) => call[0] === "Skill catalog diagnostic",
  ) as unknown as DiagnosticWarn[];

/** 用同一个加载器读取并采纳一次，对应线上目录源的一次重读。 */
async function adopt() {
  const loaded = await fixture.loader.load();
  loaded.commit();
  return loaded.outcome;
}

it("没有任何诊断时不记 warn", async () => {
  const outcome = await adopt();

  expect(outcome.diagnostics).toEqual([]);
  expect(diagnosticWarns()).toEqual([]);
});

it("新出现的诊断各记一条 warn，内容不变的重读不再记", async () => {
  failEntry("dev");
  const outcome = await adopt();
  // 前置条件：注入确实产生了诊断，否则后面的断言没有意义。
  expect(outcome.diagnostics.map((diagnostic) => diagnostic.path)).toEqual([
    join(fixture.skills, "dev"),
  ]);

  expect(diagnosticWarns()).toEqual([
    [
      "Skill catalog diagnostic",
      expect.objectContaining({ code: "skill_scan_failed", path: join(fixture.skills, "dev") }),
    ],
  ]);
  expect(diagnosticWarns()[0]?.[1].message).toContain("EACCES");

  await adopt();
  await adopt();

  expect(diagnosticWarns()).toHaveLength(1);
});

it("只记新增的诊断；消失后再次出现算新增", async () => {
  failEntry("dev");
  await adopt();

  failEntry("do");
  await adopt();

  expect(diagnosticWarns().map(([, context]) => context.path)).toEqual([
    join(fixture.skills, "dev"),
    join(fixture.skills, "do"),
  ]);

  // 恢复正常：没有诊断，不记。
  failures.clear();
  await adopt();
  expect(diagnosticWarns()).toHaveLength(2);

  // 同一条再次出现：上次采纳时没有它，算新增。
  failEntry("dev");
  await adopt();

  expect(diagnosticWarns()).toHaveLength(3);
  expect(diagnosticWarns()[2]?.[1].path).toBe(join(fixture.skills, "dev"));
});
