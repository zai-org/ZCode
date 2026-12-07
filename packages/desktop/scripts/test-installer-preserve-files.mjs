import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { resolve, join, dirname } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const scriptDir = dirname(fileURLToPath(import.meta.url));
const desktopDir = resolve(scriptDir, "..");
const workspaceDir = resolve(desktopDir, "../..");
const fixturePath = resolve(desktopDir, "test/fixtures/installer-preserve-files.nsi");
const installerNshPath = resolve(desktopDir, "build/installer.nsh");
const appBuilderLibDir = dirname(require.resolve("app-builder-lib/package.json"));
const { getBinFromUrl } = require(resolve(appBuilderLibDir, "out/binDownload.js"));
const { NsisScriptGenerator } = require(
  resolve(appBuilderLibDir, "out/targets/nsis/nsisScriptGenerator.js"),
);

const NSIS_CHECKSUM =
  "VKMiizYdmNdJOWpRGz4trl4lD++BvYP2irAXpMilheUP0pc93iKlWAoP843Vlraj8YG19CVn0j+dCo/hURz9+Q==";
const NSIS_RESOURCES_CHECKSUM =
  "Dqd6g+2buwwvoG1Vyf6BHR1b+25QMmPcwZx40atOT57gH27rkjOei1L0JTldxZu4NFoEmW4kJgZ3DlSWVON3+Q==";

