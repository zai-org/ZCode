import {
  getSourceServerUpdateTarget,
  SOURCE_SERVER_UPDATE_RUNNING_TASKS_ERROR_CODE,
  type SourceServerManagementSnapshot,
  type SourceServerUpdateTarget,
} from "@zcode/shared";
import type { ISourceServerManagementService } from "#src/source-server-management/sourceServerManagement.js";
import type {
  RemoteProjectHost,
  RemoteProjectHostUpdateOutcome,
} from "#src/remote-projects/contract.js";
import { findRemoteProjectHostIdForProfile } from "#src/remote-projects/connection-membership.js";

function codedError(code: string): Error {
  return Object.assign(new Error(code), { code });
}

/**
 * 选出 remote-project Host 上需要更新远端的线路：只看未退役、属于该 Host 且版本判定为远端过旧的线路，
 * 多条时优先设备首选线路。返回 undefined 表示该 Host 不能由手机一键更新。
 */
export function findServerUpdateProfileId(
  snapshot: SourceServerManagementSnapshot,
  hostId: string,
): string | undefined {
  const candidates = snapshot.profiles.filter(
    (profile) =>
      profile.lifecycleState !== "retired" &&
      findRemoteProjectHostIdForProfile(profile) === hostId &&
      snapshot.states.some(
        (state) => state.profileId === profile.profileId && state.upgradeTarget === "server",
      ),
  );
  const preferred = new Set(snapshot.servers.map((server) => server.preferredProfileId));
  return (candidates.find((item) => preferred.has(item.profileId)) ?? candidates[0])?.profileId;
}

/**
 * 手机「一键更新远端」的装配端口（docs/web-remote-control/mobile-remote-host-update.md）。
 * 与设置页「更新远端」走同一个 updateSource：先 force=false，运行中任务守卫拒绝时把清单和执行目标交回手机，
 * 由手机确认后带 force=true 与同一个 expectedTarget 调用；这里不自动重试，也不改变更新链的状态与日志 owner。
 */
export async function updateRemoteProjectHostServer(
  management: Pick<ISourceServerManagementService, "getSnapshot" | "updateSource">,
  host: Pick<RemoteProjectHost, "id">,
  input: { force: boolean; expectedTarget?: SourceServerUpdateTarget },
): Promise<RemoteProjectHostUpdateOutcome> {
  const snapshot = await management.getSnapshot();
  const profileId = findServerUpdateProfileId(snapshot, host.id);
  // 桌面端过旧（upgradeTarget=controller）、直连 Server 或线路已移除：不能从手机更新远端。
  if (!profileId) throw codedError("remote-project.update-unavailable");
  const profile = snapshot.profiles.find((item) => item.profileId === profileId)!;
  // 确认重试沿用首次的目标：updateSource 在执行入口核验，Profile 已改址时报 remote-target-changed。
  const expectedTarget = input.expectedTarget ?? getSourceServerUpdateTarget(profile.target);
  try {
    const updated = await management.updateSource({
      profileId,
      expectedTarget,
      force: input.force,
    });
    // updateSource 在重连和成员提交之后才返回；首次握手后线路带上 sourceServerId，Host ID 随之变成稳定身份。
    const updatedProfile = updated.profiles.find((item) => item.profileId === profileId);
    return {
      status: "updated",
      hostId: (updatedProfile && findRemoteProjectHostIdForProfile(updatedProfile)) ?? host.id,
    };
  } catch (error) {
    const code =
      error && typeof error === "object" && "code" in error
        ? (error as { code: unknown }).code
        : "";
    if (code !== SOURCE_SERVER_UPDATE_RUNNING_TASKS_ERROR_CODE) throw error;
    // 清单只是确认的附加信息；读取失败按“清单不可用”返回，不能替换或绕过守卫结果。
    const tasks = await management
      .getSnapshot()
      .then((next) => next.states.find((state) => state.profileId === profileId)?.runningTasks)
      .catch(() => undefined);
    return {
      status: "running-tasks",
      expectedTarget,
      // 清单原样透传共享协议的运行中任务（含 worktree 操作项），更新入口不自定义形状。
      ...(tasks ? { runningTasks: tasks } : {}),
    };
  }
}
