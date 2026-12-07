/**
 * chrome-extension-bridge 标准调用示例：Main 装配一次，按 browserId 分流命令，并把 descriptor 推给 Host。
 */
import type { BrowserCommand } from "@zcode/shared";
import type { ChromeExtensionBrowserBridge } from "./contract.js";

export async function exampleChromeExtensionBridge(
  bridge: ChromeExtensionBrowserBridge,
  publishToHosts: (browsers: ReturnType<ChromeExtensionBrowserBridge["descriptors"]>) => void,
  request: { requestId: string; browserId: string; browserGeneration: number; sessionId: string },
  command: BrowserCommand,
): Promise<void> {
  bridge.onDescriptorsChanged(() => publishToHosts(bridge.descriptors()));
  await bridge.start();
  if (!bridge.ownsBrowserId(request.browserId)) return;
  const result = await bridge.execute({ ...request, workspaceKey: "/Users/dev/project" }, command);
  if (!result.ok && result.error?.sideEffect === "uncertain") {
    // 模型应先观察页面状态再决定是否重试，不能盲目重放副作用命令。
  }
}