async function verifyStandaloneUninstall({ makensisPath, nsisDir, nsisResourcesDir, tempRoot }) {
  const fixture = resolve(desktopDir, "test/fixtures/installer-standalone-uninstall.nsi");
  const generator = join(tempRoot, "write-uninstaller.exe");
  const uninstaller = join(tempRoot, "standalone uninstall.exe");
  const log = join(tempRoot, "standalone-uninstall.log");
  const updatedFlagInclude = join(tempRoot, "updated-flag.nsh");
  const script = new NsisScriptGenerator();
  // 真宏会写 $R9；用独立变量模拟 --updated 会掩盖卸载器对寄存器的错误依赖。
  script.flags(["updated"]);
  writeFileSync(updatedFlagInclude, script.build(), "utf8");
  execFileSync(
    makensisPath,
    [
      "/V2",
      "/WX",
      "/INPUTCHARSET",
      "UTF8",
      "/DBUILD_UNINSTALLER",
      `/DNSIS_INCLUDE_DIR=${resolve(nsisDir, "Include")}`,
      `/DELECTRON_BUILDER_NSIS_INCLUDE_DIR=${resolve(appBuilderLibDir, "templates/nsis/include")}`,
      `/DNSIS_PLUGIN_DIR=${resolve(nsisResourcesDir, "plugins/x86-unicode")}`,
      `/DNSIS_UPDATED_FLAG_INCLUDE=${updatedFlagInclude}`,
      `/DZCODE_INSTALLER_NSH=${installerNshPath}`,
      `/DZCODE_UNINSTALLER_LOG_PATH=${log}`,
      `/DOUTPUT_FILE=${generator}`,
      `/DUNINSTALLER_OUTPUT=${uninstaller}`,
      fixture,
    ],
    { cwd: workspaceDir, encoding: "utf8" },
  );
  execFileSync(generator, ["/S"], { timeout: 15_000 });

  const manifest = ".zcode-install-manifest";
  const owned = ["fixture.exe", "app\\already-gone.txt", "app\\owned.txt"];
  const userBytes = Buffer.from([0, 193, 255, 125]);
  const sibling = join(tempRoot, "outside-install.txt");
  writeFileSync(sibling, userBytes);

  function seed(name, entries, { keepUsers = true } = {}) {
    const dir = join(tempRoot, name);
    mkdirSync(join(dir, "app"), { recursive: true });
    mkdirSync(join(dir, "resources"));
    for (const entry of [
      "fixture.exe",
      "app/owned.txt",
      "uninstallerIcon.ico",
      "resources/elevate.exe",
    ]) {
      writeFileSync(join(dir, entry), "fixture");
    }
    copyFileSync(uninstaller, join(dir, "uninstaller.exe"));
    if (keepUsers) {
      mkdirSync(join(dir, "user-empty"));
      for (const entry of ["user.txt", "app/project.txt"]) {
        writeFileSync(join(dir, entry), userBytes);
      }
    }
    if (entries !== null) writeFileSync(join(dir, manifest), `${entries.join("\r\n")}\r\n`);
    return dir;
  }

  function run(dir, status = 0, flags = []) {
    const result = spawnSync(uninstaller, ["/S", ...flags, `_?=${dir}`], {
      // NSIS 要求最后的 _?= 参数不加引号，即使目录含空格；只给程序路径加引号。
      argv0: `"${uninstaller}"`,
      windowsVerbatimArguments: true,
      timeout: 15_000,
      encoding: "utf8",
    });
    if (result.error) throw result.error;
    const diagnostics = existsSync(log) ? readFileSync(log, "utf8").trim() : "no uninstall log";
    assert.equal(result.status, status, `${dir}: unexpected uninstall exit code\n${diagnostics}`);
  }

  function assertUserFiles(dir) {
    for (const path of [join(dir, "user.txt"), join(dir, "app/project.txt"), sibling]) {
      assert.ok(existsSync(path), `${path}: non-install file was deleted`);
      assert.deepEqual(readFileSync(path), userBytes);
    }
    assert.ok(existsSync(join(dir, "user-empty")), "unowned empty directory was removed");
  }

  const keep = seed("standalone-keep", [...owned, "app\\示例-é.txt"]);
  writeFileSync(join(keep, "app/示例-é.txt"), "owned Unicode file");
  run(keep);
  assert.equal(existsSync(join(keep, "app/示例-é.txt")), false, "Unicode file was not removed");
  assertUserFiles(keep);
  for (const entry of [
    "fixture.exe",
    "app/owned.txt",
    manifest,
    "uninstaller.exe",
    "uninstallerIcon.ico",
    "resources",
  ]) {
    assert.equal(
      existsSync(join(keep, entry)),
      false,
      `${entry}: owned file or empty parent remains`,
    );
  }

  async function runInstalled(dir, marker, status = 0) {
    const logOffset = readFileSync(log).length;
    const result = spawnSync(join(dir, "uninstaller.exe"), ["/S"], { timeout: 15_000 });
    if (result.error) throw result.error;
    // NSIS 启动临时清理进程时，入口可能先返回 0；同步返回预期失败码也不能跳过日志断言。
    assert.ok(
      result.status === 0 || result.status === status,
      `${dir}: unexpected launcher status ${result.status}`,
    );
    const deadline = Date.now() + 15_000;
    while (!readFileSync(log).subarray(logOffset).toString("utf8").includes(marker)) {
      assert.ok(Date.now() < deadline, `${dir}: cleanup process did not report ${marker}`);
      await setTimeout(50);
    }
  }

  const direct = seed("standalone installed path", owned);
  await runInstalled(direct, "cleanup-completed");
  assertUserFiles(direct);
  assert.equal(existsSync(join(direct, "uninstaller.exe")), false);
  const directMissing = seed("standalone installed missing manifest", null);
  const missingMarker = "cleanup-failed reason=manifest-missing";
  const missingOwnedFiles = [
    "fixture.exe",
    "app/owned.txt",
    "uninstaller.exe",
    "uninstallerIcon.ico",
    "resources/elevate.exe",
  ];
  const originalOwnedBytes = missingOwnedFiles.map((entry) =>
    readFileSync(join(directMissing, entry)),
  );
  await runInstalled(directMissing, missingMarker, 2);
  const missingLogOffset = readFileSync(log).length;
  run(directMissing, 2);
  const missingDiagnostics = readFileSync(log).subarray(missingLogOffset).toString("utf8");
  assert.ok(missingDiagnostics.includes(missingMarker), missingDiagnostics);
  assert.doesNotMatch(missingDiagnostics, /cleanup-file|cleanup-completed/);
  assertUserFiles(directMissing);
  for (const [index, entry] of missingOwnedFiles.entries()) {
    assert.deepEqual(readFileSync(join(directMissing, entry)), originalOwnedBytes[index], entry);
  }

  const empty = seed("standalone-empty", owned, { keepUsers: false });
  run(empty);
  assert.equal(existsSync(empty), false, "owned-only install directory remains");

  for (const [name, entries] of [
    ["invalid", [...owned, "..\\outside-install.txt"]],
    ["wildcard", [...owned, "app\\*.txt"]],
    ["unterminated", owned],
  ]) {
    const dir = seed(`standalone-${name}`, entries);
    if (name === "unterminated") writeFileSync(join(dir, manifest), owned.join("\r\n"));
    run(dir, 2);
    assertUserFiles(dir);
    assert.ok(
      existsSync(join(dir, "fixture.exe")),
      `${name}: mutation preceded manifest validation`,
    );
    assert.ok(existsSync(join(dir, "uninstaller.exe")), `${name}: retry entry lost`);
  }

  const linked = seed("standalone-linked", [...owned, "linked\\canary.txt"]);
  const linkTarget = join(tempRoot, "junction-target");
  mkdirSync(linkTarget);
  writeFileSync(join(linkTarget, "canary.txt"), userBytes);
  const junction = join(linked, "linked");
  symlinkSync(linkTarget, junction, "junction");
  try {
    for (const flags of [[], ["--updated"]]) {
      const logOffset = readFileSync(log).length;
      run(linked, 2, flags);
      assertUserFiles(linked);
      assert.deepEqual(readFileSync(join(linkTarget, "canary.txt")), userBytes);
      assert.equal(readFileSync(join(linked, "fixture.exe"), "utf8"), "fixture");
      if (flags.length > 0) {
        const diagnostics = readFileSync(log).subarray(logOffset).toString("utf8");
        assert.match(diagnostics, /cleanup-failed reason=invalid-manifest/);
        assert.doesNotMatch(diagnostics, /cleanup-file|cleanup-completed/);
      }
    }
  } finally {
    if (existsSync(junction)) unlinkSync(junction);
  }

  const locked = seed("standalone-locked", ["fixture.exe", "locked.txt", "app\\owned.txt"]);
  writeFileSync(join(locked, "locked.txt"), "locked payload");
  run(locked, 2, ["--lock-fixture"]);
  assertUserFiles(locked);
  assert.ok(existsSync(join(locked, "app/owned.txt")), "deletion continued after the locked file");
  assert.ok(existsSync(join(locked, manifest)), "cleanup cannot be retried without the manifest");
  assert.ok(
    existsSync(join(locked, "uninstaller.exe")),
    "cleanup cannot be retried without the uninstaller",
  );
  assert.match(readFileSync(log, "utf8"), /cleanup-failed reason=delete-failed path=locked.txt/);
  run(locked);
  assertUserFiles(locked);
  assert.equal(existsSync(join(locked, "locked.txt")), false);

  const lockedUninstaller = seed("standalone-locked-uninstaller", owned);
  const savedManifest = readFileSync(join(lockedUninstaller, manifest));
  run(lockedUninstaller, 2, ["--lock-uninstaller"]);
  assertUserFiles(lockedUninstaller);
  assert.deepEqual(readFileSync(join(lockedUninstaller, manifest)), savedManifest);
  assert.ok(existsSync(join(lockedUninstaller, "uninstaller.exe")));
  run(lockedUninstaller);
  assertUserFiles(lockedUninstaller);
  assert.equal(existsSync(join(lockedUninstaller, "uninstaller.exe")), false);

  for (const [name, entries] of [
    ["traversal", [owned[0], "..\\outside-install.txt", ...owned.slice(1)]],
    ["wildcard", [...owned, "app\\*.txt"]],
    ["absolute", [...owned, sibling]],
    ["lf-only", owned],
    ["missing-executable", owned.slice(1)],
  ]) {
    const dir = seed(`update-${name}`, entries);
    if (name === "lf-only") writeFileSync(join(dir, manifest), `${owned.join("\n")}\n`);
    const logOffset = readFileSync(log).length;
    run(dir, 2, ["--updated"]);
    assertUserFiles(dir);
    assert.equal(readFileSync(join(dir, "fixture.exe"), "utf8"), "fixture");
    assert.equal(readFileSync(join(dir, "app/owned.txt"), "utf8"), "fixture");
    const diagnostics = readFileSync(log).subarray(logOffset).toString("utf8");
    assert.match(diagnostics, /cleanup-failed reason=invalid-manifest/);
    assert.doesNotMatch(diagnostics, /cleanup-file|cleanup-completed/);
  }

  const update = seed(
    "standalone-update",
    owned.filter((entry) => !entry.endsWith("gone.txt")),
    { keepUsers: false },
  );
  const readOnlyOwnedFile = join(update, "app/owned.txt");
  chmodSync(readOnlyOwnedFile, 0o444);
  try {
    run(update, 0, ["--updated"]);
    assert.equal(
      existsSync(readOnlyOwnedFile),
      false,
      "update did not remove a read-only owned file",
    );
  } finally {
    if (existsSync(readOnlyOwnedFile)) chmodSync(readOnlyOwnedFile, 0o666);
  }
  for (const entry of ["app", manifest, "uninstaller.exe"]) {
    assert.ok(
      existsSync(join(update, entry)),
      `update changed existing preservation behavior for ${entry}`,
    );
  }
  assert.equal(existsSync(join(update, "fixture.exe")), false);
  return { updateUninstaller: uninstaller, updateUninstallerLog: log };
}

