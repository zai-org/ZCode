import { execFile } from "node:child_process";
import { cp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { app, BrowserWindow, clipboard, ipcMain, shell } from "electron";
import {
  BROWSER_USE_DEFAULT_BROWSER_NAMES,
  BROWSER_USE_EXTENSIONS_PAGE_URLS,
  PlatformChannels,
  browserUseDefaultBrowserSchema,
  type BrowserExtensionsPageOpenResult,
  type ChromeExtensionBridgeStatus,
  type ChromeExtensionDirectoryOpenResult,
} from "@zcode/shared";
import { getAppConfigDir } from "@zcode/services/node";
import type { ChromeExtensionBrowserStatus } from "./chromeExtensionBrowserBackend.js";
import type { ChromeExtensionBrowserBridge } from "./contract.js";

const execFileAsync = promisify(execFile);
const extensionBrowserSchema = browserUseDefaultBrowserSchema.exclude(["iab"]);
const EXTENSION_RESOURCE_DIR = "chrome-extension";
const EXTENSION_INSTALL_DIR = "browser-extension";

/** 生产走 extraResources；dev 走 checkout 里的扩展源码目录（import.meta.dirname 是打包后的 out/main）。 */
function resolveBundledChromeExtensionDirectory(): string {
  return app.isPackaged
    ? join(process.resourcesPath, EXTENSION_RESOURCE_DIR)
    : join(import.meta.dirname, "..", "..", "resources", EXTENSION_RESOURCE_DIR);
}

/**
 * 用户在 Chrome / Edge 中加载的稳定目录。不能直接让用户选 App 包内目录：macOS 的文件选择框进不了 .app，
 * 且应用升级会替换包内文件。这里放在 ZCode 数据目录下，由「打开扩展目录」同步为当前版本。
 */
export function resolveChromeExtensionInstallDirectory(): string {
  return join(getAppConfigDir(), EXTENSION_INSTALL_DIR);
}

async function readManifestVersion(directory: string): Promise<string | undefined> {
  try {
    const manifest = JSON.parse(await readFile(join(directory, "manifest.json"), "utf8")) as {
      version?: unknown;
    };
    return typeof manifest.version === "string" ? manifest.version : undefined;
  } catch {
    return undefined;
  }
}

/** 稳定目录的版本与随包版本不同（或不存在）时整体替换，保证用户加载的是当前 App 匹配的扩展。 */
export async function syncChromeExtensionDirectory(
  options: { onlyIfInstalled?: boolean } = {},
): Promise<string> {
  const source = resolveBundledChromeExtensionDirectory();
  const target = resolveChromeExtensionInstallDirectory();
  const [sourceVersion, targetVersion] = await Promise.all([
    readManifestVersion(source),
    readManifestVersion(target),
  ]);
  if (!sourceVersion) throw new Error("bundled Chrome extension is missing");
  if (options.onlyIfInstalled && !targetVersion) return target;
  if (sourceVersion !== targetVersion) {
    await rm(target, { recursive: true, force: true });
    await cp(source, target, { recursive: true });
  }
  return target;
}

export function chromeExtensionBridgeStatus(
  listening: boolean,
  browsers: ChromeExtensionBrowserStatus[],
): ChromeExtensionBridgeStatus {
  return {
    listening,
    extensionDirectory: resolveChromeExtensionInstallDirectory(),
    browsers: browsers.map((browser) => ({
      name: browser.browserName ?? browser.name,
      ...(browser.browserVersion ? { browserVersion: browser.browserVersion } : {}),
      extensionVersion: browser.extensionVersion,
    })),
  };
}

/**
 * 浏览器只接受命令行传入的 http/https/file/about:blank，chrome:// 等内部页会被丢掉、改开新标签页
 * （Chromium url_util.cc 的 ValidateLaunchUrlWebUnsafe，不分平台）。macOS 的 `open -a` 走系统 URL 事件，
 * 不经过这条检查，可以直接打开；其他平台只能复制地址让用户粘贴。spec §8。
 */
async function openBrowserExtensionsPage(
  rawBrowser: unknown,
  logger: { warn: (...args: unknown[]) => void },
): Promise<BrowserExtensionsPageOpenResult> {
  const browser = extensionBrowserSchema.parse(rawBrowser);
  const url = BROWSER_USE_EXTENSIONS_PAGE_URLS[browser];
  if (process.platform === "darwin") {
    try {
      await execFileAsync("open", ["-a", BROWSER_USE_DEFAULT_BROWSER_NAMES[browser], url]);
      return { result: "opened", url };
    } catch (error) {
      logger.warn("[chrome-extension] open extensions page failed, copying the address", error);
    }
  }
  clipboard.writeText(url);
  return { result: "copied", url };
}

export function registerChromeExtensionIpcHandlers(options: {
  bridge: ChromeExtensionBrowserBridge;
  logger: { warn: (...args: unknown[]) => void };
}): void {
  const { bridge, logger } = options;
  ipcMain.handle(PlatformChannels.GetChromeExtensionBridgeStatus, () => bridge.status());
  ipcMain.handle(
    PlatformChannels.OpenChromeExtensionDirectory,
    async (): Promise<ChromeExtensionDirectoryOpenResult> => {
      try {
        const directory = await syncChromeExtensionDirectory();
        const error = await shell.openPath(directory);
        return error ? { success: false, directory, error } : { success: true, directory };
      } catch (error) {
        logger.warn("[chrome-extension] open extension directory failed", error);
        return { success: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  );
  ipcMain.handle(PlatformChannels.OpenBrowserExtensionsPage, (_event, browser: unknown) =>
    openBrowserExtensionsPage(browser, logger),
  );
  bridge.onDescriptorsChanged(() => {
    const status = bridge.status();
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send(PlatformChannels.ChromeExtensionBridgeStatusChanged, status);
      }
    }
  });
}
