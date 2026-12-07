import type { LifecycleState } from "../contracts.js";

/**
 * 候选 Core 崩溃时 apply-update 返回的原文。旧 Supervisor 的 control 错误不带区分码，
 * 执行 update 的 CLI 只能按这一句识别崩溃路径，因此不能改动文案。
 */
export const UPDATE_CORE_CRASHED_MESSAGE = "Server Core failed while applying update";

export async function waitForUpdateReady(
  readState: () => LifecycleState,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = readState();
    if (state === "ready") return;
    if (state === "crashed" || state === "crash-loop-stopped") {
      throw new Error(UPDATE_CORE_CRASHED_MESSAGE);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("Timed out waiting for Server Core ready");
}