if (process.platform !== "win32") {
  process.stdout.write("[installer-preserve-files] skipped: Windows only\n");
} else {
  const [nsisDir, nsisResourcesDir] = await Promise.all([
    getBinFromUrl("nsis-3.0.4.1", "nsis-3.0.4.1.7z", NSIS_CHECKSUM),
    getBinFromUrl("nsis-resources-3.4.1", "nsis-resources-3.4.1.7z", NSIS_RESOURCES_CHECKSUM),
  ]);
  const tempRoot = mkdtempSync(join(tmpdir(), "zcode-preserve-files-"));
  try {
    const makensisPath = resolve(nsisDir, "makensis.exe");
    const { updateUninstaller, updateUninstallerLog } = await verifyStandaloneUninstall({
      makensisPath,
      nsisDir,
      nsisResourcesDir,
      tempRoot,
    });
    const uninstallerOutput = join(tempRoot, "uninstaller.exe");
    execFileSync(
      makensisPath,
      [
        "/V2",
        "/INPUTCHARSET",
        "UTF8",
        "/WX",
        "/DBUILD_UNINSTALLER",
        `/DNSIS_INCLUDE_DIR=${resolve(nsisDir, "Include")}`,
        `/DELECTRON_BUILDER_NSIS_INCLUDE_DIR=${resolve(appBuilderLibDir, "templates/nsis/include")}`,
        `/DNSIS_PLUGIN_DIR=${resolve(nsisResourcesDir, "plugins/x86-unicode")}`,
        `/DZCODE_INSTALLER_NSH=${installerNshPath}`,
        `/DZCODE_INSTALLER_PROCESS_HELPER=${resolve(desktopDir, `bundled-tools/win32-${process.arch}/runtime-host/zcode-installer-process-helper.exe`)}`,
        // 夹具只校验文件字节，不执行该载荷；避免 32 位 NSIS 将 System32 重定向到 SysWOW64。
        `/DFIXTURE_EXE=${fixturePath}`,
        `/DOUTPUT_FILE=${uninstallerOutput}`,
        fixturePath,
      ],
      { cwd: workspaceDir, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] },
    );
    const legacySelfUninstaller = join(tempRoot, "legacy-self-uninstaller.exe");
    execFileSync(
      makensisPath,
      [
        "/V2",
        "/INPUTCHARSET",
        "UTF8",
        "/WX",
        `/DOUTPUT_FILE=${legacySelfUninstaller}`,
        resolve(desktopDir, "test/fixtures/legacy-self-manifest-uninstaller.nsi"),
      ],
      { cwd: workspaceDir, encoding: "utf8" },
    );
    for (const [scenario, omitManifest] of [
      ["manifest", false],
      ["legacy", true],
      ["self-manifest", false],
    ]) {
      const outputPath = join(tempRoot, `${scenario}.exe`);
      const installDir = join(tempRoot, scenario);
      const compileArgs = [
        "/V2",
        "/INPUTCHARSET",
        "UTF8",
        `/DNSIS_INCLUDE_DIR=${resolve(nsisDir, "Include")}`,
        `/DELECTRON_BUILDER_NSIS_INCLUDE_DIR=${resolve(appBuilderLibDir, "templates/nsis/include")}`,
        `/DNSIS_PLUGIN_DIR=${resolve(nsisResourcesDir, "plugins/x86-unicode")}`,
        `/DZCODE_INSTALLER_NSH=${installerNshPath}`,
        `/DZCODE_INSTALLER_PROCESS_HELPER=${resolve(desktopDir, `bundled-tools/win32-${process.arch}/runtime-host/zcode-installer-process-helper.exe`)}`,
        `/DFIXTURE_EXE=${fixturePath}`,
        "/DBUILD_UNINSTALLER",
        `/DOUTPUT_FILE=${outputPath}`,
        fixturePath,
      ];
      if (omitManifest) compileArgs.splice(-1, 0, "/DOMIT_MANIFEST");
      if (scenario === "self-manifest") compileArgs.splice(-1, 0, "/DSELF_MANIFEST");
      execFileSync(makensisPath, compileArgs, {
        cwd: workspaceDir,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      execFileSync(outputPath, ["/S", `/D=${installDir}`], { encoding: "utf-8" });
      const ownedFileExists = existsSync(join(installDir, "owned-by-zcode.txt"));
      if (omitManifest !== ownedFileExists) {
        throw new Error(`${scenario}: ownership fallback mismatch`);
      }
      if (!existsSync(join(installDir, "user-data.txt"))) {
        throw new Error(`${scenario}: unrelated file was removed`);
      }
      if (readFileSync(join(installDir, "ZCode.exe")).length === 0) {
        throw new Error(`${scenario}: application payload was not installed`);
      }
    }
    const failureOutputPath = join(tempRoot, "failure.exe");
    const failureInstallDir = join(tempRoot, "failure");
    const failureLogPath = join(tempRoot, "failure-uninstaller.log");
    const failureCompileArgs = [
      "/V2",
      "/INPUTCHARSET",
      "UTF8",
      "/WX",
      "/DBUILD_UNINSTALLER",
      `/DNSIS_INCLUDE_DIR=${resolve(nsisDir, "Include")}`,
      `/DELECTRON_BUILDER_NSIS_INCLUDE_DIR=${resolve(appBuilderLibDir, "templates/nsis/include")}`,
      `/DNSIS_PLUGIN_DIR=${resolve(nsisResourcesDir, "plugins/x86-unicode")}`,
      `/DZCODE_INSTALLER_NSH=${installerNshPath}`,
      `/DZCODE_INSTALLER_PROCESS_HELPER=${resolve(desktopDir, `bundled-tools/win32-${process.arch}/runtime-host/zcode-installer-process-helper.exe`)}`,
      `/DFIXTURE_EXE=${fixturePath}`,
      `/DOUTPUT_FILE=${failureOutputPath}`,
      `/DZCODE_UNINSTALLER_LOG_PATH=${failureLogPath}`,
      "/DFAIL_DELETE",
      fixturePath,
    ];
    execFileSync(makensisPath, failureCompileArgs, {
      cwd: workspaceDir,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    let failureExitCode = 0;
    try {
      execFileSync(failureOutputPath, ["/S", `/D=${failureInstallDir}`], {
        encoding: "utf-8",
      });
    } catch (error) {
      failureExitCode = error.status ?? 0;
    }
    if (failureExitCode === 0) {
      throw new Error("manifest cleanup failure unexpectedly returned success");
    }
    const failureLog = readFileSync(failureLogPath, "utf8");
    for (const marker of [
      "cleanup-started",
      "cleanup-failed reason=delete-failed path=owned-by-zcode.txt win32-error=",
    ]) {
      if (!failureLog.includes(marker)) {
        throw new Error(`uninstaller log is missing ${marker}: ${failureLog}`);
      }
    }
    if (!/\[pid=[1-9]\d*\]/.test(failureLog)) {
      throw new Error(`uninstaller log is missing a positive PID: ${failureLog}`);
    }

    if (existsSync(join(failureInstallDir, "ZCode.exe"))) {
      throw new Error("old cleanup fixture did not reproduce the deleted application");
    }
    // 真正运行旧清理进程，分别验证完整恢复、可选备份失败和成功后的新载荷写入。
    for (const scenario of [
      "self-manifest-unterminated",
      "recovery",
      "backup-failure",
      "backup-and-uninstall-failure",
      "restore-failure",
      "backup-delete-failure",
      "backup-delete-success",
      "self-manifest-recovery",
      "self-manifest-success",
    ]) {
      const malformed = scenario === "self-manifest-unterminated";
      const installSucceeds = [
        "backup-failure",
        "backup-delete-success",
        "self-manifest-success",
      ].includes(scenario);
      const backupFails =
        malformed || scenario === "backup-failure" || scenario === "backup-and-uninstall-failure";
      const deleteFails =
        scenario === "backup-delete-failure" || scenario === "backup-delete-success";
      const recoveryOutputPath = join(tempRoot, `${scenario}.exe`);
      const recoveryInstallDir = join(tempRoot, scenario);
      const installerLogPath = join(tempRoot, `${scenario}-installer.log`);
      const recoveryArgs = failureCompileArgs.filter(
        (arg) =>
          arg !== "/DBUILD_UNINSTALLER" &&
          arg !== "/DFAIL_DELETE" &&
          arg !== "/WX" &&
          !arg.startsWith("/DOUTPUT_FILE=") &&
          arg !== fixturePath,
      );
      recoveryArgs.push(
        `/DOUTPUT_FILE=${recoveryOutputPath}`,
        "/DRECOVERY_TEST",
        `/DZCODE_INSTALLER_DEFAULT_LOG_PATH=${installerLogPath}`,
        `/DOLD_CLEANUP_EXE=${malformed ? updateUninstaller : installSucceeds ? legacySelfUninstaller : failureOutputPath}`,
      );
      if (scenario.startsWith("self-manifest")) recoveryArgs.push("/DSELF_MANIFEST");
      if (malformed) recoveryArgs.push("/DUNTERMINATED_MANIFEST");
      else if (backupFails) recoveryArgs.push("/DBACKUP_FAILURE");
      if (scenario === "restore-failure") recoveryArgs.push("/DRESTORE_FAILURE");
      if (deleteFails) recoveryArgs.push("/DBACKUP_DELETE_FAILURE");
      recoveryArgs.push(fixturePath);
      execFileSync(makensisPath, recoveryArgs, { cwd: workspaceDir, encoding: "utf8" });
      const updateLogOffset = malformed ? readFileSync(updateUninstallerLog).length : 0;
      let recoveryExitCode = 0;
      try {
        execFileSync(recoveryOutputPath, ["/S", `/D=${recoveryInstallDir}`], { encoding: "utf8" });
      } catch (error) {
        recoveryExitCode = error.status ?? 0;
      }
      const expectedExitCode = installSucceeds ? 0 : 2;
      if (recoveryExitCode !== expectedExitCode)
        throw new Error(
          `${scenario}: exit code ${recoveryExitCode}, expected ${expectedExitCode}; fixture=${tempRoot}`,
        );
      const backupDirPath = join(recoveryInstallDir, "backup-dir.txt");
      if (!existsSync(backupDirPath)) {
        throw new Error(`${scenario}: backup directory marker missing`);
      }
      const backupDir = readFileSync(backupDirPath, "utf8");
      if (backupFails && backupDir !== "") {
        throw new Error(`${scenario}: partial backup is still available for recovery`);
      }
      const shouldRetainBackup = scenario === "restore-failure" || deleteFails;
      if ((backupDir !== "" && existsSync(backupDir)) !== shouldRetainBackup) {
        throw new Error(`${scenario}: wrong backup retention state`);
      }
      if (
        scenario === "restore-failure" &&
        readFileSync(join(backupDir, "ZCode.exe"), "utf8") !== "old application payload"
      ) {
        throw new Error(`${scenario}: recoverable application backup was lost`);
      }
      const installerLog = readFileSync(installerLogPath, "utf8");
      // 重试耗尽的提示按是否存在完整备份切换；recoverable 标志验证提示分支与文件状态一致。
      if (
        !installSucceeds &&
        !installerLog.includes(
          `cleanup-retries-exhausted exit-code=2 recoverable=${backupFails ? "0" : "1"}`,
        )
      ) {
        throw new Error(`${scenario}: retry prompt recoverable flag mismatch`);
      }
      if (backupFails) {
        if (
          !installerLog.includes("cleanup-backup-completed failed=1") ||
          !installerLog.includes("cleanup-backup-skipped")
        ) {
          throw new Error(`${scenario}: backup failure was not logged`);
        }
        if (installerLog.includes("cleanup-restore-completed")) {
          throw new Error(`${scenario}: attempted recovery without a complete backup`);
        }
      }
      if (deleteFails && !installerLog.includes(`cleanup-backup-delete-failed path=${backupDir}`)) {
        throw new Error(`${scenario}: cleanup failure path was not logged`);
      }
      const installMarker = join(recoveryInstallDir, "remove-result.txt");
      if (existsSync(installMarker) !== installSucceeds) {
        throw new Error(`${scenario}: wrong new-payload installation state`);
      }
      if (installSucceeds) {
        if (
          !readFileSync(join(recoveryInstallDir, "ZCode.exe")).equals(readFileSync(fixturePath)) ||
          readFileSync(installMarker, "utf8") !== "removed"
        ) {
          throw new Error(`${scenario}: new application payload was not installed after cleanup`);
        }
      } else if (scenario === "backup-and-uninstall-failure") {
        if (existsSync(join(recoveryInstallDir, "ZCode.exe"))) {
          throw new Error(`${scenario}: partial backup was incorrectly restored`);
        }
      } else if (
        scenario !== "restore-failure" &&
        readFileSync(join(recoveryInstallDir, "ZCode.exe"), "utf8") !== "old application payload"
      ) {
        throw new Error(`${scenario}: original application bytes were lost`);
      }
      if (
        scenario === "self-manifest-recovery" &&
        readFileSync(join(recoveryInstallDir, ".zcode-install-manifest"), "utf8") !==
          "ZCode.exe\r\nowned-by-zcode.txt\r\n.zcode-install-manifest\r\n"
      ) {
        throw new Error("self-manifest-recovery: original manifest bytes changed");
      }
      if (malformed) {
        assert.equal(
          readFileSync(join(recoveryInstallDir, ".zcode-install-manifest"), "utf8"),
          "ZCode.exe\r\nowned-by-zcode.txt\r\n.zcode-install-manifest\r\nfixture.exe\r\nxx",
        );
        assert.equal(
          readFileSync(join(recoveryInstallDir, "owned-by-zcode.txt"), "utf8"),
          "old app payload",
        );
        const diagnostics = readFileSync(updateUninstallerLog)
          .subarray(updateLogOffset)
          .toString("utf8");
        assert.match(diagnostics, /cleanup-failed reason=invalid-manifest/);
        assert.doesNotMatch(diagnostics, /cleanup-file|cleanup-completed/);
      }
      if (readFileSync(join(recoveryInstallDir, "user-data.txt"), "utf8") !== "keep me") {
        throw new Error(`${scenario}: recovery changed unrelated data`);
      }
    }

    process.stdout.write("[installer-preserve-files] passed\n");
  } finally {
    if (process.env.ZCODE_KEEP_INSTALLER_FIXTURE !== "1") {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  }
}
