// 受管 worktree 远程 E2E 的 Source Server Core（docs/git/worktree.md §3.13，WT-47～WT-49）。
// 与 virtual-project/server.ts 相同，用同一个 createServerHostServices 装配；隔离 HOME 就是"远端设备"的
// 数据根目录，受管根目录是 <HOME>/.zcode/worktrees。项目 root 是一个有基线提交的 Git 仓库。
// stdin 命令 dispose-runtime 卸载该项目的 CLI runtime，下一次打开任务即冷恢复（WT-48）。
import { execFile } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  IProjectService,
  ISourceServerWorkspaceService,
  IZCodeAgentService,
} from "@zcode/services";
import { createServerHostServices, disposeServiceResourcesAndWait } from "@zcode/services/node";
import {
  buildServerRemoteWorkspaceIdentity,
  remoteHostIdFromWorkspaceIdentity,
} from "@zcode/shared";
import { createCoreHttpServer } from "../../../../../zcode-server-cli/src/server-core/http.js";

const execGit = promisify(execFile);
const testHome = process.env.HOME;
if (!testHome || basename(testHome) !== "worktree-core")
  throw new Error("isolated worktree Core HOME required");
const serverId = "e2e-managed-worktree-core";
const hostId = remoteHostIdFromWorkspaceIdentity(
  buildServerRemoteWorkspaceIdentity({ serverId, workspacePath: "/" }),
)!;

const root = join(testHome, "work", "repo");
const baselineFile = join(".zcode-e2e", "managed-worktree", "baseline.md");
await mkdir(join(root, ".zcode-e2e", "managed-worktree"), { recursive: true });
const git = async (...args: string[]) => await execGit("git", args, { cwd: root });
await git("init", "-q", "-b", "main");
await git("config", "user.email", "zcode-e2e@example.invalid");
await git("config", "user.name", "ZCode E2E");
await writeFile(join(root, baselineFile), "baseline\n", "utf8");
await git("add", baselineFile);
await git("commit", "-qm", "test: remote worktree baseline");

const { services, workspaceIdentityMapper, migrationFailedPathCount } =
  await createServerHostServices({
    sourceServerId: serverId,
    providerProvisioningTargetEnabled: true,
    zcodeBuiltinProviderConfigFilePath: resolve("../../config/provider/zcode-builtin.json"),
  });
const agentService = services.get(IZCodeAgentService);
// 冷恢复证据：runtime 换代（WT-48）。
agentService.onAgentRuntimeLifecycle?.((event) => {
  if (event.workspacePath === root)
    process.stdout.write(
      `E2E_WT_RUNTIME ${JSON.stringify({
        state: event.state,
        identity: event.runtimeIdentity.identity,
      })}\n`,
    );
});
const project = await services
  .get(IProjectService)
  .saveProject({ name: "E2E_WT_REMOTE", roots: [root], primaryRoot: root });
const server = await createCoreHttpServer(services, {
  host: "127.0.0.1",
  port: 0,
  serverId,
  workspaceIdentityMapper,
  migrationFailedPathCount,
});
process.stdout.write(
  `E2E_WT_CORE_READY ${JSON.stringify({
    port: server.port,
    serverId,
    hostId,
    projectId: project.id,
    root,
  })}\n`,
);
process.on("SIGTERM", () => {
  void (async () => {
    await server.close();
    await disposeServiceResourcesAndWait(services);
    process.exit(0);
  })();
});

const commands = createInterface({ input: process.stdin });
commands.on("line", (command) => {
  if (command !== "dispose-runtime") return;
  void (async () => {
    const { canonicalWorkspaceKey } = await services
      .get(ISourceServerWorkspaceService)
      .resolveWorkspace({ workspacePath: root });
    await agentService.disposeWorkspace({
      workspacePath: root,
      workspaceIdentity: canonicalWorkspaceKey,
    });
    process.stdout.write("E2E_WT_DISPOSED\n");
  })().catch((error: unknown) => {
    process.stderr.write(String(error));
    process.exitCode = 1;
  });
});
