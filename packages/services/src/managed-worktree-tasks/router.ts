// 本机 Window Host 的 worktree router（docs/git/worktree.md §6.1、§8.4）：按 workspaceIdentity 把请求转发到
// worktree 所在设备的 Host，合并各设备的创建记录。router 只转发与合并，创建记录的唯一数据源仍是所在设备
// Host 的内存。设备离线时冻结它最后一份记录；重新上线后用它的当前列表整体替换；设备被移除时删除记录。
import { Emitter, type IDisposable } from "@zcode/rpc";
import {
  parseRemoteWorkspaceIdentity,
  type ManagedWorktreeCreation,
  type ManagedWorktreeCreationSettlement,
} from "@zcode/shared";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import type {
  IManagedWorktreeService,
  StartManagedWorktreeCreationResult,
} from "#src/managed-worktree-tasks/contract.js";

const log = createServiceLogger("managed-worktree");

/** 本机设备的键。远端设备用 sourceServerId，归一后的 sourceServerId 不会是空串。 */
const LOCAL = "";
const SOURCE_OFFLINE_ERROR = "worktree.source-offline";
const SOURCE_OFFLINE: StartManagedWorktreeCreationResult = {
  ok: false,
  error: { code: "source-offline" },
};

export interface ManagedWorktreeRouter extends IManagedWorktreeService {
  /** 设备连接变化后调用：在线且有能力的设备按当前连接订阅，其余远端设备冻结记录。 */
  syncSources(): void;
  /** 设备被移除：删除它的记录。 */
  forgetSource(sourceServerId: string): void;
  dispose(): void;
}

interface DeviceEntry {
  /** 当前订阅的服务；undefined 表示设备离线，记录冻结。 */
  service: IManagedWorktreeService | undefined;
  creations: ManagedWorktreeCreation[];
  subscriptions: IDisposable[];
}

export function createManagedWorktreeRouter(options: {
  local: IManagedWorktreeService;
  /** 在线、且握手声明了 managedWorktrees 能力的远端设备的 worktree 服务，按 sourceServerId。 */
  sources(): ReadonlyMap<string, IManagedWorktreeService>;
}): ManagedWorktreeRouter {
  const changeEmitter = new Emitter<ManagedWorktreeCreation[]>();
  const settleEmitter = new Emitter<ManagedWorktreeCreationSettlement>();
  const devices = new Map<string, DeviceEntry>();

  function snapshot(): ManagedWorktreeCreation[] {
    return [...devices.values()].flatMap((entry) => entry.creations);
  }

  function publish(): void {
    changeEmitter.fire(snapshot());
  }

  function release(entry: DeviceEntry): void {
    entry.service = undefined;
    for (const subscription of entry.subscriptions) subscription.dispose();
    entry.subscriptions = [];
  }

  function attach(device: string, service: IManagedWorktreeService): void {
    const entry = devices.get(device) ?? { service: undefined, creations: [], subscriptions: [] };
    devices.set(device, entry);
    release(entry);
    entry.service = service;
    // 先订阅再读取：读取结果只在还没收到推送时采用（与 renderer 订阅创建记录的规则相同，§8.4）。
    let pushed = false;
    entry.subscriptions = [
      service.onDidChangeCreations((next) => {
        if (entry.service !== service) return;
        pushed = true;
        entry.creations = next;
        publish();
      }),
      service.onDidSettleCreation((settlement) => {
        if (entry.service === service) settleEmitter.fire(settlement);
      }),
    ];
    void service.listCreations().then(
      (initial) => {
        if (entry.service !== service || pushed) return;
        entry.creations = initial;
        publish();
      },
      (error: unknown) =>
        log.warn(undefined, "读取设备的 worktree 创建记录失败", { device, error: String(error) }),
    );
  }

  /** workspace 所在设备的服务：没有 identity 是本机；remote:server:<id>:… 是该设备；离线或不支持时为 undefined。 */
  function serviceOf(workspaceIdentity: string | undefined): IManagedWorktreeService | undefined {
    const identity = workspaceIdentity?.trim();
    if (!identity) return options.local;
    const sourceServerId = parseRemoteWorkspaceIdentity(identity)?.sourceServerId;
    return sourceServerId ? options.sources().get(sourceServerId) : undefined;
  }

  function requireServiceOf(workspaceIdentity: string | undefined): IManagedWorktreeService {
    const service = serviceOf(workspaceIdentity);
    if (!service) throw new Error(SOURCE_OFFLINE_ERROR);
    return service;
  }

  /** 按 creationId 的操作转发到记录所属的设备。 */
  function ownerOf(creationId: string): IManagedWorktreeService {
    for (const [device, entry] of devices) {
      if (!entry.creations.some((creation) => creation.id === creationId)) continue;
      if (device === LOCAL) return options.local;
      if (!entry.service) throw new Error(SOURCE_OFFLINE_ERROR);
      return entry.service;
    }
    // 不在任何列表中：交给本机服务，按它的规则报告记录不存在。
    return options.local;
  }

  attach(LOCAL, options.local);

  return {
    async startNewTask(params) {
      const service = serviceOf(params.workspaceIdentity);
      return service ? await service.startNewTask(params) : SOURCE_OFFLINE;
    },
    async forkToWorktree(params) {
      const service = serviceOf(params.workspaceIdentity);
      return service ? await service.forkToWorktree(params) : SOURCE_OFFLINE;
    },
    retryCreation: async (params) => await ownerOf(params.creationId).retryCreation(params),
    continueWithoutWorktree: async (params) =>
      await ownerOf(params.creationId).continueWithoutWorktree(params),
    dismissCreation: async (params) => await ownerOf(params.creationId).dismissCreation(params),
    async listCreations() {
      return snapshot();
    },
    onDidChangeCreations: changeEmitter.event,
    onDidSettleCreation: settleEmitter.event,
    async listStartRefs(params) {
      return await requireServiceOf(params.workspaceIdentity).listStartRefs(params);
    },
    async isWorktreeAvailable(params) {
      return await requireServiceOf(params.workspaceIdentity).isWorktreeAvailable(params);
    },
    async supportsWorktreeCwd(params) {
      // 离线或远端版本没有声明能力：入口按"不支持"禁用（§3.13）。
      const service = serviceOf(params.workspaceIdentity);
      return service ? await service.supportsWorktreeCwd(params) : false;
    },

    syncSources() {
      const online = options.sources();
      for (const [device, service] of online) {
        if (devices.get(device)?.service === service) continue;
        log.info(undefined, "订阅设备的 worktree 创建记录", { device });
        attach(device, service);
      }
      // 离线只取消订阅，记录保持不变（冻结显示），所以不需要推送。
      for (const [device, entry] of devices) {
        if (device === LOCAL || !entry.service || online.has(device)) continue;
        log.info(undefined, "设备离线，冻结 worktree 创建记录", {
          device,
          creations: entry.creations.length,
        });
        release(entry);
      }
    },

    forgetSource(sourceServerId) {
      const entry = devices.get(sourceServerId);
      if (!entry || sourceServerId === LOCAL) return;
      release(entry);
      devices.delete(sourceServerId);
      log.info(undefined, "设备已移除，删除 worktree 创建记录", { device: sourceServerId });
      publish();
    },

    dispose() {
      for (const entry of devices.values()) release(entry);
      devices.clear();
      changeEmitter.dispose();
      settleEmitter.dispose();
    },
  };
}
