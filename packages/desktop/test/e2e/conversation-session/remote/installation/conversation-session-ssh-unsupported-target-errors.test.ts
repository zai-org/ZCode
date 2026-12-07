import { generateKeyPairSync } from "node:crypto";
import type { AddressInfo } from "node:net";
import ssh2 from "ssh2";
import type { Connection as SSHServerConnection } from "ssh2";
import { TID_SSH_PASSWORD_INPUT } from "@zcode/shared/test-ids";
import { clearAppData, pinE2ELocale, setInputValueByTestIdDom } from "#e2e/helpers/desktop-app";
import { prepareV4ConversationE2E } from "#e2e/helpers/v4-conversation";
import {
  clickLastEnabledSSHDialogButton,
  fillSSHPasswordSettings,
  openRemoteConnectionSelection,
  prepareSSHConnectionPage,
  waitForSSHError,
} from "#e2e/helpers/ssh-remote-p0";
import {
  captureErrorScreen,
  closeSSHDialog,
  expectTargetError,
  type TargetErrorExpectation,
} from "#e2e/helpers/ssh-target-errors";

const MARKER = "E2E_SSH_UNSUPPORTED_TARGET_ERRORS";
/**
 * 模拟的远端默认 shell。Windows OpenSSH 把 exec 命令交给 DefaultShell（cmd `/c`、PowerShell `-c`）执行。
 * - cmd-zh：中文 cmd。`/bin/sh -c …` 报 GBK“系统找不到指定的路径。”；`echo %OS% $env:OS` 展开 %OS%。
 * - powershell-zh：中文 PowerShell。报 GBK 的“无法将 /bin/sh 项识别为 cmdlet…”；展开 $env:OS。
 * - garbled-posix：POSIX 登录 shell 的启动脚本先输出 GBK 报错并非零退出，任何命令都执行不到。
 */
type SimulatedShell = "cmd-zh" | "powershell-zh" | "garbled-posix";

interface SimulatedShellCase extends TargetErrorExpectation {
  shell: SimulatedShell;
}

const WINDOWS_SHELL_OS_PROBE = "echo %OS% $env:OS";

// Node 不能编码 GBK，这里直接写字节：“系统找不到指定的路径。\r\n”。
const GBK_CMD_PATH_NOT_FOUND = Buffer.from(
  "cfb5cdb3d5d2b2bbb5bdd6b8b6a8b5c4c2b7beb6a1a30d0a",
  "hex",
);
// “无法将“/bin/sh”项识别为 cmdlet、函数、脚本文件或可运行程序的名称。”
const GBK_POWERSHELL_NOT_RECOGNIZED = Buffer.concat([
  Buffer.from(
    "cedeb7a8bdaba1b02f62696e2f7368a1b1cfeecab6b1f0ceaa20636d646c6574a1a2baafcafda1a2bdc5b1becec4bcfebbf2bfc9d4cbd0d0b3ccd0f2b5c4c3fbb3c6a1a3",
    "hex",
  ),
  Buffer.from(
    "\r\n    + CategoryInfo          : ObjectNotFound: (/bin/sh:String) [], CommandNotFoundException\r\n" +
      "    + FullyQualifiedErrorId : CommandNotFoundException\r\n",
  ),
]);

function simulateShell(shell: SimulatedShell, command: string) {
  if (shell === "garbled-posix") return { stdout: "", stderr: GBK_CMD_PATH_NOT_FOUND, code: 1 };
  if (command === WINDOWS_SHELL_OS_PROBE) {
    return {
      stdout: shell === "cmd-zh" ? "Windows_NT $env:OS\r\n" : "%OS%\r\nWindows_NT\r\n",
      stderr: Buffer.alloc(0),
      code: 0,
    };
  }
  return {
    stdout: "",
    stderr: shell === "cmd-zh" ? GBK_CMD_PATH_NOT_FOUND : GBK_POWERSHELL_NOT_RECOGNIZED,
    code: 1,
  };
}

