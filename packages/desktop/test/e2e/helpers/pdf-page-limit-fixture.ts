import { chmod, mkdir, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";

const PDF_PAGE_LIMIT_SPEC = "conversation-session-pdf-page-limit.test.ts";
const CASE_RUNTIME_DIR = "conversation-session-pdf-page-limit";

/**
 * 用例的两份 PDF 夹具。页数只在这里定义一次：spec 用它生成真实的多页 PDF，pdfinfo 夹具按它回答。
 *
 * 两边必须给出同一个页数。Agent 的 PATH 不是 runner 的 PATH：Host 用登录 shell 输出的 PATH 整体
 * 替换继承的 PATH（runtimeCommandEnv.ts），resolveSpawnEnv 再把预装工具 bin 放到最前
 * （services/src/node.ts）。runner 层注入的夹具目录能不能到 Agent，取决于登录 shell 的启动文件：
 * - macOS：登录 shell 在系统目录之后保留继承的条目。宿主装了 Poppler 时执行系统目录里的 pdfinfo，
 *   没装时才轮到夹具。
 * - Windows：不采集登录 shell，继承的 PATH 原样保留。
 * - Debian 容器：/etc/profile 重写 PATH，夹具到不了 Agent。容器里没有 Poppler，页数取不到，
 *   这条用例不申请 Docker 准入。
 *
 * 夹具按文件名的后缀回答，所以只适用本地路径形态的附件；artifact 形态取页数用的是带哈希的
 * 派生路径，匹配不上。
 */
export const PDF_PAGE_LIMIT_FIXTURES = [
  { name: "pdf-page-limit-12-pages.pdf", pageCount: 12 },
  { name: "pdf-page-limit-10-pages.pdf", pageCount: 10 },
] as const;

// 带正确 xref 表的空白多页 PDF：真实 pdfinfo 读得出页数。首行注释写明页数，两份内容的 base64
// 从前缀就开始不同，回放 fixture 用短前缀就能区分它们。
export function buildPdfPageLimitFixturePdf(pageCount: number): string {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${Array.from({ length: pageCount }, (_, index) => `${3 + index} 0 R`).join(" ")}] /Count ${pageCount} >>`,
    ...Array.from(
      { length: pageCount },
      () => "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 240 160] >>",
    ),
  ];
  let source = `%PDF-1.4\n%E2E pdf page limit ${pageCount} pages\n`;
  const offsets = [0];
  for (const [index, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(source, "ascii"));
    source += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xrefOffset = Buffer.byteLength(source, "ascii");
  source += `xref\n0 ${objects.length + 1}\n`;
  source += "0000000000 65535 f \n";
  source += offsets
    .slice(1)
    .map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`)
    .join("");
  source += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\n`;
  source += `startxref\n${xrefOffset}\n%%EOF\n`;
  return source;
}

// 输出保持真实 pdfinfo 的 `Pages:` 行，Agent 侧用 /^Pages:\s+(\d+)\s*$/imu 取页数。
// 没登记的文件以非零退出，不编造页数。Agent 侧只把正整数当页数，返回 0 和非零退出都会按页数未知处理。
const PDFINFO_SHIM_UNIX = `#!/bin/sh
for arg in "$@"; do
  case "$arg" in
${PDF_PAGE_LIMIT_FIXTURES.map(
  (fixture) => `    *${fixture.name})
      printf "%s\\n" "Pages:          ${fixture.pageCount}"
      exit 0
      ;;
`,
).join("")}  esac
done
printf "%s\\n" "unsupported deterministic pdfinfo fixture: $*" >&2
exit 64
`;

// Windows 上 agent 按 PATHEXT 找到 pdfinfo.cmd，再经 cmd.exe 启动。
const PDFINFO_SHIM_WINDOWS = [
  "@echo off",
  ":loop",
  'if "%~1"=="" goto unsupported',
  ...PDF_PAGE_LIMIT_FIXTURES.flatMap((fixture, index) => [
    `echo %~1| findstr /C:"${fixture.name}" >nul`,
    `if not errorlevel 1 goto pages${index}`,
  ]),
  "shift",
  "goto loop",
  ...PDF_PAGE_LIMIT_FIXTURES.flatMap((fixture, index) => [
    `:pages${index}`,
    `echo Pages:          ${fixture.pageCount}`,
    "exit /b 0",
  ]),
  ":unsupported",
  "echo unsupported deterministic pdfinfo fixture: %* 1>&2",
  "exit /b 64",
  "",
].join("\r\n");

export async function installPdfPageLimitPdfinfoShim(params: {
  environment: NodeJS.ProcessEnv;
  homeDir: string;
  specs: readonly string[];
}): Promise<string | undefined> {
  if (!params.specs.some((spec) => spec.includes(PDF_PAGE_LIMIT_SPEC))) {
    return undefined;
  }

  const windows = process.platform === "win32";
  const shimDirectory = join(params.homeDir, "ZCodeProject", ".zcode-e2e", CASE_RUNTIME_DIR, "bin");
  const shimPath = join(shimDirectory, windows ? "pdfinfo.cmd" : "pdfinfo");
  await mkdir(shimDirectory, { recursive: true });
  await writeFile(shimPath, windows ? PDFINFO_SHIM_WINDOWS : PDFINFO_SHIM_UNIX, {
    encoding: "utf8",
    mode: 0o755,
  });
  if (!windows) {
    await chmod(shimPath, 0o755);
  }

  // E2E 用隔离 HOME，预装工具清单为空。PDF 页数用例只验证“页数超过上限后怎么投影”，不验证
  // Poppler 本身，因此在 runner 层注入确定性 pdfinfo，并由 Main -> Host -> Agent 继承这份 PATH。
  // 它只在登录 shell 保留继承的条目、且这些条目前面没有 pdfinfo 时起作用，见 PDF_PAGE_LIMIT_FIXTURES
  // 的说明。
  // 与 Bash prefix permission 的 pnpm shim 相同：Windows 另写 `PATH` 会让 spawn 收到两个同名变量，
  // 可能选中未注入 shim 的旧值，因此原位更新已有 key。
  const pathKey =
    Object.keys(params.environment).find((key) => key.toLowerCase() === "path") ?? "PATH";
  const currentPath = params.environment[pathKey] ?? "";
  const entries = currentPath.split(delimiter).filter(Boolean);
  params.environment[pathKey] = [
    shimDirectory,
    ...entries.filter((entry) => entry !== shimDirectory),
  ].join(delimiter);
  return shimPath;
}
