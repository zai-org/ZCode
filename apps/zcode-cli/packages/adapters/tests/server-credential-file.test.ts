import { link } from "node:fs/promises";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createLegacyServerCredentialCipher,
  createServerCredentialCipher,
  createSystemCredentialCipher,
  prepareServerCredentialFile,
  resolveServerCredentialFile,
} from "@zcode/shared/credential-security";

// 只替换 link，用于在密钥发布这一步注入失败；其余文件操作保持真实。
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, link: vi.fn(actual.link) };
});

const dirs: string[] = [];
afterEach(async () => {
  vi.mocked(link).mockReset();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** 模拟同机 Desktop 已把共享库固定为系统库来源的 HOME。 */
async function setup(options: { pinOs?: boolean } = {}) {
  const home = await mkdtemp(join(tmpdir(), "zcode-server-credential-file-"));
  dirs.push(home);
  const sharedDir = join(home, ".zcode", "v2");
  await mkdir(sharedDir, { recursive: true });
  if (options.pinOs ?? true) {
    await writeFile(join(sharedDir, "credential-source"), "os\n", { mode: 0o600 });
  }
  const serverRoot = join(home, ".zcode", "server");
  await mkdir(serverRoot, { recursive: true });
  return {
    serverRoot,
    serverDir: join(serverRoot, "credentials"),
    sharedFilePath: join(sharedDir, "credentials.json"),
    serverFilePath: join(serverRoot, "credentials", "credentials.json"),
  };
}

function countingKeyStore() {
  const calls = { get: 0, set: 0 };
  return {
    calls,
    keyStore: {
      get: async () => {
        calls.get++;
        return null;
      },
      set: async () => {
        calls.set++;
      },
    },
  };
}

const posixOnly = process.platform === "win32" || process.getuid?.() === 0 ? it.skip : it;

describe("Server-owned credential file (ZCT-2120452663971209216)", () => {
  it("publishes the Server-owned directory with its private key and keeps it on re-prepare", async () => {
    const layout = await setup();
    await expect(prepareServerCredentialFile({ ...layout, env: {} })).resolves.toBe(
      layout.serverFilePath,
    );
    const secret = await readFile(join(layout.serverDir, "credential-secret"), "utf8");
    if (process.platform !== "win32") {
      expect((await stat(layout.serverDir)).mode & 0o777).toBe(0o700);
      expect((await stat(join(layout.serverDir, "credential-secret"))).mode & 0o777).toBe(0o600);
    }
    // 临时发布目录不残留。
    expect((await readdir(layout.serverRoot)).filter((name) => name.endsWith(".tmp"))).toEqual([]);

    await expect(prepareServerCredentialFile({ ...layout, env: {} })).resolves.toBe(
      layout.serverFilePath,
    );
    expect(await readFile(join(layout.serverDir, "credential-secret"), "utf8")).toBe(secret);
    await expect(resolveServerCredentialFile(layout)).resolves.toBe(layout.serverFilePath);
  });

  it("does not expose a Server-owned directory without a key when key publication fails", async () => {
    const layout = await setup();
    vi.mocked(link).mockRejectedValueOnce(Object.assign(new Error("injected"), { code: "EIO" }));
    await expect(prepareServerCredentialFile({ ...layout, env: {} })).rejects.toThrow("injected");

    // 不经准备直接启动的 Core 不能选中无密钥的自有库，也不能访问系统库。
    const picked = await resolveServerCredentialFile(layout);
    expect(picked).toBe(layout.sharedFilePath);
    const { calls, keyStore } = countingKeyStore();
    if (picked === layout.serverFilePath) {
      await createServerCredentialCipher({ filePath: picked, env: {}, keyStore }).catch(() => {});
    }
    expect(calls).toEqual({ get: 0, set: 0 });

    // 失败后可重试，之后稳定使用同一文件密钥。
    await expect(prepareServerCredentialFile({ ...layout, env: {} })).resolves.toBe(
      layout.serverFilePath,
    );
    const secret = await readFile(join(layout.serverDir, "credential-secret"), "utf8");
    const cipher = await createServerCredentialCipher({
      filePath: layout.serverFilePath,
      env: {},
      keyStore,
    });
    await cipher.encrypt("value");
    expect(calls).toEqual({ get: 0, set: 0 });
    await prepareServerCredentialFile({ ...layout, env: {} });
    expect(await readFile(join(layout.serverDir, "credential-secret"), "utf8")).toBe(secret);
  });

  it("keeps a shared store that the explicit Server secret can read", async () => {
    const layout = await setup();
    const env = { ZCODE_CREDENTIAL_SECRET: "e".repeat(40) };
    const writer = createSystemCredentialCipher({
      filePath: layout.sharedFilePath,
      env,
      keyStore: countingKeyStore().keyStore,
    });
    await writeFile(
      layout.sharedFilePath,
      JSON.stringify({ "mcp:oauth:example": await writer.encrypt("token") }),
      { mode: 0o600 },
    );

    await expect(prepareServerCredentialFile({ ...layout, env })).resolves.toBe(
      layout.sharedFilePath,
    );
    await expect(stat(layout.serverDir)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(resolveServerCredentialFile(layout)).resolves.toBe(layout.sharedFilePath);
  });

  it("still isolates an explicit-secret host whose shared store holds no Server-readable v2 data", async () => {
    const layout = await setup();
    const env = { ZCODE_CREDENTIAL_SECRET: "e".repeat(40) };
    await expect(prepareServerCredentialFile({ ...layout, env })).resolves.toBe(
      layout.serverFilePath,
    );
    // 自有目录总有文件密钥：去掉显式配置后也不会落到系统库。
    await expect(stat(join(layout.serverDir, "credential-secret"))).resolves.toBeTruthy();
  });

  // ZCT-2125046248573526016：同机 Desktop 在系统库不可用时用私有文件密钥写入 v2:env，不留 os 标记。
  // 已安装 Server 早于 v2 时，这些 v2 不是它写的，它托管的候选 Core 会拒绝启动。
  describe("installed Server that predates v2", () => {
    /** 模拟同机 Desktop 的文件密钥回退结果：共享目录只有 credential-secret 与 v2:env 密文。 */
    async function setupFileKeyShared() {
      const layout = await setup({ pinOs: false });
      await writeFile(join(layout.sharedFilePath, "..", "credential-secret"), "s".repeat(43), {
        mode: 0o600,
      });
      const writer = createSystemCredentialCipher({
        filePath: layout.sharedFilePath,
        env: {},
        keyStore: countingKeyStore().keyStore,
      });
      const value = await writer.encrypt("token");
      expect(value.startsWith("enc:v2:env:")).toBe(true);
      await writeFile(layout.sharedFilePath, JSON.stringify({ "mcp:oauth:example": value }), {
        mode: 0o600,
      });
      return layout;
    }

    /** 旧 Supervisor 托管的候选 Core 的凭据启动步骤：按同一事实选文件，再建兼容 cipher。 */
    async function startCandidateCore(layout: Awaited<ReturnType<typeof setup>>) {
      const filePath = await resolveServerCredentialFile(layout);
      await createLegacyServerCredentialCipher({ filePath, env: {} });
      return filePath;
    }

    it("isolates the Server so the update candidate Core can start", async () => {
      const layout = await setupFileKeyShared();
      const shared = await readFile(layout.sharedFilePath, "utf8");

      await expect(
        prepareServerCredentialFile({ ...layout, env: {}, candidateHostedByPreV2Owner: true }),
      ).resolves.toBe(layout.serverFilePath);
      await expect(startCandidateCore(layout)).resolves.toBe(layout.serverFilePath);
      // 共享库字节不变，自有目录带文件密钥。
      expect(await readFile(layout.sharedFilePath, "utf8")).toBe(shared);
      await expect(stat(join(layout.serverDir, "credential-secret"))).resolves.toBeTruthy();
    });

    it("isolates even when an explicit secret could read the shared v2 data", async () => {
      const layout = await setup({ pinOs: false });
      const env = { ZCODE_CREDENTIAL_SECRET: "e".repeat(40) };
      const writer = createSystemCredentialCipher({
        filePath: layout.sharedFilePath,
        env,
        keyStore: countingKeyStore().keyStore,
      });
      await writeFile(
        layout.sharedFilePath,
        JSON.stringify({ "mcp:oauth:example": await writer.encrypt("token") }),
        { mode: 0o600 },
      );

      await expect(
        prepareServerCredentialFile({ ...layout, env, candidateHostedByPreV2Owner: true }),
      ).resolves.toBe(layout.serverFilePath);
    });

    it("keeps the shared store when it holds no v2 data", async () => {
      const layout = await setup({ pinOs: false });
      await writeFile(layout.sharedFilePath, JSON.stringify({ legacy: "enc:v1:AAAA" }), {
        mode: 0o600,
      });

      await expect(
        prepareServerCredentialFile({ ...layout, env: {}, candidateHostedByPreV2Owner: true }),
      ).resolves.toBe(layout.sharedFilePath);
      await expect(stat(layout.serverDir)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(startCandidateCore(layout)).resolves.toBe(layout.sharedFilePath);
    });

    it("keeps the shared store for a Server that already reads v2", async () => {
      const layout = await setupFileKeyShared();

      await expect(prepareServerCredentialFile({ ...layout, env: {} })).resolves.toBe(
        layout.sharedFilePath,
      );
      await expect(stat(layout.serverDir)).rejects.toMatchObject({ code: "ENOENT" });
    });
  });

  it("refuses to change the credential store when the Server-owned path is not a directory", async () => {
    const layout = await setup();
    await writeFile(layout.serverDir, "not a directory");
    await expect(resolveServerCredentialFile(layout)).rejects.toThrow();
    await expect(prepareServerCredentialFile({ ...layout, env: {} })).rejects.toThrow();
  });

  posixOnly("refuses to change the credential store when the Server root is unreadable", async () => {
    const layout = await setup();
    await prepareServerCredentialFile({ ...layout, env: {} });
    await chmod(layout.serverRoot, 0o000);
    try {
      await expect(resolveServerCredentialFile(layout)).rejects.toMatchObject({ code: "EACCES" });
    } finally {
      await chmod(layout.serverRoot, 0o700);
    }
  });
});
