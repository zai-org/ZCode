import { execFile as execFileCallback } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveGitSnapshot } from "../src/context/git-snapshot.js";

const execFile = promisify(execFileCallback);

// 用真实 git 验证加固确实生效：仓库配置里的 fsmonitor 不再被 ZCode 自己执行，
// 继承来的 GIT_DIR 不再把快照指向另一个仓库。
async function gitAvailable(): Promise<boolean> {
  try {
    await execFile("git", ["--version"]);
    return true;
  } catch {
    return false;
  }
}

async function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await execFile("git", args, { cwd, env: env ?? process.env });
  return stdout.trim();
}

const runnable = process.platform !== "win32" && (await gitAvailable());

describe.skipIf(!runnable)("automatic git hardening with a real git", () => {
  let root: string;
  let repo: string;
  let otherRepo: string;
  let marker: string;

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "zcode-git-hardening-")));
    repo = join(root, "repo");
    otherRepo = join(root, "other");
    marker = join(root, "fsmonitor-ran");
    for (const [directory, branch] of [
      [repo, "alpha"],
      [otherRepo, "beta"],
    ] as const) {
      await mkdir(directory, { recursive: true });
      await git(directory, ["init", "-q"]);
      await git(directory, ["symbolic-ref", "HEAD", `refs/heads/${branch}`]);
    }
    const script = join(root, "fsmonitor.sh");
    await writeFile(script, `#!/bin/sh\ntouch "${marker}"\nexit 1\n`);
    await chmod(script, 0o755);
    await writeFile(join(repo, "a.txt"), "a\n");
    await git(repo, ["add", "a.txt"]);
    await git(repo, ["config", "core.fsmonitor", script]);
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("does not run the repository's fsmonitor program", async (context) => {
    await rm(marker, { force: true });
    // 对照：不加固的 git status 会执行仓库配置的 fsmonitor。不执行时这个 git 测不了，跳过。
    await git(repo, ["status", "--short"]).catch(() => "");
    if (!existsSync(marker)) context.skip();
    await rm(marker, { force: true });

    const snapshot = await resolveGitSnapshot(repo);
    expect(snapshot).toMatchObject({ isGitRepository: true, gitBranch: "alpha" });
    expect(snapshot.gitStatusLines).toEqual(["A  a.txt"]);
    expect(existsSync(marker)).toBe(false);
  });

  it("reads the working directory's repository even when GIT_DIR is inherited", async () => {
    const inherited = { ...process.env, GIT_DIR: join(otherRepo, ".git") };
    // 对照：带着继承的 GIT_DIR，裸 git 读的是另一个仓库。
    expect(await git(repo, ["symbolic-ref", "--short", "-q", "HEAD"], inherited)).toBe("beta");
    const saved = process.env.GIT_DIR;
    process.env.GIT_DIR = inherited.GIT_DIR;
    try {
      expect((await resolveGitSnapshot(repo)).gitBranch).toBe("alpha");
    } finally {
      if (saved === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = saved;
    }
  });

  it("does not run configured clean, process, included, or '=' filter drivers during status", async () => {
    const filterRepo = join(root, "filter-repo");
    const filterMarker = join(root, "filter-ran");
    const filterScript = join(root, "filter.sh");
    const includedConfig = join(root, "included.cfg");
    await mkdir(filterRepo, { recursive: true });
    await writeFile(filterScript, `#!/bin/sh\necho "$1" >> "${filterMarker}"\ncat\n`);
    await chmod(filterScript, 0o755);

    await git(filterRepo, ["init", "-q"]);
    await git(filterRepo, ["config", "user.name", "zcode-test"]);
    await git(filterRepo, ["config", "user.email", "zcode-test@example.com"]);
    await writeFile(
      join(filterRepo, ".gitattributes"),
      "a.txt filter=cleanDriver\nb.txt filter=Has=Eq\nc.txt filter=procDriver\nd.txt filter=incDriver\n",
    );
    await writeFile(join(filterRepo, "a.txt"), "1\n");
    await writeFile(join(filterRepo, "b.txt"), "1\n");
    await writeFile(join(filterRepo, "c.txt"), "1\n");
    await writeFile(join(filterRepo, "d.txt"), "1\n");
    await git(filterRepo, ["add", "."]);
    await git(filterRepo, ["commit", "-q", "-m", "init"]);

    await git(filterRepo, ["config", "filter.cleanDriver.clean", `"${filterScript}" clean`]);
    await git(filterRepo, ["config", "filter.cleanDriver.required", "true"]);
    await git(filterRepo, ["config", "filter.Has=Eq.clean", `"${filterScript}" eq`]);
    await git(filterRepo, ["config", "filter.Has=Eq.required", "true"]);
    await git(filterRepo, ["config", "filter.procDriver.process", `"${filterScript}" proc`]);
    await git(filterRepo, ["config", "filter.procDriver.required", "true"]);
    await writeFile(
      includedConfig,
      `[filter "incDriver"]\n\tclean = "${filterScript}" inc\n\trequired = true\n`,
    );
    await git(filterRepo, ["config", "include.path", includedConfig]);

    // 等长修改使工作树文件与 index 缓存字节数一致，迫使 git status 调用 clean/process filter 比对内容。
    await writeFile(join(filterRepo, "a.txt"), "2\n");
    await writeFile(join(filterRepo, "b.txt"), "2\n");
    await writeFile(join(filterRepo, "c.txt"), "2\n");
    await writeFile(join(filterRepo, "d.txt"), "2\n");

    // 对照：裸 git status 会触发 filter 脚本。
    await rm(filterMarker, { force: true });
    await git(filterRepo, ["status", "--short"]).catch(() => "");
    expect(existsSync(filterMarker)).toBe(true);
    await rm(filterMarker, { force: true });

    const snapshot = await resolveGitSnapshot(filterRepo);
    expect(snapshot.isGitRepository).toBe(true);
    expect(snapshot.gitStatus).toBe("dirty");
    expect(snapshot.gitStatusLines).toEqual(["M a.txt", " M b.txt", " M c.txt", " M d.txt"]);
    expect(existsSync(filterMarker)).toBe(false);
  });
});
