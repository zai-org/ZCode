import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  getE2EAppDataPaths,
  seedSettings,
  setCurrentElectronRendererContentSize,
  waitForDefaultWorkspaceReady,
} from "#e2e/helpers/desktop-app";
import { prepareV4ConversationE2E } from "#e2e/helpers/v4-conversation";
import { readBotSyntheticFixture } from "#e2e/bots/helpers/bots-service-harness";

const healthyConfig = JSON.stringify({ version: 3, bots: [] });
const healthyState = JSON.stringify({ version: 3, bots: {} });

describe("BOT-E2E-STORAGE-01 invalid Bot JSON", () => {
  before(async () => {
    const fixture = await readBotSyntheticFixture("bot-corrupt-storage.json");
    expect(fixture.caseId).toBe("BOT-E2E-STORAGE-01");
    await prepareV4ConversationE2E({ skipProvider: true });
    await seedSettings({ locale: "zh-CN", localePreference: "zh-CN" });
  });

  afterEach(async () => {
    const { appDataDir } = getE2EAppDataPaths();
    await writeFile(join(appDataDir, "bot-config.v3.json"), healthyConfig);
    await writeFile(join(appDataDir, "bot-state.v3.json"), healthyState);
  });

  for (const provider of ["微信", "飞书"]) {
    for (const filename of ["bot-config.v3.json", "bot-state.v3.json"]) {
      it(`${provider}: identifies ${filename} and preserves config on failed creation`, async () => {
        const { appDataDir } = getE2EAppDataPaths();
        await mkdir(appDataDir, { recursive: true });
        const configPath = join(appDataDir, "bot-config.v3.json");
        await writeFile(configPath, healthyConfig);
        await writeFile(join(appDataDir, "bot-state.v3.json"), healthyState);
        const corruptPath = join(appDataDir, filename);
        const corruptBytes = Buffer.alloc(32);
        await writeFile(corruptPath, corruptBytes);
        const configBefore = await readFile(configPath);
        const stateBefore = await readFile(join(appDataDir, "bot-state.v3.json"));

        await browser.refresh();
        await waitForDefaultWorkspaceReady(60_000);
        await browser.execute(
          (theme) => {
            const actions = (
              window as Window & {
                __testActions?: { setTheme(value: "zai-light" | "zai-dark"): void };
              }
            ).__testActions;
            if (!actions) throw new Error("E2E presentation actions unavailable");
            if (theme !== "zai-light" && theme !== "zai-dark") throw new Error("Invalid E2E theme");
            actions.setTheme(theme);
          },
          filename.includes("config") ? "zai-dark" : "zai-light",
        );
        await setCurrentElectronRendererContentSize(provider === "微信" ? 1200 : 560, 900);
        const remote = await $('button[aria-label="移动端远程控制"]');
        await remote.waitForClickable({ timeout: 20_000 });
        await remote.click();
        await $('[data-testid="web-remote-control-open-bots"]').click();
        await clickDialogButton("新建机器人");
        await clickDialogButton(provider);

        await browser.waitUntil(
          () =>
            browser.execute((file) => {
              const host = document.getElementById("zcode-toast-host");
              return Array.from(host?.querySelectorAll("div") ?? []).some(
                (toast) =>
                  toast.children.length === 0 &&
                  toast.textContent?.includes("保存机器人失败") &&
                  toast.textContent.includes(file),
              );
            }, filename),
          { timeout: 15_000, timeoutMsg: `保存错误没有标出 ${filename}` },
        );
        // 原因：旧流程先写配置再读状态，报失败时已留下一个用户看不到的 Bot。
        expect(await readFile(configPath)).toEqual(configBefore);
        expect(await readFile(corruptPath)).toEqual(corruptBytes);
        const recover = await $('[data-testid="bot-storage-recover"]');
        await recover.waitForClickable({ timeout: 15_000 });
        const artifactDir = process.env.ZCODE_E2E_ARTIFACT_DIR;
        if (artifactDir) {
          await browser.saveScreenshot(join(artifactDir, `${provider}-${filename}-recovery.png`));
        }
        await recover.click();
        await clickDialogButton("取消");
        expect(await readFile(corruptPath)).toEqual(corruptBytes);
        await recover.click();
        await clickDialogButton("确认恢复");
        await browser.waitUntil(async () => !(await recover.isExisting()), { timeout: 15_000 });
        const backupNames = (await readdir(appDataDir)).filter((name) =>
          name.startsWith(`${filename}.corrupt-`),
        );
        expect(backupNames.length).toBeGreaterThan(0);
        for (const backup of backupNames) {
          expect(await readFile(join(appDataDir, backup))).toEqual(corruptBytes);
        }
        if (filename.includes("state")) {
          expect(await readFile(configPath)).toEqual(configBefore);
        } else {
          expect(await readFile(join(appDataDir, "bot-state.v3.json"))).toEqual(stateBefore);
        }
        await clickDialogButton("新建机器人");
        await clickDialogButton("Telegram");
        await browser.waitUntil(
          async () => JSON.parse(await readFile(configPath, "utf8")).bots.length === 1,
          { timeout: 15_000, timeoutMsg: "恢复后仍无法添加机器人" },
        );
        if (artifactDir) {
          await browser.saveScreenshot(join(artifactDir, `${provider}-${filename}-restored.png`));
        }
      });
    }
  }
});

async function clickDialogButton(label: string) {
  const dialog = await $(
    '[role="dialog"]:not([aria-hidden="true"]), [role="alertdialog"]:not([aria-hidden="true"])',
  );
  const button = await dialog.$(`button*=${label}`);
  await button.waitForClickable({ timeout: 20_000 });
  await button.click();
}
