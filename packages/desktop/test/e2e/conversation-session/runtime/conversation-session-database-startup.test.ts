import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, open, readdir, rename, rm, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect } from "expect-webdriverio";
import {
  getE2EAppDataPaths,
  quitElectronAppGracefully,
  clearAppData,
} from "#e2e/helpers/desktop-app";
import { prepareV4ConversationE2E } from "#e2e/helpers/v4-conversation";
import { reloadE2EElectronServiceBridge } from "#e2e/helpers/e2e-electron-service-lifecycle";
import { reloadElectronSessionPreservingBrowserProfile } from "#e2e/helpers/e2e-electron-reload";

// GLOBALDB-02/08/11：真实 DB 写锁作为屏障，不用伪造 renderer migrationReady。
describe("global database migration startup gate", () => {
  after(async () => {
    await clearAppData();
  });

  it("旧库被另一连接占用时持续显示等待；窗口 reload 不放行；COMMIT 后迁移并进入", async function () {
    this.timeout(180_000);
    await prepareV4ConversationE2E();
    await quitElectronAppGracefully();
    const dbPath = join(getE2EAppDataPaths().storageRoot, "cli", "db", "db.sqlite");
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("PRAGMA foreign_keys=ON");
      db.prepare(
        "INSERT INTO session(id,project_id,slug,directory,title,version,time_created,time_updated) VALUES(?,?,?,?,?,?,?,?)",
      ).run(
        "E2E_DBSTART",
        "project",
        "migration",
        getE2EAppDataPaths().workspace,
        "迁移保留正文",
        "old",
        1,
        2,
      );
      db.prepare(
        "INSERT INTO message(id,session_id,time_created,time_updated,data,sequence) VALUES(?,?,?,?,?,?)",
      ).run(
        "E2E_DBSTART_USER",
        "E2E_DBSTART",
        1,
        2,
        JSON.stringify({
          role: "user",
          model: { providerID: "custom", modelID: "fixture", variant: "high" },
        }),
        1,
      );
      // 只回退本用例要验证的三条迁移。0025_session_permanent_deletion 用裸
      // create table/create trigger（无 apply 守卫、无 IF NOT EXISTS），在已迁移的库上
      // 重放会报 "table session_purge already exists"，让启动门永久停在 sql_failed。
      // 产品契约（shared/src/sqlite-migrations/contract.ts）不要求迁移可重放，
      // 所以这里按确切的迁移 id 删除，而不是删掉全部 >= '0020'。
      db.exec(`DELETE FROM schema_migration WHERE id IN (
        '0020_provider_model_selection',
        '0021_official_glm_selection',
        '0022_backfilled_session_reasoning'
      ); BEGIN IMMEDIATE`);
      await browser.reloadSession();
      await reloadE2EElectronServiceBridge(browser);
      const loading = await $('[data-testid="database-startup-status"]');
      await loading.waitForDisplayed({ timeout: 60_000 });
      await expect(loading).toHaveAttribute("data-database-phase", "waiting_for_lock");
      await expect($('[contenteditable="true"]')).not.toBeDisplayed();
      await browser.saveScreenshot(
        join(process.env.ZCODE_E2E_ARTIFACT_DIR ?? process.cwd(), "database-waiting.png"),
      );
      await browser.refresh();
      await $('[data-testid="database-startup-status"]').waitForDisplayed({ timeout: 30_000 });
      await expect($('[data-testid="database-startup-status"]')).toHaveAttribute(
        "data-database-phase",
        "waiting_for_lock",
      );
      if (
        db.prepare("SELECT 1 FROM schema_migration WHERE id='0020_provider_model_selection'").get()
      )
        throw new Error("迁移在持锁期间错误完成");
      db.exec("COMMIT");
      await $('[data-testid="database-startup-status"]').waitForDisplayed({
        reverse: true,
        timeout: 60_000,
      });
      await browser.waitUntil(
        async () =>
          Boolean(
            db
              .prepare(
                "SELECT 1 FROM schema_migration WHERE id='0022_backfilled_session_reasoning'",
              )
              .get(),
          ),
        { timeout: 30_000 },
      );
      const row = db.prepare("SELECT data FROM message WHERE id='E2E_DBSTART_USER'").get();
      const data = JSON.parse(String(row?.data));
      if (data.model?.providerID !== "custom" || data.modelSelection?.modelId !== "fixture")
        throw new Error("迁移未保留旧字段或生成新选择");
    } finally {
      if (db.isTransaction) db.exec("ROLLBACK");
      db.close();
    }
  });

  it("SILENTDB-01/GLOBALDB-01/08：已迁移重启全程无正文，等锁仍不挂载业务 Root", async function () {
    this.timeout(180_000);
    await prepareV4ConversationE2E();
    await quitElectronAppGracefully();
    const db = new DatabaseSync(join(getE2EAppDataPaths().appDataDir, "tasks-index.sqlite"));
    const before = db.prepare("SELECT * FROM tasks_schema_migration ORDER BY id").all();
    try {
      db.exec("BEGIN IMMEDIATE");
      await browser.reloadSession();
      await reloadE2EElectronServiceBridge(browser);
      const logo = await $('[data-testid="root-startup-loading"]');
      await logo.waitForDisplayed({ timeout: 60_000 });
      await expect($('[data-testid="database-startup-silent"]')).toHaveAttribute(
        "data-database-phase",
        "waiting_for_lock",
      );
      await expect($('[data-testid="database-startup-status"]')).not.toExist();
      await expect(logo).toHaveText("");
      await expect($('[contenteditable="true"]')).not.toBeDisplayed();
      await browser.refresh();
      await expect($('[data-testid="database-startup-silent"]')).toHaveAttribute(
        "data-database-phase",
        "waiting_for_lock",
      );
      await expect($('[data-testid="database-startup-status"]')).not.toExist();
      // 在释放锁前观察后续所有 DOM 变更，不能只在最终主界面断言文字消失。
      await browser.execute(() => {
        const runtime = window as Window & {
          __startupTextSeen?: boolean;
          __startupObserver?: MutationObserver;
        };
        runtime.__startupTextSeen = false;
        const check = (node: Node) => {
          if (!(node instanceof Element)) return;
          if (
            node.matches('[data-testid="database-startup-status"]') ||
            node.querySelector('[data-testid="database-startup-status"]')
          )
            runtime.__startupTextSeen = true;
        };
        runtime.__startupObserver = new MutationObserver((records) => {
          for (const record of records) for (const node of record.addedNodes) check(node);
        });
        runtime.__startupObserver.observe(document.documentElement, {
          childList: true,
          subtree: true,
        });
      });
      db.exec("COMMIT");
      await $('[contenteditable="true"]').waitForDisplayed({ timeout: 60_000 });
      const textSeen = await browser.execute(() => {
        const runtime = window as Window & {
          __startupTextSeen?: boolean;
          __startupObserver?: MutationObserver;
        };
        runtime.__startupObserver?.disconnect();
        return runtime.__startupTextSeen;
      });
      if (textSeen) throw new Error("无待执行迁移时曾展示启动正文");
      if (
        JSON.stringify(db.prepare("SELECT * FROM tasks_schema_migration ORDER BY id").all()) !==
        JSON.stringify(before)
      )
        throw new Error("重启改变了已完成迁移账本");
    } finally {
      if (db.isTransaction) db.exec("ROLLBACK");
      db.close();
    }
  });

  it("GLOBALDB-11/12：真实打开失败显示诊断；修复后由用户点击重试", async function () {
    this.timeout(180_000);
    await prepareV4ConversationE2E();
    await quitElectronAppGracefully();
    const path = join(getE2EAppDataPaths().appDataDir, "tasks-index.sqlite");
    const backup = `${path}.e2e-before`;
    await rename(path, backup);
    let moved = true;
    try {
      await mkdir(path);
      await browser.reloadSession();
      await reloadE2EElectronServiceBridge(browser);
      const loading = await $('[data-testid="database-startup-status"]');
      await loading.waitForDisplayed({ timeout: 60_000 });
      await expect(loading).toHaveAttribute("data-phase", "failed");
      await expect($('[contenteditable="true"]')).not.toBeDisplayed();
      await expect($('[data-testid="database-startup-retry"]')).toBeDisplayed();
      await expect($('[data-testid="database-startup-export-logs"]')).toBeDisplayed();
      await rm(path, { recursive: true });
      await rename(backup, path);
      moved = false;
      await expect(loading).toHaveAttribute("data-phase", "failed");
      await $('[data-testid="database-startup-retry"]').click();
      await loading.waitForDisplayed({ reverse: true, timeout: 60_000 });
    } finally {
      if (moved) {
        await rm(path, { recursive: true, force: true });
        await rename(backup, path);
      }
    }
  });
  it("GLOBALDB-27：已 ready 的 Host 退出后，刷新必须等待新 Host 完成准备", async function () {
    this.timeout(180_000);
    await prepareV4ConversationE2E();
    const db = new DatabaseSync(join(getE2EAppDataPaths().appDataDir, "tasks-index.sqlite"));
    try {
      db.exec("BEGIN IMMEDIATE");
      const pid = await browser.electron.execute((electron) => {
        const hosts = electron.app
          .getAppMetrics()
          .filter((metric) => metric.name?.startsWith("zcode-host"));
        if (hosts.length !== 1) throw new Error("此隔离用例必须只有一个窗口 Host");
        const pid = hosts[0]!.pid;
        process.kill(pid, "SIGKILL");
        return pid;
      });
      await browser.waitUntil(
        async () =>
          browser.electron.execute(
            (electron, previousPid) =>
              !electron.app.getAppMetrics().some((metric) => metric.pid === previousPid),
            pid,
          ),
        { timeout: 30_000 },
      );
      await browser.refresh();
      const loading = await $('[data-testid="root-startup-loading"]');
      await loading.waitForDisplayed({ timeout: 60_000 });
      await expect($('[data-testid="database-startup-silent"]')).toHaveAttribute(
        "data-database-phase",
        "waiting_for_lock",
      );
      await expect($('[data-testid="database-startup-status"]')).not.toExist();
      await expect($('[contenteditable="true"]')).not.toBeDisplayed();
      db.exec("COMMIT");
      await loading.waitForDisplayed({ reverse: true, timeout: 60_000 });
    } finally {
      if (db.isTransaction) db.exec("ROLLBACK");
      db.close();
    }
  });

  for (const boundary of ["before-commit", "after-commit"] as const) {
    it(`GLOBALDB-29: cold Desktop admission after SIGKILL of a tasks-index fixture writer (${boundary})`, async function () {
      this.timeout(180_000);
      await prepareV4ConversationE2E({ skipProvider: true });
      const paths = getE2EAppDataPaths();
      const databasePath = join(paths.appDataDir, "tasks-index.sqlite");
      const taskId = `E2E_GLOBALDB_29_${boundary}`;
      await reloadElectronSessionPreservingBrowserProfile(browser, {
        afterElectronProcessExit: () =>
          killTasksIndexWalWriter(databasePath, paths.workspace, taskId, boundary),
      });

      // 不先打开或清理数据库；让真实 Desktop/Host 冷启动先处理崩溃留下的 WAL。
      await $('[contenteditable="true"]').waitForDisplayed({ timeout: 60_000 });
      await expect($('[data-testid="database-startup-status"]')).not.toExist();
      const db = new DatabaseSync(databasePath, { readOnly: true });
      try {
        const row = db.prepare("SELECT title FROM tasks WHERE task_id = ?").get(taskId);
        if (boundary === "before-commit") {
          expect(row).toBeUndefined();
        } else {
          expect(row?.title).toBe(taskId);
        }
      } finally {
        db.close();
      }
    });
  }

  it("GLOBALDB-30: cold startup repairs only the known secondary index and preserves task records", async function () {
    this.timeout(180_000);
    await prepareV4ConversationE2E({ skipProvider: true });
    const paths = getE2EAppDataPaths();
    const databasePath = join(paths.appDataDir, "tasks-index.sqlite");
    const walTaskId = "E2E_GLOBALDB_30_WAL";
    let filesBefore: string[] = [];
    let mainInode: { dev: bigint; ino: bigint } | undefined;
    await reloadElectronSessionPreservingBrowserProfile(browser, {
      afterElectronProcessExit: async () => {
        await seedTasksIndexAndCorruptPage(databasePath, paths.workspace, repairableTaskIndex);
        const db = new DatabaseSync(databasePath, { readOnly: true });
        try {
          expect(db.prepare("PRAGMA quick_check").get()?.quick_check).toBe("ok");
          const diagnostics = db
            .prepare("PRAGMA integrity_check")
            .all()
            .map((row) => row.integrity_check);
          const missing = new RegExp(`^row \\d+ missing from index ${repairableTaskIndex}$`);
          expect(
            diagnostics.some((entry) => typeof entry === "string" && missing.test(entry)),
          ).toBe(true);
          // SQLite 版本不同，缺项也可能再报告一次索引总数错误。
          expect(
            diagnostics.every(
              (entry) =>
                typeof entry === "string" &&
                (missing.test(entry) ||
                  entry === `wrong # of entries in index ${repairableTaskIndex}`),
            ),
          ).toBe(true);
          expect(readRecoveryFixtureTasks(db)).toEqual([recoveryFixtureTask]);
        } finally {
          db.close();
        }
        filesBefore = await listRecoveryFixtureFiles(paths);
        const { dev, ino } = await stat(databasePath, { bigint: true });
        mainInode = { dev, ino };
        // 真实独立写者提交后在退出屏障被终止，留下非空 WAL；此后测试不再开库，避免先行检查点。
        await killTasksIndexWalWriter(databasePath, paths.workspace, walTaskId, "after-commit");
      },
    });

    await $('[contenteditable="true"]').waitForDisplayed({ timeout: 60_000 });
    await expect($('[data-testid="database-startup-status"]')).not.toExist();
    await expect($('[role="dialog"]')).not.toExist();
    const db = new DatabaseSync(databasePath, { readOnly: true });
    try {
      expect(db.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
      expect(readRecoveryFixtureTasks(db)).toEqual([
        recoveryFixtureTask,
        {
          task_id: walTaskId,
          title: walTaskId,
          meta_json: JSON.stringify({ fixture: "x".repeat(256 * 1024) }),
        },
      ]);
      expect(
        db
          .prepare(`SELECT task_id FROM tasks INDEXED BY ${repairableTaskIndex}
          WHERE workspace_key = ? AND deleted = 0`)
          .get(recoveryFixtureTask.task_id)?.task_id,
      ).toBe(recoveryFixtureTask.task_id);
    } finally {
      db.close();
    }
    const { dev, ino } = await stat(databasePath, { bigint: true });
    expect({ dev, ino }).toEqual(mainInode);
    expect(await listRecoveryFixtureFiles(paths)).toEqual(filesBefore);
  });

  it("GLOBALDB-28：历史项目父目录变成文件，不阻断默认数据库准备", async function () {
    this.timeout(180_000);
    await prepareV4ConversationE2E();
    await quitElectronAppGracefully();
    const paths = getE2EAppDataPaths();
    const caseRoot = join(paths.workspace, ".zcode-e2e", "database-startup-invalid-project");
    const parent = join(caseRoot, "former-parent");
    const project = join(parent, "old-project");
    const settingsPath = join(paths.appDataDir, "setting.json");
    const original = await readFile(settingsPath, "utf8");
    await mkdir(project, { recursive: true });
    const settings = JSON.parse(original);
    settings.recentProjects = [project];
    await writeFile(settingsPath, JSON.stringify(settings));
    await rename(parent, parent + ".backup");
    await writeFile(parent, "the previous directory was replaced");
    try {
      await browser.reloadSession();
      await reloadE2EElectronServiceBridge(browser);
      await $('[data-testid="database-startup-status"]').waitForDisplayed({
        reverse: true,
        timeout: 60_000,
      });
      await $('[contenteditable="true"]').waitForDisplayed({ timeout: 60_000 });
    } finally {
      await quitElectronAppGracefully();
      await writeFile(settingsPath, original);
      await rm(caseRoot, { recursive: true, force: true });
    }
  });

  it("GLOBALDB-30: cold startup diagnoses main-table b-tree damage without replacing or backing up the database", async function () {
    this.timeout(180_000);
    // 上一用例退出了 Electron；重开后再用真实进程退出屏障注入损坏。此用例最后执行，不复用坏库。
    await browser.reloadSession();
    await reloadE2EElectronServiceBridge(browser);
    await prepareV4ConversationE2E({ skipProvider: true });
    const paths = getE2EAppDataPaths();
    const databasePath = join(paths.appDataDir, "tasks-index.sqlite");
    let snapshot: { bytes: Buffer; dev: bigint; ino: bigint; files: string[] } | undefined;
    await reloadElectronSessionPreservingBrowserProfile(browser, {
      afterElectronProcessExit: async () => {
        await seedTasksIndexAndCorruptPage(databasePath, paths.workspace, "tasks");
        const db = new DatabaseSync(databasePath, { readOnly: true });
        try {
          expect(() => readRecoveryFixtureTasks(db)).toThrow(/malformed/);
        } finally {
          db.close();
        }
        const { dev, ino } = await stat(databasePath, { bigint: true });
        snapshot = {
          dev,
          ino,
          bytes: await readFile(databasePath),
          files: await listRecoveryFixtureFiles(paths),
        };
      },
    });

    const diagnosis = await $('[data-testid="database-startup-status"][data-phase="failed"]');
    await diagnosis.waitForDisplayed({ timeout: 60_000 });
    await expect(diagnosis).toHaveAttribute("data-error-code", "corrupt");
    await expect($('[contenteditable="true"]')).not.toBeDisplayed();
    await expect($('[data-testid="database-startup-export-logs"]')).toBeDisplayed();
    await expect($('[data-testid="database-startup-retry"]')).not.toExist();
    const { dev, ino } = await stat(databasePath, { bigint: true });
    expect({
      dev,
      ino,
      bytes: await readFile(databasePath),
      files: await listRecoveryFixtureFiles(paths),
    }).toEqual(snapshot);
  });
});

