import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildPdfPageLimitFixturePdf,
  installPdfPageLimitPdfinfoShim,
  PDF_PAGE_LIMIT_FIXTURES,
} from "./e2e/helpers/pdf-page-limit-fixture.js";

const SPEC =
  "/repo/packages/desktop/test/e2e/conversation-session/attachments/manual-review/pending/" +
  "conversation-session-pdf-page-limit.test.ts";
const SHIM_NAME = process.platform === "win32" ? "pdfinfo.cmd" : "pdfinfo";
const isWindows = process.platform === "win32";
// 基础 PATH 必须用平台分隔符拼接：夹具按同一个分隔符拆分再前置自己的目录，断言也按它拆开比较。
// 写死冒号在 Windows 上会把 "/usr/bin:/bin" 当成一个条目，比较必然失败。
const EXISTING_PATH = ["/usr/bin", "/bin"].join(delimiter);
const hostPdfinfoAvailable =
  !isWindows && (await runCommand("pdfinfo", ["-v"], process.env)).code === 0;

describe("PDF page limit E2E fixture", () => {
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it("names each PDF after its real page count, which is also what the shim answers", () => {
    for (const fixture of PDF_PAGE_LIMIT_FIXTURES) {
      const pdf = buildPdfPageLimitFixturePdf(fixture.pageCount);
      expect(fixture.name).toBe(`pdf-page-limit-${fixture.pageCount}-pages.pdf`);
      expect(pdf.startsWith("%PDF-")).toBe(true);
      expect(pdf).toContain(`/Count ${fixture.pageCount} >>`);
      expect(pdf.match(/\/Type \/Page \/Parent/gu)).toHaveLength(fixture.pageCount);
    }
  });

  // Agent 的 PATH 来自 Host 捕获的登录 shell，装了 Poppler 的机器会用系统目录里的 pdfinfo。
  // 真实 pdfinfo 与夹具必须给出同一个页数，用例在两种机器上才一致。
  it.skipIf(!hostPdfinfoAvailable)(
    "is counted the same by the host pdfinfo and by the shim",
    async () => {
      const homeDir = await mkdtemp(join(tmpdir(), "zcode-pdf-page-limit-real-"));
      roots.push(homeDir);
      const shimEnvironment: NodeJS.ProcessEnv = { PATH: EXISTING_PATH };
      await installPdfPageLimitPdfinfoShim({
        environment: shimEnvironment,
        homeDir,
        specs: [SPEC],
      });

      for (const fixture of PDF_PAGE_LIMIT_FIXTURES) {
        const filePath = join(homeDir, fixture.name);
        await writeFile(filePath, buildPdfPageLimitFixturePdf(fixture.pageCount), "utf8");
        const host = await runCommand("pdfinfo", [filePath], process.env);
        const shim = await runCommand("pdfinfo", [filePath], shimEnvironment);
        expect(host.code).toBe(0);
        expect(pageCountOf(host.stdout)).toBe(fixture.pageCount);
        expect(pageCountOf(shim.stdout)).toBe(fixture.pageCount);
      }
    },
  );

  it("prepends a case-owned pdfinfo only for the PDF page limit spec", async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "zcode-pdf-page-limit-shim-"));
    roots.push(homeDir);
    const environment: NodeJS.ProcessEnv = { PATH: EXISTING_PATH };

    const shimPath = await installPdfPageLimitPdfinfoShim({ environment, homeDir, specs: [SPEC] });

    const shimDirectory = join(
      homeDir,
      "ZCodeProject",
      ".zcode-e2e",
      "conversation-session-pdf-page-limit",
      "bin",
    );
    expect(shimPath).toBe(join(shimDirectory, SHIM_NAME));
    expect(environment.PATH?.split(delimiter)).toEqual([shimDirectory, "/usr/bin", "/bin"]);
    const contents = await readFile(shimPath!, "utf8");
    expect(contents).toContain("Pages:          12");
    expect(contents).toContain("Pages:          10");
    if (!isWindows) {
      await expect(access(shimPath!, constants.X_OK)).resolves.toBeUndefined();
    }
  });

  it("does not change PATH for unrelated specs", async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "zcode-pdf-page-limit-shim-unrelated-"));
    roots.push(homeDir);
    const environment: NodeJS.ProcessEnv = { PATH: EXISTING_PATH };

    await expect(
      installPdfPageLimitPdfinfoShim({
        environment,
        homeDir,
        specs: ["/repo/packages/desktop/test/e2e/conversation-session/other.test.ts"],
      }),
    ).resolves.toBeUndefined();
    expect(environment.PATH).toBe(EXISTING_PATH);
  });

  it("preserves the Windows-style Path key instead of creating a competing PATH key", async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "zcode-pdf-page-limit-shim-path-key-"));
    roots.push(homeDir);
    const environment: NodeJS.ProcessEnv = { Path: EXISTING_PATH };

    const shimDirectory = join(
      homeDir,
      "ZCodeProject",
      ".zcode-e2e",
      "conversation-session-pdf-page-limit",
      "bin",
    );
    const shimPath = await installPdfPageLimitPdfinfoShim({ environment, homeDir, specs: [SPEC] });

    expect(shimPath).toBe(join(shimDirectory, SHIM_NAME));
    expect(environment.Path?.split(delimiter)).toEqual([shimDirectory, "/usr/bin", "/bin"]);
    expect(environment.PATH).toBeUndefined();

    // 重复安装不会在 PATH 里留下两份 shim 目录。
    await installPdfPageLimitPdfinfoShim({ environment, homeDir, specs: [SPEC] });
    expect(environment.Path?.split(delimiter)).toEqual([shimDirectory, "/usr/bin", "/bin"]);
  });

  it.skipIf(isWindows)("answers the fixture page counts and fails for any other file", async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "zcode-pdf-page-limit-shim-run-"));
    roots.push(homeDir);
    const environment: NodeJS.ProcessEnv = { PATH: EXISTING_PATH };
    await installPdfPageLimitPdfinfoShim({ environment, homeDir, specs: [SPEC] });

    // Agent 用裸命令名查 PATH；这里用同一种调用方式，证明排在首位的就是夹具。
    for (const fixture of PDF_PAGE_LIMIT_FIXTURES) {
      const result = await runCommand("pdfinfo", [`/tmp/report/${fixture.name}`], environment);
      expect(result.code).toBe(0);
      expect(pageCountOf(result.stdout)).toBe(fixture.pageCount);
    }

    // 没登记的文件必须失败，不能编一个页数让用例在错误的分支上通过。Agent 侧只把正整数当页数，
    // 返回 0 和非零退出都按页数未知处理。
    const unknown = await runCommand("pdfinfo", ["/tmp/other/report.pdf"], environment);
    expect(unknown.code).not.toBe(0);
    expect(unknown.stdout).toBe("");
    expect(unknown.stderr).toContain("unsupported");
  });
});

// Agent 侧按整行 `Pages: <数字>` 取页数（poppler pdfinfo 的输出行）。
function pageCountOf(stdout: string): number | undefined {
  return Number(stdout.match(/^Pages:\s+(\d+)\s*$/imu)?.[1]);
}

function runCommand(
  command: string,
  args: string[],
  environment: NodeJS.ProcessEnv,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(command, args, { env: environment }, (error, stdout, stderr) => {
      resolve({
        code: typeof error?.code === "number" ? error.code : error ? 1 : 0,
        stderr: String(stderr),
        stdout: String(stdout),
      });
    });
  });
}
