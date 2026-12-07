import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  clickLastEnabledSSHDialogButton,
  fillSSHPasswordSettings,
  openRemoteConnectionSelection,
  waitForSSHError,
  type SSHConnectionConfig,
} from "#e2e/helpers/ssh-remote-p0";

const artifactDir = resolve(
  process.env.ZCODE_E2E_ARTIFACT_DIR ?? ".e2e-artifacts/ssh-unsupported-target-errors",
);

export interface TargetErrorExpectation {
  id: string;
  title: string;
  reason: string;
  forbidden: string[];
  /** 折叠的“详细信息”里必须保留的原始诊断片段。 */
  details?: string;
  /** 架构在用户确认安装、解析发行包时才被拒绝：先点“安装并继续”再等错误。 */
  confirmInstall?: boolean;
}

export async function captureErrorScreen(name: string) {
  await mkdir(artifactDir, { recursive: true });
  for (const theme of ["light", "dark"]) {
    await browser.execute((value) => {
      const actions = (window as Window & { __testActions?: { setTheme(value: string): void } })
        .__testActions;
      if (!actions) throw new Error("Missing theme test actions");
      actions.setTheme(value);
    }, theme);
    for (const width of [1440, 900]) {
      await browser.electron.execute((electron, size) => {
        electron.BrowserWindow.getAllWindows()
          .find((window) => !window.isDestroyed())
          ?.setSize(size, 900);
      }, width);
      await browser.executeAsync((done) =>
        requestAnimationFrame(() => requestAnimationFrame(() => done())),
      );
      await browser.saveScreenshot(join(artifactDir, `${name}-${theme}-${width}.png`));
    }
  }
}

async function confirmInstallInDialog(caseLabel: string) {
  await browser.waitUntil(
    () =>
      browser.execute(() => {
        const button = Array.from(
          document.querySelectorAll<HTMLButtonElement>('[data-testid="ssh-dialog"] button'),
        ).find(
          (item) =>
            !item.disabled && /^(安装并继续|Install and continue)$/u.test(item.innerText.trim()),
        );
        button?.click();
        return Boolean(button);
      }),
    { timeout: 60_000, interval: 500, timeoutMsg: `${caseLabel}: 没有出现安装确认` },
  );
}

export async function closeSSHDialog() {
  await browser.keys("Escape");
  await $('[data-testid="ssh-dialog"]').waitForExist({ reverse: true, timeout: 15_000 });
}

export async function expectTargetError(
  marker: string,
  item: TargetErrorExpectation,
  target: SSHConnectionConfig,
) {
  await openRemoteConnectionSelection();
  await $('[data-testid="remote-kind-ssh"]').click();
  await fillSSHPasswordSettings(target);
  await clickLastEnabledSSHDialogButton(marker);
  if (item.confirmInstall) await confirmInstallInDialog(`${marker} ${item.id}`);

  const errorText = await waitForSSHError(`${marker} ${item.id}`);
  expect(errorText).toContain(item.title);
  expect(errorText).toContain(item.reason);
  for (const text of item.forbidden) expect(errorText).not.toContain(text);
  if (item.details) {
    const details = await browser.execute(
      () => document.querySelector('[data-testid="ssh-error"] details pre')?.textContent ?? "",
    );
    expect(details).toContain(item.details);
  }
  const panel = await browser.execute(() => {
    const dialog = document.querySelector('[data-testid="ssh-dialog"]');
    return {
      // 这些错误分类都不能进入凭据补充交互。
      passwordInError: Boolean(
        document.querySelector('[data-testid="ssh-error"] input[type="password"]'),
      ),
      installConfirmation: Array.from(dialog?.querySelectorAll("button") ?? []).some((button) =>
        /安装并继续|Install and continue/u.test(button.textContent ?? ""),
      ),
    };
  });
  expect(panel).toEqual({ passwordInError: false, installConfirmation: false });
  await captureErrorScreen(item.id);
  await closeSSHDialog();
}
