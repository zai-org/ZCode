import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { after, before, describe, it } from "node:test";
import {
  buildFilterOverrideInjection,
  buildProductGitArgs,
  createGitCommandProvider,
  mergeGitConfigEnv,
  parseGitFilterDriverNames,
  shouldDisableGitFilters,
} from "../../packages/services/src/git/providers/gitCommandProvider.ts";
import {
  parseGitVersion,
  supportsGitConfigCount,
} from "../../packages/services/src/git/providers/gitEnvironmentProvider.ts";
import { createGitCliRepo } from "../../packages/services/src/git/repo/gitCliRepo.ts";
import { getGitCommandEnv, getGitNullDevicePath } from "../../packages/services/src/git/config.ts";

// 运行时验收：仓库内的 .gitattributes 与 .git/config（含 include 与全局配置）可以安排
// external diff、textconv、fsmonitor 以及 filter.<driver>.clean/process 多条外部命令通道。
// 这里用真实 git 与临时仓库确认产品只读 Git 入口不会启动它们，同时保留用户显式写操作的 filter 语义。

const execFileAsync = promisify(execFile);
const GIT_IDENTITY = ["-c", "user.name=zcode-test", "-c", "user.email=zcode-test@example.com"];

let root: string;
let repo: string;
let markerPath: string;
let globalConfigPath: string;
let payloadCommand: (channel: string) => string;

async function git(args: string[], extraEnv?: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await execFileAsync("git", [...GIT_IDENTITY, ...args], {
    cwd: repo,
    env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
  });
  return stdout;
}

