import fsp, { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import type { SkillDiagnostic, SkillLoadOutcome } from "@zcode/contracts";

// 回归（2026-11-23，v3.19.1 线上）：技能根下单个条目读不出来，不再让整个根返回空。
//
// 根因：共享扫描函数的契约是「只吞 ENOENT，其余错误向上抛」，调用方收到抛出后对整个根返回 [] 并发一条
// 根级诊断。用户 `~/.zcode/skills` 里有两个 stat 报 EACCES 的条目（dev、do）时，同根的其他 skill 全部
// 对模型不可见。
//
// 修复后的分级：非插件来源的根，单个直接子条目读不出来只跳过该条目，并逐条发以该条目为 path 的
// 诊断；条目不是目录而报 ENOTDIR 的属于常态缺失，不报诊断。根目录自身读不出来、以及插件来源的根，
// 仍是整根失败（整根失败的用例见 skills.test.ts）。
// 插件侧另有调用链靠「抛出」区分「读不了」与「不存在」，所以不能在共享函数里一概吞掉。
//
// 注入方式：改写 fs/promises 的 CJS 导出后 syncBuiltinESMExports()，并且必须在被测模块加载之前装好
// （之后替换对已加载模块不生效，2026-11-23 实测）。异步拒绝，保持真实的线程池时序。

type Failure = () => NodeJS.ErrnoException;
const failures = new Map<string, Failure>();
let injected = 0;
const originalStat = fsp.stat;

fsp.stat = (async (path: Parameters<typeof fsp.stat>[0], ...rest: unknown[]) => {
  const target = String(path);
  const failure = failures.get(target);
  await new Promise<void>((resolve) => setTimeout(resolve, 5));
  if (failure) {
    injected += 1;
    throw failure();
  }
  return (originalStat as (...args: unknown[]) => Promise<unknown>)(target, ...rest);
}) as typeof fsp.stat;
syncBuiltinESMExports();

const { createNodeSkillAdapter } = await import("../src/skills/index.js");

const errno = (code: string, path: string): NodeJS.ErrnoException =>
  Object.assign(new Error(`${code}: injected for ${path}`), { code });

interface Fixture {
  root: string;
  skills: string;
}

let fixture: Fixture;

beforeEach(async () => {
  failures.clear();
  injected = 0;
  const root = await mkdtemp(join(tmpdir(), "skills-entry-errors-"));
  const skills = join(root, "skills");
  await mkdir(join(skills, "good"), { recursive: true });
  await writeFile(
    join(skills, "good", "SKILL.md"),
    "---\nname: good\ndescription: good skill\n---\nbody\n",
  );
  await mkdir(join(skills, "dev"), { recursive: true });
  await mkdir(join(skills, "do"), { recursive: true });
  fixture = { root, skills };
});

afterEach(async () => {
  failures.clear();
  await rm(fixture.root, { recursive: true, force: true });
});

afterAll(() => {
  failures.clear();
  fsp.stat = originalStat;
  syncBuiltinESMExports();
});

function failEntry(entry: string, code = "EACCES") {
  failures.set(join(fixture.skills, entry, "SKILL.md"), () => errno(code, entry));
}

const scanFailed = (outcome: SkillLoadOutcome): SkillDiagnostic[] =>
  outcome.diagnostics
    .filter((diagnostic) => diagnostic.code === "skill_scan_failed")
    .toSorted((left, right) => String(left.path).localeCompare(String(right.path)));

it("非插件根下读不出来的条目被逐条跳过并逐条报诊断，同根其他 skill 照常加载", async () => {
  failEntry("dev");
  failEntry("do");

  const outcome = await createNodeSkillAdapter().discoverSkills({
    roots: [{ path: fixture.skills, priority: 0, scope: "user", source: "zcode" }],
    workingDirectory: fixture.root,
  });

  // 前置条件：两个注入都被扫描抛出了，否则下面的断言没有意义。
  expect(injected).toBeGreaterThanOrEqual(2);
  expect(outcome.skills.map((skill) => skill.name)).toEqual(["good"]);
  expect(scanFailed(outcome)).toEqual([
    expect.objectContaining({ severity: "warning", path: join(fixture.skills, "dev") }),
    expect.objectContaining({ severity: "warning", path: join(fixture.skills, "do") }),
  ]);
  expect(outcome.diagnostics).toHaveLength(2);
});

it("诊断的 path 是读不出来的条目，message 是文件系统的原始错误", async () => {
  failEntry("dev");

  const outcome = await createNodeSkillAdapter().discoverSkills({
    roots: [{ path: fixture.skills, priority: 0, scope: "user", source: "zcode" }],
    workingDirectory: fixture.root,
  });

  const [diagnostic, ...rest] = scanFailed(outcome);
  expect(rest).toEqual([]);
  expect(diagnostic?.path).toBe(join(fixture.skills, "dev"));
  expect(diagnostic?.message).toContain("EACCES");
});

it("指向普通文件的链接是常态缺失：跳过，且不报诊断", async (ctx) => {
  // 真实的文件系统形态，不靠注入：stat("<链接>/SKILL.md") 在 macOS、Linux 上报 ENOTDIR，
  // 在 Windows 上报 ENOENT。两者都按常态缺失处理，所以断言与平台无关。
  // 没有创建文件链接权限的平台（Windows 未开开发者模式）跳过，做法同 skill-catalog.test.ts。
  const plain = join(fixture.root, "plain.txt");
  await writeFile(plain, "not a skill\n");
  try {
    await symlink(plain, join(fixture.skills, "link-skill"), "file");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    ctx.skip();
  }

  const outcome = await createNodeSkillAdapter().discoverSkills({
    roots: [{ path: fixture.skills, priority: 0, scope: "user", source: "zcode" }],
    workingDirectory: fixture.root,
  });

  // 前置条件：没有任何注入，这一条确实来自真实的文件系统。
  expect(injected).toBe(0);
  expect(outcome.skills.map((skill) => skill.name)).toEqual(["good"]);
  expect(outcome.diagnostics).toEqual([]);
});

it("注入的 ENOTDIR 不报诊断，同一次扫描里的 EACCES 仍然逐条报", async () => {
  // 上面那条在不能创建文件链接的平台上会跳过，所以用注入把这条规则固定下来，与平台无关。
  failEntry("do", "ENOTDIR");
  failEntry("dev");

  const outcome = await createNodeSkillAdapter().discoverSkills({
    roots: [{ path: fixture.skills, priority: 0, scope: "user", source: "zcode" }],
    workingDirectory: fixture.root,
  });

  expect(injected).toBeGreaterThanOrEqual(2);
  expect(outcome.skills.map((skill) => skill.name)).toEqual(["good"]);
  expect(scanFailed(outcome)).toEqual([
    expect.objectContaining({ path: join(fixture.skills, "dev") }),
  ]);
  expect(outcome.diagnostics).toHaveLength(1);
});

it("插件来源的根保持整根失败：只有一条根级诊断，结果为空", async () => {
  failEntry("dev");
  failEntry("do");

  const outcome = await createNodeSkillAdapter().discoverSkills({
    roots: [{ path: fixture.skills, priority: 0, scope: "user", source: "plugin" }],
    workingDirectory: fixture.root,
  });

  expect(injected).toBeGreaterThanOrEqual(1);
  expect(outcome.skills).toEqual([]);
  expect(outcome.diagnostics).toEqual([
    expect.objectContaining({ code: "skill_scan_failed", path: fixture.skills }),
  ]);
});

it("没有任何读失败的条目时不产生诊断", async () => {
  const outcome = await createNodeSkillAdapter().discoverSkills({
    roots: [{ path: fixture.skills, priority: 0, scope: "user", source: "zcode" }],
    workingDirectory: fixture.root,
  });

  expect(outcome.skills.map((skill) => skill.name)).toEqual(["good"]);
  expect(outcome.diagnostics).toEqual([]);
});
