import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { createWindowsPowerShellSecurityArgs } from "../../packages/desktop/scripts/powershell-command.mjs";
import {
  buildRuntimeHost,
  isRuntimeHostReady,
  verifyRuntimeHostPe,
} from "../build-windows-runtime-host.mjs";

const run = promisify(execFile);
const verifierName = "zcode-update-signature.exe";
const options = { encoding: "buffer", windowsHide: true, timeout: 30_000 };
const decodeUtf8 = (bytes) => new TextDecoder("utf-8", { fatal: true }).decode(bytes);

async function verify(helper, fixture) {
  // 只启动仓库编译的验签器；样本 EXE 仅读取，绝不执行。
  const { stdout, stderr } = await run(helper, [fixture], options);
  assert.equal(stderr.length, 0);
  return JSON.parse(decodeUtf8(stdout));
}

async function previousVerification(fixture) {
  // PowerShell 只用于测试对照，不参与更新运行时。
  const script = [
    "$s=Microsoft.PowerShell.Security\\Get-AuthenticodeSignature -LiteralPath $zcodeArg0;",
    "[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false);",
    "@{status=$s.Status.ToString();type=$s.SignatureType.ToString();subject=$s.SignerCertificate.Subject}|ConvertTo-Json -Compress;",
  ].join("");
  const { stdout, stderr } = await run(
    join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe"),
    createWindowsPowerShellSecurityArgs(script, [fixture]),
    options,
  );
  assert.equal(stderr.length, 0);
  return JSON.parse(decodeUtf8(stdout));
}

function tamperCodeSection(bytes) {
  const pe = bytes.readUInt32LE(60);
  const sectionCount = bytes.readUInt16LE(pe + 6);
  let section = pe + 24 + bytes.readUInt16LE(pe + 20);
  for (let i = 0; i < sectionCount; i++, section += 40) {
    if (bytes.toString("ascii", section, section + 5) !== ".text") continue;
    const offset = bytes.readUInt32LE(section + 20);
    assert.ok(offset > 0 && offset < bytes.length, "invalid .text fixture offset");
    bytes[offset] ^= 1;
    return bytes;
  }
  assert.fail("embedded fixture must have a .text section");
}

function expectResult(actual, result) {
  assert.equal(actual.result, result, JSON.stringify(actual));
  assert.ok(Number.isSafeInteger(actual.code) && actual.code !== 0, JSON.stringify(actual));
  assert.deepEqual(Object.keys(actual).sort(), ["code", "result"]);
}

test(
  "Windows Desktop update verifier build cache and native Authenticode protocol",
  {
    skip: process.platform !== "win32",
    timeout: 240_000,
  },
  async (t) => {
    const outputDir = await mkdtemp(join(tmpdir(), "zcode-update-signature-test-"));
    t.after(() => rm(outputDir, { recursive: true, force: true, maxRetries: 3 }));
    const arch = process.arch;
    const helper = join(outputDir, verifierName);
    const settings = { arch, outputDir, withUpdateSignature: true };
    await buildRuntimeHost(settings);
    assert.equal(await isRuntimeHostReady(outputDir, arch, settings), true);
    const helperBytes = await readFile(helper);
    verifyRuntimeHostPe(helperBytes, arch);

    await t.test(
      "unsigned and inaccessible paths are distinct; malformed invocation fails",
      async () => {
        expectResult(await verify(helper, helper), "invalid");
        expectResult(await verify(helper, join(outputDir, "missing.exe")), "unavailable");
        await assert.rejects(
          run(helper, [], options),
          (error) => Number.isInteger(error.code) && error.code !== 0,
        );
      },
    );

    const embeddedFixture = process.env.ZCODE_UPDATE_SIGNATURE_SIGNED_FIXTURE;
    await t.test(
      "valid and tampered embedded signatures with a literal Unicode path",
      {
        skip:
          !embeddedFixture &&
          "set ZCODE_UPDATE_SIGNATURE_SIGNED_FIXTURE to a trusted embedded-signed EXE",
      },
      async () => {
        const special = join(outputDir, "验签 [literal] & apostrophe's");
        await mkdir(special);
        const valid = join(special, "signed 文件.exe");
        const tampered = join(special, "tampered 文件.exe");
        await copyFile(resolve(embeddedFixture), valid);
        await writeFile(tampered, tamperCodeSection(await readFile(valid)));
        const old = await previousVerification(valid);
        assert.equal(old.status, "Valid");
        assert.equal(old.type, "Authenticode");
        assert.ok(old.subject?.trim());
        assert.deepEqual(await verify(helper, valid), { result: "valid", subject: old.subject });
        assert.equal((await previousVerification(tampered)).status, "HashMismatch");
        expectResult(await verify(helper, tampered), "invalid");
      },
    );

    const catalogFixture = process.env.ZCODE_UPDATE_SIGNATURE_CATALOG_FIXTURE;
    await t.test(
      "installed Windows catalog signature retains previous trust result",
      {
        skip:
          !catalogFixture &&
          "set ZCODE_UPDATE_SIGNATURE_CATALOG_FIXTURE to a trusted catalog-signed EXE",
      },
      async () => {
        const fixture = resolve(catalogFixture);
        const old = await previousVerification(fixture);
        assert.equal(old.status, "Valid");
        assert.equal(old.type, "Catalog");
        assert.ok(old.subject?.trim());
        assert.deepEqual(await verify(helper, fixture), { result: "valid", subject: old.subject });
      },
    );

    await t.test(
      "Desktop rejects damaged/missing verifier; runtime-only cache stays usable",
      async () => {
        const damaged = Buffer.from(helperBytes);
        damaged[damaged.length - 1] ^= 1;
        await writeFile(helper, damaged);
        assert.equal(await isRuntimeHostReady(outputDir, arch, settings), false);
        await rm(helper);
        assert.equal(await isRuntimeHostReady(outputDir, arch, settings), false);
        assert.equal(await isRuntimeHostReady(outputDir, arch), true);
      },
    );
  },
);
