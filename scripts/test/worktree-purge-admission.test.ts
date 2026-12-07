import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { TaskIndexRepo } from "../../packages/services/src/session/taskIndexRepo.ts";
import { createZCodeTaskServiceAdapter } from "../../packages/services/src/zcode-agent/zcodeTaskServiceAdapter.ts";
import { setDataBaseDir } from "../../packages/services/src/paths.ts";
import { SqliteSessionStore } from "../../apps/zcode-cli/packages/adapters/src/storage/session-store/sqlite-session-store.ts";
import {
  executeSessionDeletionWith,
  previewSessionDeletionWith,
  type SessionDeletionHost,
} from "../../apps/zcode-cli/packages/bootstrap/src/zcode-protocol/session-data/permanent-deletion.ts";

it("worktree removed after preview releases Host reservation; lost execution response retains it", async () => {
  const root = await mkdtemp(join(tmpdir(), "worktree-admission-"));
  setDataBaseDir(root);
  const project = join(root, "repo"),
    wt = join(root, ".zcode", "worktrees", "abcd", "repo");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root });
  const hostRepo = new TaskIndexRepo(undefined, undefined, join(root, "host.sqlite"));
  const store = await SqliteSessionStore.open({ dbPath: join(root, "cli.sqlite") });
  try {
    git("init", "-q", project);
    git(
      "-C",
      project,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--allow-empty",
      "-qm",
      "init",
    );
    git("-C", project, "worktree", "add", "--detach", wt);
    const task = { workspacePath: project, taskId: "legacy" };
    await store.createSession({
      id: "legacy" as never,
      projectID: "legacy" as never,
      slug: "legacy",
      directory: wt,
      title: "history",
      version: "1",
    });
    const db = await hostRepo.getOrganizationDatabase();
    db.prepare(
      "insert into tasks(workspace_key,workspace_path,task_id,title,created_at,updated_at,archived,meta_json) values(?,?,'legacy','history',1,1,1,?)",
    ).run(
      project,
      project,
      JSON.stringify({ ...task, title: "history", createdAt: 1, updatedAt: 1, mode: "build" }),
    );
    const host: SessionDeletionHost = {
      store,
      env: { ZCODE_DATA_BASE_DIR: root },
      files: {
        listSessionFiles: async () => [],
        removeSession: async () => {},
      } as SessionDeletionHost["files"],
      busy: () => false,
      release: async () => {},
      forget: () => {},
    };
    let loseResponse = false;
    const inertEvent = () => ({ dispose() {} });
    const adapter = createZCodeTaskServiceAdapter({
      taskIndexRepo: hostRepo,
      taskIndexSyncer: {
        onSessionTerminalEvent: inertEvent,
        onSessionReadyEvent: inertEvent,
        emitWorkspaceTaskListChanged() {},
      } as never,
      zcodeAgentService: {
        executeSessionDeletion: async (
          params: Parameters<typeof executeSessionDeletionWith>[1],
        ) => {
          const result = await executeSessionDeletionWith(host, params);
          if (loseResponse) throw new Error("lost response");
          return result;
        },
      } as never,
    });
    const preview = () =>
      previewSessionDeletionWith(host, {
        sessionId: "legacy",
        workspace: { workspacePath: project },
      });
    const execute = (revision: string) =>
      adapter.permanentlyDeleteArchivedTask({ ...task, revision, operationId: "op" });
    const { revision } = await preview();
    git("-C", project, "worktree", "remove", wt);
    assert.equal((await execute(revision)).reason, "identity-mismatch");
    assert.equal(db.prepare("select state from task_purge").get(), undefined);
    assert.equal((await store.getSession("legacy" as never))?.title, "history");
    await hostRepo.updateTaskState({ ...task, patch: { archived: false } });
    assert.equal(await hostRepo.isTaskArchived(task), false);
    db.exec("update tasks set archived=1 where task_id='legacy'");
    git("-C", project, "worktree", "add", "--detach", wt);
    const retry = await preview();
    loseResponse = true;
    await assert.rejects(execute(retry.revision), /lost response/);
    assert.equal(db.prepare("select state from task_purge").get()?.state, "pending");
    await assert.rejects(hostRepo.updateTaskState({ ...task, patch: { archived: false } }));
    loseResponse = false;
    assert.equal((await execute(retry.revision)).status, "deleted");
    assert.equal(db.prepare("select state from task_purge").get()?.state, "deleted");
  } finally {
    store.close();
    hostRepo.close();
    setDataBaseDir(null);
    await rm(root, { recursive: true, force: true });
  }
});