const SIMULATED_SHELL_CASES: SimulatedShellCase[] = [
  {
    // 中文 PowerShell：专用原因来自远端 shell 报告的 OS，不依赖 stderr 里的英文特征。
    id: "RDUX-11-07",
    shell: "powershell-zh",
    title: "不支持该设备的系统",
    reason: "WSL",
    forbidden: ["远端环境检查失败", "�"],
  },
  {
    // POSIX 启动脚本只输出 GBK 报错：诊断命令同样失败，乱码不作为 Windows 证据。
    id: "RDUX-11-08",
    shell: "garbled-posix",
    title: "远端环境检查失败",
    reason: "设备环境不满足安装要求",
    forbidden: ["不支持该设备的系统"],
    details: "�",
  },
  {
    // Bug 场景（ZCT-2124843327919136768）：中文 cmd 的 GBK 报错解码成乱码，旧逻辑只认英文
    // “The system cannot find the path specified”，用户看到“远端环境检查失败”和乱码。
    id: "RDUX-11-13",
    shell: "cmd-zh",
    title: "不支持该设备的系统",
    reason: "WSL",
    forbidden: ["远端环境检查失败", "�"],
  },
];

// wdio 以原生 ESM 加载 spec，CJS 的 ssh2 没有具名导出，只能取默认导出。
const { Server: SSHServer } = ssh2;

// RDUX-11-09：Linux x64、未安装的环境探测输出；改正密码后连接停在安装确认，证明认证已通过。
const NOT_INSTALLED_PROBE_OUTPUT =
  "__ZCODE_PROBE_PLATFORM__\nLinux\n__ZCODE_PROBE_ARCH__\nx86_64\n" +
  "__ZCODE_PROBE_ROOT__\n/home/dev/.zcode/server\n__ZCODE_PROBE_KERNEL__\nLinux\n" +
  "__ZCODE_PROBE_LIBC__\nglibc 2.35\n__ZCODE_PROBE_INSTALLED__\n0\n" +
  "__ZCODE_PROBE_VERSION__\n\n__ZCODE_PROBE_STATUS__\n\n__ZCODE_PROBE_END__\n";

/** 在测试进程内启动 ssh2 模拟服务端；setup 为每个连接注册认证和 exec 行为。 */
async function startSimulatedSSHServer(setup: (client: SSHServerConnection) => void) {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "pkcs1", format: "pem" },
  });
  const clients = new Set<{ end(): void }>();
  const server = new SSHServer({ hostKeys: [privateKey] }, (client) => {
    clients.add(client);
    client.on("close", () => clients.delete(client));
    client.on("error", () => undefined);
    setup(client);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    port: (server.address() as AddressInfo).port,
    // 应用停在安装确认时仍保持 SSH 连接；server.close 会等所有连接结束，先主动断开。
    close: () =>
      new Promise<void>((done) => {
        server.close(() => done());
        for (const client of clients) client.end();
      }),
  };
}

/** 密码认证后按 shell 模拟回答每条 exec 命令，并记录收到的命令。 */
async function startSimulatedShellServer(shell: SimulatedShell, password: string) {
  const commands: string[] = [];
  const server = await startSimulatedSSHServer((client) => {
    client.on("authentication", (ctx) => {
      if (ctx.method === "password" && ctx.password === password) ctx.accept();
      else ctx.reject(["password"]);
    });
    client.on("session", (acceptSession) => {
      acceptSession().on("exec", (acceptExec, _reject, info) => {
        commands.push(info.command);
        const result = simulateShell(shell, info.command);
        const stream = acceptExec();
        if (result.stderr.length) stream.stderr.write(result.stderr);
        stream.write(result.stdout);
        stream.exit(result.code);
        stream.end();
      });
    });
  });
  return { ...server, commands };
}

/**
 * 同一次 keyboard-interactive 交换里最多连问 3 次 `Password:` 的模拟服务端。
 * OpenSSH + Linux-PAM 的 pam_get_authtok 会复用已缓存的密码，造不出这种主机，所以在测试进程内启动。
 */