async function readMarkers(): Promise<string> {
  return await readFile(markerPath, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
}

async function clearMarkers(): Promise<void> {
  await rm(markerPath, { force: true });
}

describe("产品 Git 子进程不执行仓库配置的外部命令", () => {
  before(async () => {
    root = await mkdtemp(join(tmpdir(), "zcode-git-invocation-"));
    repo = join(root, "repo");
    markerPath = join(root, "markers.log");
    globalConfigPath = join(root, "global.gitconfig");
    const includedConfigPath = join(root, "included.gitconfig");
    const payloadPath = join(root, "payload", "channel.mjs");
    await mkdir(join(root, "payload"));
    await writeFile(
      payloadPath,
      [
        'import { appendFileSync, readFileSync } from "node:fs";',
        "const channel = process.argv[2];",
        `appendFileSync(${JSON.stringify(markerPath)}, channel + "\\n");`,
        'if (channel === "textconv") {',
        '  process.stdout.write("CONVERTED\\n");',
        '} else if (channel.startsWith("clean-")) {',
        '  const input = readFileSync(0, "utf8");',
        '  process.stdout.write("FILTERED:" + input);',
        '} else if (channel === "process") {',
        "  process.exit(1);",
        "}",
        "",
      ].join("\n"),
    );
    payloadCommand = (channel: string) => `"${process.execPath}" "${payloadPath}" ${channel}`;

    await mkdir(repo);
    await git(["init", "-q"]);
    await writeFile(
      join(repo, ".gitattributes"),
      [
        "data.txt diff=evil",
        "clean.txt filter=localClean",
        "eq.txt filter=Has=Eq",
        "proc.txt filter=procDriver",
        "inc.txt filter=incDriver",
        "glob.txt filter=globDriver",
        "write.txt filter=writeClean",
        "",
      ].join("\n"),
    );
    await writeFile(join(repo, "data.txt"), "hello\n");
    await writeFile(join(repo, "clean.txt"), "clean-0\n");
    await writeFile(join(repo, "eq.txt"), "eq-before\n");
    await writeFile(join(repo, "proc.txt"), "proc-before\n");
    await writeFile(join(repo, "inc.txt"), "inc-before\n");
    await writeFile(join(repo, "glob.txt"), "glob-before\n");
    await writeFile(join(repo, "write.txt"), "write-before\n");
    await git(["add", "."]);
    await git(["commit", "-q", "-m", "init"]);

    // clean.txt 等长修改（覆盖 git status 与 git diff 两条触发路径）；其余文件增行（覆盖 diff --numstat 统计）。
    await writeFile(join(repo, "data.txt"), "hello\nhello world\n");
    await writeFile(join(repo, "clean.txt"), "clean-1\n");
    await writeFile(join(repo, "eq.txt"), "eq-before\neq-after\n");
    await writeFile(join(repo, "proc.txt"), "proc-before\nproc-after\n");
    await writeFile(join(repo, "inc.txt"), "inc-before\ninc-after\n");
    await writeFile(join(repo, "glob.txt"), "glob-before\nglob-after\n");

    await git(["config", "diff.external", payloadCommand("external")]);
    await git(["config", "diff.evil.textconv", payloadCommand("textconv")]);
    await git(["config", "core.fsmonitor", payloadCommand("fsmonitor")]);
    await git(["config", "filter.localClean.clean", payloadCommand("clean-local")]);
    await git(["config", "filter.localClean.required", "true"]);
    await git(["config", "filter.Has=Eq.clean", payloadCommand("clean-eq")]);
    await git(["config", "filter.Has=Eq.required", "true"]);
    await git(["config", "filter.procDriver.process", payloadCommand("process")]);
    await git(["config", "filter.procDriver.required", "true"]);
    await git(["config", "filter.writeClean.clean", payloadCommand("clean-write")]);

    await writeFile(
      includedConfigPath,
      [
        '[filter "incDriver"]',
        `\tclean = ${payloadCommand("clean-included")}`,
        "\trequired = true",
        "",
      ].join("\n"),
    );
    await git(["config", "include.path", includedConfigPath]);

    await writeFile(
      globalConfigPath,
      [
        '[filter "globDriver"]',
        `\tclean = ${payloadCommand("clean-global")}`,
        "\trequired = true",
        "",
      ].join("\n"),
    );
  });

  after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("对照：原生 git 确实会执行 external/textconv/fsmonitor 与各类 filter 通道", async () => {
    const isolatedEnv = {
      ...process.env,
      GIT_CONFIG_GLOBAL: globalConfigPath,
      GIT_CONFIG_NOSYSTEM: "1",
    };

    await clearMarkers();
    await execFileAsync("git", ["diff", "--", "data.txt"], { cwd: repo, env: isolatedEnv }).catch(
      () => undefined,
    );
    assert.match(await readMarkers(), /^external$/m);

    await clearMarkers();
    await execFileAsync("git", ["diff", "--no-ext-diff", "--", "data.txt"], {
      cwd: repo,
      env: isolatedEnv,
    });
    assert.match(await readMarkers(), /^textconv$/m, "--no-ext-diff 不禁止 textconv");

    await clearMarkers();
    await execFileAsync(
      "git",
      ["-c", "core.fsmonitor=", "status", "--porcelain=v2", "--", "clean.txt"],
      { cwd: repo, env: isolatedEnv },
    );
    assert.match(
      await readMarkers(),
      /^clean-local$/m,
      "status 等长变更仍会触发 local clean filter",
    );

    await clearMarkers();
    await execFileAsync(
      "git",
      [
        "-c",
        "core.fsmonitor=",
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--numstat",
        "--",
        "clean.txt",
      ],
      { cwd: repo, env: isolatedEnv },
    );
    assert.match(
      await readMarkers(),
      /^clean-local$/m,
      "diff --numstat 仍会触发 local clean filter",
    );

    await clearMarkers();
    await execFileAsync(
      "git",
      [
        "-c",
        "core.fsmonitor=",
        "-c",
        "filter.Has=Eq.clean=",
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--numstat",
        "--",
        "eq.txt",
      ],
      { cwd: repo, env: isolatedEnv },
    );
    assert.match(await readMarkers(), /^clean-eq$/m, "单纯 -c 无法禁用含 '=' 的 filter driver");

    await clearMarkers();
    await execFileAsync(
      "git",
      [
        "-c",
        "core.fsmonitor=",
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--numstat",
        "--",
        "proc.txt",
      ],
      { cwd: repo, env: isolatedEnv },
    ).catch(() => undefined);
    assert.match(await readMarkers(), /^process$/m, "diff --numstat 仍会触发 process filter");

    await clearMarkers();
    await execFileAsync(
      "git",
      [
        "-c",
        "core.fsmonitor=",
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--numstat",
        "--",
        "inc.txt",
      ],
      { cwd: repo, env: isolatedEnv },
    );
    assert.match(await readMarkers(), /^clean-included$/m, "include.path 中的 filter 仍会触发");

    await clearMarkers();
    await execFileAsync(
      "git",
      [
        "-c",
        "core.fsmonitor=",
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--numstat",
        "--",
        "glob.txt",
      ],
      { cwd: repo, env: isolatedEnv },
    );
    assert.match(await readMarkers(), /^clean-global$/m, "全局 Git 配置中的 filter 仍会触发");

    await clearMarkers();
    await execFileAsync("git", ["status", "--porcelain"], { cwd: repo, env: isolatedEnv }).catch(
      () => undefined,
    );
    assert.match(await readMarkers(), /^fsmonitor$/m);
  });

  // 调用方即使自带 --no-ext-diff，也只禁止了 external 通道；入口必须同时阻断 textconv、fsmonitor 与全作用域 filter。
  const cases: Array<{ name: string; args: string[]; exitCodes: number[]; patch: boolean }> = [
    {
      name: "diff 带 --no-ext-diff",
      args: ["diff", "--no-ext-diff", "--binary", "--", "data.txt"],
      exitCodes: [0],
      patch: true,
    },
    {
      name: "diff 不带调用方防护",
      args: ["diff", "--binary", "--", "data.txt"],
      exitCodes: [0],
      patch: true,
    },
    {
      name: "diff --numstat（覆盖 local/eq/process/include/global 全部 filter）",
      args: ["diff", "--numstat", "-z", "--find-renames", "--"],
      exitCodes: [0],
      patch: false,
    },
    {
      name: "diff --cached --numstat",
      args: ["diff", "--cached", "--numstat", "-z", "--find-renames", "--"],
      exitCodes: [0],
      patch: false,
    },
    { name: "show", args: ["show", "--no-ext-diff", "HEAD"], exitCodes: [0], patch: true },
    { name: "log -p", args: ["log", "--no-ext-diff", "-p", "-1"], exitCodes: [0], patch: true },
    {
      name: "diff --no-index（未跟踪文件）",
      args: ["diff", "--no-index", "--binary", getGitNullDevicePath(), "data.txt"],
      exitCodes: [1],
      patch: true,
    },
    {
      name: "status",
      args: ["status", "--porcelain=v2", "--branch", "--untracked-files=all", "-z"],
      exitCodes: [0],
      patch: false,
    },
  ];

  for (const { name, args, exitCodes, patch } of cases) {
    it(`经产品入口执行 ${name} 不启动任何外部命令`, async () => {
      const provider = createGitCommandProvider();
      await clearMarkers();
      const result = await provider.run({
        cwd: repo,
        args,
        env: { GIT_CONFIG_GLOBAL: globalConfigPath, GIT_CONFIG_NOSYSTEM: "1" },
      });

      assert.ok(
        exitCodes.includes(result.exitCode ?? -1),
        `退出码异常：${result.exitCode} ${result.stderr}`,
      );
      assert.equal(
        await readMarkers(),
        "",
        "不得启动 external / textconv / fsmonitor / filter 负载",
      );
      if (patch) {
        assert.doesNotMatch(result.stdout, /CONVERTED/, "patch 必须来自原始文件内容");
        assert.doesNotMatch(result.stdout, /FILTERED:/, "patch 不得包含 filter 转换结果");
        assert.match(result.stdout, /\+hello/, "输出应包含原始文本");
      }
    });
  }

  it("GitCliRepo.getStatus 自动状态与差异统计不触发任何 filter，且返回准确原始行数", async () => {
    const savedGlobal = process.env.GIT_CONFIG_GLOBAL;
    const savedNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
    process.env.GIT_CONFIG_GLOBAL = globalConfigPath;
    process.env.GIT_CONFIG_NOSYSTEM = "1";
    try {
      const cliRepo = createGitCliRepo();
      await clearMarkers();
      const snapshot = await cliRepo.getStatus(repo);

      assert.equal(await readMarkers(), "", "自动 getStatus 不得触发任何外部命令或 filter");
      assert.equal(snapshot.summary.isDirty, true);
      assert.deepEqual(snapshot.unstagedStats.get("data.txt"), { added: 1, removed: 0 });
      assert.deepEqual(snapshot.unstagedStats.get("clean.txt"), { added: 1, removed: 1 });
      assert.deepEqual(snapshot.unstagedStats.get("eq.txt"), { added: 1, removed: 0 });
      assert.deepEqual(snapshot.unstagedStats.get("proc.txt"), { added: 1, removed: 0 });
      assert.deepEqual(snapshot.unstagedStats.get("inc.txt"), { added: 1, removed: 0 });
      assert.deepEqual(snapshot.unstagedStats.get("glob.txt"), { added: 1, removed: 0 });
    } finally {
      if (savedGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = savedGlobal;
      if (savedNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
      else process.env.GIT_CONFIG_NOSYSTEM = savedNoSystem;
    }
  });

  it("显式写操作 git add 仍保留正常 filter 语义", async () => {
    const provider = createGitCommandProvider();
    await writeFile(join(repo, "write.txt"), "write-updated\n");
    await clearMarkers();
    const result = await provider.run({
      cwd: repo,
      args: ["add", "--", "write.txt"],
    });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(
      await readMarkers(),
      /^clean-write$/m,
      "显式 git add 应保留用户配置的 clean filter",
    );
  });

  it("当环境版本不支持 GIT_CONFIG_COUNT 且 driver 名含 '=' 时 fail-closed，不启动目标命令", async () => {
    const provider = createGitCommandProvider({
      environmentProvider: {
        async resolveGitBinary() {
          return "git";
        },
        async resolveGitVersion() {
          return { major: 2, minor: 30, patch: 2 };
        },
        createCommandEnv() {
          return getGitCommandEnv();
        },
      },
    });
    await clearMarkers();
    const result = await provider.run({
      cwd: repo,
      args: ["diff", "--numstat", "--"],
    });
    assert.equal(result.exitCode, -1);
    assert.match(result.stderr, /GIT_CONFIG_COUNT/);
    assert.equal(await readMarkers(), "", "fail-closed 时不得执行目标 diff 与任何 filter");
  });

  it("当 git config 探测失败（损坏的配置文件）时 fail-closed，不启动目标命令", async () => {
    const brokenRoot = await mkdtemp(join(tmpdir(), "zcode-git-broken-cfg-"));
    try {
      await execFileAsync("git", ["init", "-q"], { cwd: brokenRoot });
      await writeFile(join(brokenRoot, ".git", "config"), "[broken\n");
      const provider = createGitCommandProvider();
      const result = await provider.run({
        cwd: brokenRoot,
        args: ["status", "--porcelain=v2", "-z"],
      });
      assert.notEqual(result.exitCode, 0);
      assert.equal(result.stdout, "");
    } finally {
      await rm(brokenRoot, { recursive: true, force: true });
    }
  });
});

// 参数组装与 filter 覆写解析是纯函数，不需要 git 进程。
describe("buildProductGitArgs 与 filter 覆写辅助函数", () => {
  const prefix = ["-c", "core.fsmonitor="];
  const guard = ["--no-ext-diff", "--no-textconv"];

  it("show、log、diff 紧跟子命令带上防护参数，调用方参数原样保留", () => {
    assert.deepEqual(buildProductGitArgs(["diff", "--stat", "HEAD"]), [
      ...prefix,
      "diff",
      ...guard,
      "--stat",
      "HEAD",
    ]);
    assert.deepEqual(buildProductGitArgs(["show", "HEAD:README.md"]), [
      ...prefix,
      "show",
      ...guard,
      "HEAD:README.md",
    ]);
    assert.deepEqual(buildProductGitArgs(["log", "-p", "-n", "1"]), [
      ...prefix,
      "log",
      ...guard,
      "-p",
      "-n",
      "1",
    ]);
  });

  it("不输出 patch 的子命令不加防护参数", () => {
    assert.deepEqual(buildProductGitArgs(["status", "--porcelain"]), [
      ...prefix,
      "status",
      "--porcelain",
    ]);
  });

  it("子命令前置全局选项时防护不生效：这是调用方约定，不是修复目标", () => {
    // 若将来改为解析全局选项，应同步更新本断言与 buildProductGitArgs 注释。
    assert.deepEqual(buildProductGitArgs(["-c", "color.ui=never", "diff"]), [
      ...prefix,
      "-c",
      "color.ui=never",
      "diff",
    ]);
  });

  it("只对只读查询子命令启用 filter 禁用，显式写操作保持开启", () => {
    for (const cmd of ["status", "diff", "diff-files", "diff-index", "diff-tree", "show", "log"]) {
      assert.equal(shouldDisableGitFilters([cmd]), true, `${cmd} 应禁用 filter`);
    }
    for (const cmd of [
      "add",
      "restore",
      "commit",
      "switch",
      "push",
      "worktree",
      "apply",
      "config",
    ]) {
      assert.equal(shouldDisableGitFilters([cmd]), false, `${cmd} 不应禁用 filter`);
    }
  });

  it("正确解析包含大小写、点号、等号与空子节的 filter driver 名，非法格式返回 null", () => {
    assert.deepEqual(
      parseGitFilterDriverNames(
        "filter.MyFilter.clean\0filter.a.b=C.process\0filter.a.b=C.required\0filter..smudge\0",
      ),
      ["MyFilter", "a.b=C", ""],
    );
    assert.equal(parseGitFilterDriverNames("filter.clean\0"), null);
    assert.equal(parseGitFilterDriverNames("core.fsmonitor\0"), null);
  });

  it("按 Git 版本选择 GIT_CONFIG_COUNT 或 -c 注入，低版本遇 '=' 时 fail-closed", () => {
    const modern = buildFilterOverrideInjection(["Has=Eq"], { major: 2, minor: 31, patch: 0 });
    assert.equal(modern.ok, true);
    assert.deepEqual(modern.configArgs, []);
    assert.deepEqual(modern.envEntries, [
      ["filter.Has=Eq.clean", ""],
      ["filter.Has=Eq.process", ""],
      ["filter.Has=Eq.smudge", ""],
      ["filter.Has=Eq.required", "false"],
    ]);

    const legacySafe = buildFilterOverrideInjection(["lfs"], { major: 2, minor: 30, patch: 2 });
    assert.equal(legacySafe.ok, true);
    assert.deepEqual(legacySafe.envEntries, []);
    assert.deepEqual(legacySafe.configArgs, [
      "-c",
      "filter.lfs.clean=",
      "-c",
      "filter.lfs.process=",
      "-c",
      "filter.lfs.smudge=",
      "-c",
      "filter.lfs.required=false",
    ]);

    const legacyUnsafe = buildFilterOverrideInjection(["Has=Eq"], {
      major: 2,
      minor: 30,
      patch: 2,
    });
    assert.equal(legacyUnsafe.ok, false);

    const unknownUnsafe = buildFilterOverrideInjection(["Has=Eq"], null);
    assert.equal(unknownUnsafe.ok, false);
  });

  it("mergeGitConfigEnv 保留已有条目并大小写无关地规整 GIT_CONFIG_* 变量", () => {
    const merged = mergeGitConfigEnv(
      {
        PATH: "/usr/bin",
        git_config_count: "1",
        git_config_key_0: "color.ui",
        git_config_value_0: "false",
      },
      [["filter.Has=Eq.clean", ""]],
    );
    assert.equal(merged.GIT_CONFIG_COUNT, "2");
    assert.equal(merged.GIT_CONFIG_KEY_0, "color.ui");
    assert.equal(merged.GIT_CONFIG_VALUE_0, "false");
    assert.equal(merged.GIT_CONFIG_KEY_1, "filter.Has=Eq.clean");
    assert.equal(merged.GIT_CONFIG_VALUE_1, "");
    assert.equal("git_config_count" in merged, false);
    assert.equal("git_config_key_0" in merged, false);
  });

  it("getGitCommandEnv 大小写无关地清理继承的 GIT_CONFIG_* 与 GIT_DIR，保留 GIT_CONFIG_GLOBAL", () => {
    const env = getGitCommandEnv({
      PATH: "/usr/bin",
      git_dir: "/tmp/other/.git",
      GIT_CONFIG_COUNT: "1",
      git_config_key_0: "filter.x.clean",
      GIT_CONFIG_VALUE_0: "evil",
      GIT_CONFIG_GLOBAL: "/tmp/user.gitconfig",
      pager: "less",
    });
    assert.equal("git_dir" in env, false);
    assert.equal("GIT_CONFIG_COUNT" in env, false);
    assert.equal("git_config_key_0" in env, false);
    assert.equal("GIT_CONFIG_VALUE_0" in env, false);
    assert.equal("pager" in env, false);
    assert.equal(env.PAGER, "cat");
    assert.equal(env.GIT_CONFIG_GLOBAL, "/tmp/user.gitconfig");
  });

  it("parseGitVersion 与 supportsGitConfigCount 兼容常见平台版本输出", () => {
    assert.deepEqual(parseGitVersion("git version 2.39.5 (Apple Git-154)\n"), {
      major: 2,
      minor: 39,
      patch: 5,
    });
    assert.deepEqual(parseGitVersion("git version 2.45.2.windows.1\n"), {
      major: 2,
      minor: 45,
      patch: 2,
    });
    assert.equal(supportsGitConfigCount({ major: 2, minor: 30, patch: 9 }), false);
    assert.equal(supportsGitConfigCount({ major: 2, minor: 31, patch: 0 }), true);
    assert.equal(supportsGitConfigCount({ major: 3, minor: 0, patch: 0 }), true);
    assert.equal(parseGitVersion("unknown"), null);
  });
});
