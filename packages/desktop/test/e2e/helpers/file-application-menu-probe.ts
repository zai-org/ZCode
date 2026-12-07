import {
  PlatformChannels,
  type FileApplicationInfo,
  type FileApplicationTarget,
} from "@zcode/shared";

type Handler = (...args: unknown[]) => unknown;
declare global {
  var __apcFileApplications:
    | {
        calls: Array<{ applicationId: string; target: FileApplicationTarget }>;
        revealCalls: string[];
        locateCalls: Array<{ editorId: string; path: string; pathKind?: string }>;
        restore(): void;
      }
    | undefined;
}

/**
 * 只在隔离 E2E 主进程替换目标文件的 IPC；不启动或安装任何真实外部应用。
 * 安装期间“在文件管理器中打开”（OpenInFileManager 打开目录、OpenInEditor 定位并选中文件）
 * 全部只记录参数，不真的拉起 Finder/资源管理器。
 */
export async function installFileApplicationMenuProbe(
  targetPath: string,
  applications: FileApplicationInfo[],
  // delayMs：模拟系统关联应用查询慢（Windows 冷启动常见），用于验证菜单不跳、不误点。
  { delayMs = 0 }: { delayMs?: number } = {},
) {
  await browser.electron.execute(
    (electron, channels, targetPath, applications, delayMs) => {
      if (globalThis.__apcFileApplications)
        throw new Error("File application probe already installed");
      const handlers = (electron.ipcMain as unknown as { _invokeHandlers: Map<string, Handler> })
        ._invokeHandlers;
      const query = handlers.get(channels.GetFileApplications);
      const open = handlers.get(channels.OpenFileWithApplication);
      const reveal = handlers.get(channels.OpenInFileManager);
      const locate = handlers.get(channels.OpenInEditor);
      if (!query || !open || !reveal || !locate)
        throw new Error("File application IPC handlers unavailable");
      // 修复原因：Windows 渲染进程传来的路径分隔符/盘符大小写可能与 realpath 不同，严格 === 会让探针
      // 漏匹配、回落到真实应用枚举，菜单内容与 fixture 不一致；比较前统一为正斜杠。
      // 只在 Windows 忽略大小写：POSIX 文件系统区分大小写，探针不能替产品吞掉大小写错误。
      const normalizePath = (path: string) => {
        const slashed = path.split("\\").join("/");
        return process.platform === "win32" ? slashed.toLowerCase() : slashed;
      };
      const samePath = (candidate: unknown) =>
        typeof candidate === "string" && normalizePath(candidate) === normalizePath(targetPath);
      const probe = {
        calls: [] as Array<{ applicationId: string; target: FileApplicationTarget }>,
        revealCalls: [] as string[],
        locateCalls: [] as Array<{ editorId: string; path: string; pathKind?: string }>,
        restore() {
          handlers.set(channels.GetFileApplications, query);
          handlers.set(channels.OpenFileWithApplication, open);
          handlers.set(channels.OpenInFileManager, reveal);
          handlers.set(channels.OpenInEditor, locate);
          delete globalThis.__apcFileApplications;
        },
      };
      handlers.set(channels.GetFileApplications, (event, target) => {
        if (!samePath((target as FileApplicationTarget)?.path)) return query(event, target);
        if (delayMs <= 0) return applications;
        return new Promise((resolve) => setTimeout(() => resolve(applications), delayMs));
      });
      handlers.set(channels.OpenFileWithApplication, (event, payload) => {
        const request = payload as { applicationId: string; target: FileApplicationTarget };
        if (!samePath(request?.target?.path)) return open(event, payload);
        probe.calls.push(request);
        return { success: true };
      });
      handlers.set(channels.OpenInFileManager, (_event, path) => {
        probe.revealCalls.push(path as string);
        return { success: true };
      });
      handlers.set(channels.OpenInEditor, (_event, payload) => {
        const request = payload as {
          editorId: string;
          path: string;
          options?: { pathKind?: string };
        };
        probe.locateCalls.push({
          editorId: request.editorId,
          path: request.path,
          pathKind: request.options?.pathKind,
        });
        return { success: true };
      });
      globalThis.__apcFileApplications = probe;
    },
    PlatformChannels,
    targetPath,
    applications,
    delayMs,
  );
}

export async function readFileApplicationMenuProbe() {
  return browser.electron.execute(() => globalThis.__apcFileApplications?.calls ?? []);
}

export async function readFileManagerRevealProbe() {
  return browser.electron.execute(() => globalThis.__apcFileApplications?.revealCalls ?? []);
}

export async function readFileLocateProbe() {
  return browser.electron.execute(() => globalThis.__apcFileApplications?.locateCalls ?? []);
}

export async function restoreFileApplicationMenuProbe() {
  await browser.electron.execute(() => globalThis.__apcFileApplications?.restore());
}