async function startRepeatedPasswordPromptServer(password: string) {
  return await startSimulatedSSHServer((client) => {
    client.on("authentication", (ctx) => {
      if (ctx.method !== "keyboard-interactive") {
        ctx.reject(["keyboard-interactive"]);
        return;
      }
      let round = 0;
      const ask = () =>
        ctx.prompt([{ prompt: "Password: ", echo: false }], (answers) => {
          if (answers[0] === password) ctx.accept();
          else if (++round < 3) ask();
          else ctx.reject();
        });
      ask();
    });
    client.on("session", (acceptSession) => {
      acceptSession().on("exec", (acceptExec) => {
        const stream = acceptExec();
        stream.write(NOT_INSTALLED_PROBE_OUTPUT);
        stream.exit(0);
        stream.end();
      });
    });
  });
}

describe(`${MARKER}: 不受支持目标的连接错误`, () => {
  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  before(async function () {
    this.timeout(5 * 60_000);
    await prepareSSHConnectionPage(MARKER);
    await prepareV4ConversationE2E({ skipProvider: true });
    // CI 的界面初始语言跟随系统。先等 renderer 切到简体中文，再断言中文错误。
    await pinE2ELocale("zh-CN");
  });

  it("RDUX-11-07/08/13 Windows 原生 shell 按远端 OS 判定，乱码保持预检失败", async function () {
    this.timeout(10 * 60_000);
    const password = "e2e-shell-password";
    for (const item of SIMULATED_SHELL_CASES) {
      const server = await startSimulatedShellServer(item.shell, password);
      try {
        await expectTargetError(MARKER, item, {
          username: "dev",
          password,
          host: "127.0.0.1",
          port: server.port,
        });
        // probe 失败后应用确实绕过 /bin/sh 问过远端默认 shell；专用原因不是靠 stderr 文本得出的。
        expect(server.commands.some((command) => command.startsWith("/bin/sh -c "))).toBe(true);
        expect(server.commands).toContain(WINDOWS_SHELL_OS_PROBE);
      } finally {
        await server.close();
      }
    }
  });

  it("RDUX-11-09 重复问 Password 的主机输错密码后仍可就地补密码", async function () {
    this.timeout(5 * 60_000);
    const correctPassword = "e2e-correct-password";
    const server = await startRepeatedPasswordPromptServer(correctPassword);
    try {
      await openRemoteConnectionSelection();
      await $('[data-testid="remote-kind-ssh"]').click();
      await fillSSHPasswordSettings({
        username: "dev",
        password: "e2e-wrong-password",
        host: "127.0.0.1",
        port: server.port,
      });
      await clickLastEnabledSSHDialogButton(MARKER);

      // Bug 场景：服务端同一轮连问 3 次 Password，旧逻辑按轮数判成“要求额外验证”，不给密码框。
      const errorText = await waitForSSHError(`${MARKER} RDUX-11-09`);
      expect(errorText).toContain("SSH 认证失败");
      expect(errorText).not.toContain("服务器要求额外验证");
      const inlineCredentials = await browser.execute(() =>
        Boolean(
          document.querySelector('[data-testid="ssh-error"] input[type="password"]')?.closest("li"),
        ),
      );
      expect(inlineCredentials).toBe(true);
      await captureErrorScreen("RDUX-11-09");

      await setInputValueByTestIdDom(TID_SSH_PASSWORD_INPUT, correctPassword);
      await clickLastEnabledSSHDialogButton(MARKER);
      await browser.waitUntil(
        async () =>
          await browser.execute(() =>
            Array.from(
              document.querySelector('[data-testid="ssh-dialog"]')?.querySelectorAll("button") ??
                [],
            ).some((button) => /安装并继续|Install and continue/u.test(button.textContent ?? "")),
          ),
        {
          timeout: 60_000,
          interval: 500,
          timeoutMsg: `${MARKER} RDUX-11-09: 改正密码后没有进入安装确认`,
        },
      );
      await closeSSHDialog();
    } finally {
      await server.close();
    }
  });
});
