import type {
  RemoteTargetSnapshot,
  RemoteWorkspaceSessionEntry,
  SourceServerRunningTask,
  SourceServerUpdateTarget,
} from "@zcode/shared";
import type { ProjectRoot } from "#src/project-storage/contract.js";
import { ServiceChannels } from "@zcode/shared";
import { createServiceDescriptor } from "#src/descriptors.js";

export interface RemoteProjectHost {
  id: string;
  membershipId: string;
  kind: RemoteTargetSnapshot["kind"];
  target: RemoteTargetSnapshot | null;
  position: number;
  /** 连接管理器的当前只读投影，不落 SQLite。 */
  connectionStatus?: "online" | "connecting" | "offline";
  lastConnectionStatus?: string;
  /** `needs-upgrade` 时需要更新的一端，详情入口与设置页设备卡共用它决定操作名。 */
  upgradeTarget?: "controller" | "server";
  /** 连接管理器当前的公开错误码（如 credentials-required、source-server-update-running-tasks），只做实时投影。 */
  errorCode?: string;
  /** 能力声明：该 Host 的远端 ZCode Server 过旧，可经 updateHost 更新；旧桌面不带此字段。 */
  canUpdateServer?: true;
  lastConnectionError?: string;
  lastOpenedAt?: number;
}
export interface RemoteProjectCache {
  projectId: string;
  name: string;
  roots: ProjectRoot[];
  /** 远端项目已软删除；缺省为未删除。显式添加始终视为未删除。 */
  deleted?: boolean;
}
export interface RemoteProjectEntry {
  id: string;
  hostId: string;
  projectId: string | null;
  name: string;
  roots: ProjectRoot[];
  legacyWorkspace: RemoteWorkspaceSessionEntry | null;
  lastSyncedAt: number | null;
  /** 从 3.15 首次升级的混排位置；仅用作控制端排序初值。 */
  initialPosition?: number;
  /** 远端删除态缓存，仅在为 true 时出现；离线回退据此隐藏，不改变入口归属。 */
  deleted?: true;
}
/** updateHost 的结果；其他失败以带 code 的异常返回。 */
export type RemoteProjectHostUpdateResult =
  | { status: "updated"; host: RemoteProjectHost }
  /**
   * 远端有运行中任务，守卫拒绝了更新；用户确认后带 force 与同一个 expectedTarget 重试。
   * runningTasks 原样透传共享协议的清单，形状随协议演进；缺省表示远端没有提供清单。
   */
  | {
      status: "running-tasks";
      /** 本次被拒绝的执行目标（不含凭据）；force 重试必须原样带回，目标变化时更新链拒绝旧确认。 */
      expectedTarget: SourceServerUpdateTarget;
      runningTasks?: SourceServerRunningTask[];
    };
/** 装配端口的更新结果：成功时返回重连后解析的 Host ID，由服务回读目录投影。 */
export type RemoteProjectHostUpdateOutcome =
  | { status: "updated"; hostId: string }
  | Extract<RemoteProjectHostUpdateResult, { status: "running-tasks" }>;
export interface RemoteProjectDirectory {
  hosts: RemoteProjectHost[];
  entries: RemoteProjectEntry[];
}
/** 本机持有的入口，不承担远端项目或任务的写入。调用完成表示已提交并通知订阅者。 */
export interface IRemoteProjectService {
  readDirectory(): Promise<RemoteProjectDirectory>;
  /** 只重连仍保留的成员，复用既有连接器；不恢复项目入口。 */
  connectHost(id: string): Promise<RemoteProjectHost>;
  /**
   * 更新 Host 的远端 ZCode Server（只限 upgradeTarget=server），供手机远控调用。复用设备管理的
   * 更新链，force=false 时运行中任务守卫生效；force=true 必须带 running-tasks 返回的 expectedTarget。
   * 不可更新时抛 remote-project.update-unavailable。
   */
  updateHost(input: {
    id: string;
    force?: boolean;
    expectedTarget?: SourceServerUpdateTarget;
  }): Promise<RemoteProjectHostUpdateResult>;
  /** 显式保存连接入口；单事务写入，不设保存数量上限；不接收 secret。 */
  saveHost(input: { id: string; target: RemoteTargetSnapshot }): Promise<RemoteProjectHost>;
  /** 握手只合并仍存在的同一成员实例；迟到或移除后重加返回 null。 */
  bindHost(input: {
    id: string;
    membershipId: string;
    resolvedId: string;
    createDistinctHost?: boolean;
  }): Promise<RemoteProjectHost | null>;
  /** 幂等移除本机 host 与所属入口，不调用远端删除。 */
  removeHost(id: string): Promise<void>;
  /** 仅显式添加使用；已有入口保持 ID，移除后重加创建新 ID。 */
  addEntry(input: {
    hostId: string;
    expectedMembershipId?: string;
    project: RemoteProjectCache;
  }): Promise<RemoteProjectEntry>;
  /** 请求携带读取前版本；迟到/已删除返回 false，绝不 INSERT。 */
  refreshEntry(input: {
    entryId: string;
    expectedLastSyncedAt: number | null;
    project: RemoteProjectCache;
  }): Promise<boolean>;
  /** 幂等删除入口及缓存；不删除 host，不写待同步操作。 */
  removeEntry(id: string): Promise<void>;
}
export const IRemoteProjectService = createServiceDescriptor<IRemoteProjectService>(
  ServiceChannels.RemoteProjects,
);
