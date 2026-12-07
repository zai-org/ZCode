import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireFileLock, withFileLock } from "@zcode/shared/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 回归：ZCT-2122552075569373184 / ZCT-2125086026615971840。
 *
 * Windows 上锁目录被上一持有者 rmdir 后，若仍有句柄打开（等待方 stat/readdir、杀软、索引），
 * 目录处于 delete-pending，`mkdir(<file>.lock)` 返回 EPERM 而不是 EEXIST。旧实现把它当致命错误，
 * Host 换取模型鉴权失败、整轮结束。macOS/Linux 无法真实构造 delete-pending，这里只在锁的 mkdir
 * 边界注入同样的错误码，证明代码边界行为；真实 Windows 时序需在 Windows 上另行验证。
 */
const mkdirFault = vi.hoisted(() => ({ remaining: 0, code: "EPERM", lockMkdirCalls: 0 }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const mkdir = (async (path: Parameters<typeof actual.mkdir>[0], options?: unknown) => {
    if (typeof path === "string" && path.endsWith(".lock")) {
      mkdirFault.lockMkdirCalls += 1;
      if (mkdirFault.remaining > 0) {
        mkdirFault.remaining -= 1;
        throw Object.assign(
          new Error(`${mkdirFault.code}: operation not permitted, mkdir '${path}'`),
          { code: mkdirFault.code, syscall: "mkdir", path },
        );
      }
    }
    return actual.mkdir(path, options as Parameters<typeof actual.mkdir>[1]);
  }) as typeof actual.mkdir;
  return { ...actual, mkdir, default: { ...actual, mkdir } };
});

const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
const temporaryDirectories: string[] = [];

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, "platform", { ...originalPlatform, value: platform });
}

async function createTargetPath(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "zcode-file-lock-eperm-"));
  temporaryDirectories.push(directory);
  return join(directory, "credentials.json");
}

beforeEach(() => {
  mkdirFault.remaining = 0;
  mkdirFault.code = "EPERM";
  mkdirFault.lockMkdirCalls = 0;
});

afterEach(async () => {
  Object.defineProperty(process, "platform", originalPlatform);
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

describe("acquireFileLock 在 Windows 上遇到锁目录 delete-pending", () => {
  it.each(["EPERM", "EACCES"])("mkdir 短暂返回 %s 时按锁占用等待并最终取得锁", async (code) => {
    setPlatform("win32");
    const filePath = await createTargetPath();
    mkdirFault.code = code;
    mkdirFault.remaining = 2;

    await expect(withFileLock(filePath, async () => "written")).resolves.toBe("written");

    expect(mkdirFault.lockMkdirCalls).toBe(3);
    // 释放后锁目录被删除，不残留给后续 writer。
    await expect(stat(`${filePath}.lock`)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("持续 EPERM 时在等待上限后抛出原始 EPERM，不改写成锁超时", async () => {
    setPlatform("win32");
    const filePath = await createTargetPath();
    mkdirFault.remaining = Number.POSITIVE_INFINITY;

    await expect(acquireFileLock(filePath, [5], 0, 40)).rejects.toMatchObject({
      code: "EPERM",
      syscall: "mkdir",
    });
    expect(mkdirFault.lockMkdirCalls).toBeGreaterThan(1);
  });

  it("调用方不允许重试时立即抛出原始 EPERM", async () => {
    setPlatform("win32");
    const filePath = await createTargetPath();
    mkdirFault.remaining = 1;

    await expect(acquireFileLock(filePath, [], 0, 10_000)).rejects.toMatchObject({
      code: "EPERM",
    });
    expect(mkdirFault.lockMkdirCalls).toBe(1);
  });
});

describe("acquireFileLock 在 POSIX 上遇到 mkdir 权限错误", () => {
  it.each(["linux", "darwin"] as const)("%s 上 EPERM 是持久权限问题，立即抛出不等待", async (platform) => {
    setPlatform(platform);
    const filePath = await createTargetPath();
    mkdirFault.remaining = 1;

    await expect(withFileLock(filePath, async () => "unreachable")).rejects.toMatchObject({
      code: "EPERM",
    });
    expect(mkdirFault.lockMkdirCalls).toBe(1);
  });
});
