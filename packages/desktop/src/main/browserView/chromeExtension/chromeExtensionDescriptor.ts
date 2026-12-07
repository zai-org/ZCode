import type { BrowserBackendDescriptor, BrowserCommand } from "@zcode/shared";
import type { ChromeExtensionHello } from "./chromeExtensionProtocol.js";

const CHROME_EXTENSION_PROVIDER = "zcode-chrome-extension";

/**
 * 取消、超时或断线时，已下发的这些命令可能已经改变页面；结果按 sideEffect "uncertain" 上报，
 * 让模型先观察再决定是否重试。
 */
export function chromeExtensionCommandHasSideEffects(command: BrowserCommand): boolean {
  if (command.method === "playwright") {
    return command.action.name === "locator"
      ? ["click", "dblclick", "fill", "press", "selectOption", "setChecked"].includes(
          command.action.operation,
        )
      : false;
  }
  return [
    "navigate",
    "back",
    "forward",
    "reload",
    "click",
    "fill",
    "type",
    "press",
    "cuaKeypress",
    "scroll",
    "cuaScroll",
    "domCuaScroll",
    "hover",
    "select",
    "check",
    "drag",
    "cuaDrag",
    "handleDialog",
    "close",
    "newTab",
    "claimTab",
  ].includes(command.method);
}

export function chromeExtensionDescriptor(
  browserId: string,
  generation: number,
  hello: ChromeExtensionHello,
): BrowserBackendDescriptor {
  return {
    id: browserId,
    generation,
    type: "extension",
    name: hello.browserName ? `${hello.browserName} (ZCode extension)` : "Chrome (ZCode extension)",
    capabilities: { browser: [], tab: [] },
    // 只宣称真实实现的成员；未实现的能力按 manifest 合同隐藏，不暴露后再报 NotImplemented。
    apiSupportOverrides: {
      "BrowserUser.history": false,
      "PlaywrightAPI.waitForEvent": false,
      "PlaywrightDownload.path": false,
      "PlaywrightFileChooser.setFiles": false,
      "PlaywrightLocator.downloadMedia": false,
      "CUAAPI.downloadMedia": false,
      "DomCUAAPI.downloadMedia": false,
    },
    metadata: {
      provider: CHROME_EXTENSION_PROVIDER,
      extensionVersion: hello.extensionVersion,
      ...(hello.browserName ? { browserName: hello.browserName } : {}),
      ...(hello.browserVersion ? { browserVersion: hello.browserVersion } : {}),
    },
  };
}
