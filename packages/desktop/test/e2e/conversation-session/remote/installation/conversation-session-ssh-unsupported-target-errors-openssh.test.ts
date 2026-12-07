import { clearAppData, pinE2ELocale } from "#e2e/helpers/desktop-app";
import { prepareSSHConnectionPage } from "#e2e/helpers/ssh-remote-p0";
import { expectTargetError, type TargetErrorExpectation } from "#e2e/helpers/ssh-target-errors";
import { prepareV4ConversationE2E } from "#e2e/helpers/v4-conversation";

const MARKER = "E2E_SSH_UNSUPPORTED_TARGET_ERRORS_OPENSSH";

interface TargetCase extends TargetErrorExpectation {
  env: string;
}

// 二次验证和 riscv64 需要配置了 PAM 或 uname 包装的 OpenSSH 目标。
const CASES: TargetCase[] = [
  {
    id: "RDUX-11-05",
    env: "ZCODE_E2E_SSH_SECOND_FACTOR_TARGET",
    title: "服务器要求额外验证",
    reason: "当前只支持密码、私钥和 SSH agent 登录",
    forbidden: ["请检查 SSH 用户名、密码或私钥"],
  },
  {
    // PATH 里的 `uname -m` 被包装成 riscv64；probe 成功。安装确认的预览会吞掉解析失败，
    // 用户确认安装后 release resolver 才拒绝该架构。
    // Bug 场景：原因写成“Linux / macOS”，脱敏把空格后的 `/` 当作路径，详细信息只剩“Linux [redacted-path]”。
    id: "RDUX-11-10",
    env: "ZCODE_E2E_SSH_RISCV64_TARGET",
    title: "不支持该设备的系统",
    reason: "远程连接只支持 Linux 和 macOS",
    forbidden: ["下载失败", "远端环境检查失败"],
    details: "当前不支持 linux-riscv64 设备：远程服务只提供 Linux、macOS 的 x64 与 arm64 版本",
    confirmInstall: true,
  },
];

function readTarget(item: TargetCase) {
  // 格式：user:password@host:port；目标是本机隔离 Docker sshd，凭据只用于测试容器。
  const match = /^([^:@]+):([^@]+)@([^:]+):(\d+)$/u.exec(process.env[item.env]?.trim() ?? "");
  if (!match) throw new Error(`${MARKER}: ${item.env} 需要 user:password@host:port`);
  return {
    username: match[1]!,
    password: match[2]!,
    host: match[3]!,
    port: Number(match[4]),
  };
}

describe(`${MARKER}: OpenSSH 专用目标的连接错误`, () => {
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

  it("RDUX-11-05/10 二次验证与不支持架构失败的原因", async function () {
    this.timeout(15 * 60_000);
    for (const item of CASES) await expectTargetError(MARKER, item, readTarget(item));
  });
});
