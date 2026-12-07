import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { createGitWorktreeRepo } from "../../packages/services/src/git/managed-worktree/gitWorktreeRepo.ts";
import { createGitCommandProvider } from "../../packages/services/src/git/providers/gitCommandProvider.ts";
import { createGitEnvironmentProvider } from "../../packages/services/src/git/providers/gitEnvironmentProvider.ts";

it("only explicit initialization creates an empty root; a fork carries staged changes without committing them", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wt-init-"));
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  try {
    const src = join(dir, "repo");
    git(dir, "init", "-qb", "main", src);
    git(src, "config", "user.name", "Test");
    git(src, "config", "user.email", "test@example.invalid");
    await writeFile(join(src, "staged.txt"), "keep");
    git(src, "add", "staged.txt");
    const repo = createGitWorktreeRepo({
      commandProvider: createGitCommandProvider(),
      dataBaseDir: () => dir,
    });
    const request = { sourcePath: src, carryChanges: true };
    for (const initializeBranch of [undefined, "refs/heads/other"]) {
      assert.deepEqual(await repo.create({ ...request, initializeBranch }), {
        ok: false,
        error: { code: "unborn-head", unbornBranch: "refs/heads/main" },
      });
      assert.equal(git(src, "for-each-ref"), "");
    }
    const result = await repo.create({ ...request, initializeBranch: "refs/heads/main" });
    assert.ok(result.ok, JSON.stringify(result));
    assert.equal(git(src, "ls-tree", "HEAD"), "");
    assert.equal(git(src, "rev-list", "--count", "HEAD"), "1");
    for (const cwd of [src, result.worktree.path])
      assert.equal(git(cwd, "diff", "--cached", "--name-only"), "staged.txt");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

for (const mode of ["no identity", "repo identity", "author only", "committer only"] as const) {
  it(`empty root commit uses a non-persistent fallback: ${mode}`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "wt-ident-"));
    try {
      const base = createGitEnvironmentProvider();
      const env = base.createCommandEnv();
      for (const key of Object.keys(env)) {
        if (/^(GIT_(AUTHOR_|COMMITTER_|CONFIG)|EMAIL$)/i.test(key)) delete env[key];
      }
      const globalConfig = join(dir, "gitconfig");
      await writeFile(globalConfig, "# isolated global config\n");
      Object.assign(env, {
        HOME: dir,
        XDG_CONFIG_HOME: dir,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: globalConfig,
      });
      const user = "Developer <developer@example.invalid>";
      const fallback = "ZCode <zcode@users.invalid>";
      if (mode === "author only" || mode === "committer only") {
        const role = mode === "author only" ? "AUTHOR" : "COMMITTER";
        env[`GIT_${role}_NAME`] = "Developer";
        env[`GIT_${role}_EMAIL`] = "developer@example.invalid";
      }
      const git = (cwd: string, ...args: string[]) =>
        execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
      const src = join(dir, "repo");
      git(dir, "init", "-qb", "main", src);
      if (mode === "repo identity") {
        git(src, "config", "user.name", "Developer");
        git(src, "config", "user.email", "developer@example.invalid");
      }
      const config = join(src, ".git", "config");
      const before = await readFile(config, "utf8");
      const repo = createGitWorktreeRepo({
        commandProvider: createGitCommandProvider({
          environmentProvider: { ...base, createCommandEnv: () => ({ ...env }) },
        }),
        dataBaseDir: () => dir,
      });
      const created = await repo.create({ sourcePath: src, initializeBranch: "refs/heads/main" });
      assert.ok(created.ok, JSON.stringify(created));
      assert.equal(
        git(src, "log", "-1", "--format=%an <%ae>%n%cn <%ce>"),
        [
          mode === "repo identity" || mode === "author only" ? user : fallback,
          mode === "repo identity" || mode === "committer only" ? user : fallback,
        ].join("\n"),
      );
      assert.equal(await readFile(config, "utf8"), before);
      assert.equal(await readFile(globalConfig, "utf8"), "# isolated global config\n");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

it(
  "the same provider discovers Git after a failed probe",
  { skip: process.platform === "win32" },
  async () => {
    const previous = process.env.PATH;
    const binary = process.env.ZCODE_GIT_BINARY;
    try {
      const env = createGitEnvironmentProvider();
      process.env.PATH = "/nonexistent-zcode-test-path";
      delete process.env.ZCODE_GIT_BINARY;
      assert.deepEqual(await Promise.all([env.resolveGitBinary(), env.resolveGitVersion()]), [
        null,
        null,
      ]);
      process.env.PATH = previous;
      assert.ok(await env.resolveGitBinary());
      assert.ok(await env.resolveGitVersion());
    } finally {
      if (previous !== undefined) process.env.PATH = previous;
      else delete process.env.PATH;
      if (binary !== undefined) process.env.ZCODE_GIT_BINARY = binary;
      else delete process.env.ZCODE_GIT_BINARY;
    }
  },
);