const repairableTaskIndex = "idx_tasks_workspace_archived_updated";
const recoveryFixtureTask = {
  task_id: "E2E_GLOBALDB_30_MAIN",
  title: "fixture from authoritative task table",
  meta_json: JSON.stringify({ fixture: "preserve these bytes" }),
};

function readRecoveryFixtureTasks(db: DatabaseSync) {
  return db
    .prepare(
      "SELECT task_id, title, meta_json FROM tasks NOT INDEXED WHERE task_id GLOB 'E2E_GLOBALDB_30_*' ORDER BY task_id",
    )
    .all();
}

async function seedTasksIndexAndCorruptPage(
  path: string,
  workspace: string,
  objectName: string,
): Promise<void> {
  const db = new DatabaseSync(path);
  let pageOffset: number;
  let pageSize: number;
  const taskId = objectName === "tasks" ? "E2E_GLOBALDB_30_BAD_MAIN" : recoveryFixtureTask.task_id;
  try {
    db.prepare(`INSERT INTO tasks(workspace_key,workspace_path,task_id,title,host_id,created_at,updated_at,meta_json)
      VALUES(?,?,?,?, 'local', 1, 1, ?)`).run(
      taskId,
      workspace,
      taskId,
      recoveryFixtureTask.title,
      recoveryFixtureTask.meta_json,
    );
    const root = db.prepare("SELECT rootpage FROM sqlite_schema WHERE name = ?").get(objectName);
    pageSize = Number(db.prepare("PRAGMA page_size").get()?.page_size);
    expect(Number(root?.rootpage)).toBeGreaterThan(1);
    expect(pageSize).toBeGreaterThan(0);
    pageOffset = (Number(root?.rootpage) - 1) * pageSize;
    expect(db.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
    expect(db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy).toBe(0);
  } finally {
    db.close();
  }
  const file = await open(path, "r+");
  try {
    const header = Buffer.alloc(8);
    expect((await file.read(header, 0, header.length, pageOffset)).bytesRead).toBe(header.length);
    expect(header.readUInt16BE(3)).toBeGreaterThan(0);
    if (objectName === "tasks") {
      expect([0x05, 0x0d]).toContain(header[0]);
      header[0] = 0; // 非法主表页类型，SQLite 必须拒绝读取业务记录。
    } else {
      expect(header[0]).toBe(0x0a);
      // 写入合法的空索引叶，不动主表页；SQLite 只能报索引记录及计数不一致。
      header.fill(0, 1);
      // 页大小为 65536 时，该字段按 SQLite 格式编码为 0。
      header.writeUInt16BE(pageSize % 65536, 5);
    }
    expect((await file.write(header, 0, header.length, pageOffset)).bytesWritten).toBe(
      header.length,
    );
  } finally {
    await file.close();
  }
}

async function listRecoveryFixtureFiles(paths: ReturnType<typeof getE2EAppDataPaths>) {
  const databaseFiles = (await readdir(paths.appDataDir)).filter(
    (name) =>
      /tasks-index|recover|quarantine|backup/i.test(name) &&
      !/^tasks-index\.sqlite-(wal|shm)$/.test(name),
  );
  const backupFiles = await readdir(join(paths.storageRoot, "backup"), { recursive: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    },
  );
  return [
    ...databaseFiles.map((name) => `v2/${name}`),
    ...backupFiles.map((name) => `backup/${name}`),
  ].sort();
}

const tasksIndexWalWriter = String.raw`
  const { DatabaseSync } = require('node:sqlite');
  const [databasePath, workspace, taskId, boundary] = process.argv.slice(1);
  const db = new DatabaseSync(databasePath);
  if (db.prepare('PRAGMA journal_mode').get().journal_mode !== 'wal') {
    throw new Error('Expected the Host tasks-index to use WAL');
  }
  db.exec('PRAGMA wal_autocheckpoint=0; PRAGMA cache_size=3; PRAGMA cache_spill=ON; BEGIN IMMEDIATE');
  db.prepare('INSERT INTO tasks(workspace_key,workspace_path,task_id,title,created_at,updated_at,meta_json) VALUES(?,?,?,?,1,1,?)')
    .run(taskId, workspace, taskId, taskId, JSON.stringify({ fixture: 'x'.repeat(256 * 1024) }));
  if (boundary === 'after-commit') db.exec('COMMIT');
  process.on('disconnect', () => process.exit(1));
  process.send({ boundary, inTransaction: db.isTransaction });
`;

async function killTasksIndexWalWriter(
  databasePath: string,
  workspace: string,
  taskId: string,
  boundary: "before-commit" | "after-commit",
): Promise<void> {
  const walPath = `${databasePath}-wal`;
  const walSizeBefore = await stat(walPath).then(
    (wal) => wal.size,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return 0;
      throw error;
    },
  );
  const child = spawn(
    process.execPath,
    [
      "--input-type=commonjs",
      "-e",
      tasksIndexWalWriter,
      "--",
      databasePath,
      workspace,
      taskId,
      boundary,
    ],
    { stdio: ["ignore", "ignore", "inherit", "ipc"] },
  );
  const exited = once(child, "exit");
  try {
    const ready = once(child, "message", { signal: AbortSignal.timeout(15_000) });
    const [message] = await Promise.race([
      ready,
      exited.then(([code, signal]) => {
        throw new Error(`GLOBALDB-29 fixture writer exited before its barrier: ${code}/${signal}`);
      }),
    ]);
    expect(message).toEqual({ boundary, inTransaction: boundary === "before-commit" });
    // 小缓存迫使未提交记录也写出 WAL frame，避免仅测试进程内存里的事务回滚。
    const walSize = (await stat(walPath)).size;
    expect(walSize).toBeGreaterThan(Math.max(32, walSizeBefore));
    expect(child.kill("SIGKILL")).toBe(true);
    expect(await exited).toEqual([null, "SIGKILL"]);
    expect((await stat(walPath)).size).toBe(walSize);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  }
}
