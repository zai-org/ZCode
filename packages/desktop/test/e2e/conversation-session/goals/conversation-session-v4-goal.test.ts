import { openStatusCapsule } from "#e2e/helpers/status-capsule";
import { waitForControlledReplay } from "#e2e/helpers/controlled-replay";
// M4 门禁：sendGoalCommand（v4 composer slash `/goal <目标>`）。
// 证据层 L3：建立 session → composer `/goal E2E_V4_GOAL_OBJECTIVE …` → handleSlashCommand →
// dispatchCommand("sendGoalCommand") → v4-bridge goalSession(set) → TargetChanged 事件 →
// reducer 更新 goal 状态 → unified status-panel shell 投影 objective + active。
// 证明 goal slash 入口 + goal 状态投影 + 摘要 timer/pause/resume UI 全链路。
import { TID_V4_COMPOSER_INPUT } from "@zcode/shared/test-ids";
import { clearAppData, setInputValueByTestIdDom } from "#e2e/helpers/desktop-app";
import { selectUpstreamThoughtLevelValue } from "#e2e/helpers/upstream-provider";
import {
  assertUpstreamThoughtLevelCapture,
  waitForUpstreamNetworkRequestStarted,
} from "#e2e/helpers/upstream-capture";
import {
  clickV4Send,
  getV4GoalProjection,
  prepareV4ConversationE2E,
  sendV4Prompt,
  waitForV4Pane,
  waitForV4TimelineContaining,
  waitForLatestV4CommandAck,
  beginFirstV4UserQueryEdit,
  getV4PaneSnapshot,
} from "#e2e/helpers/v4-conversation";
import { getV4ComposerEditState, waitForV4ComposerEditClosed } from "#e2e/helpers/v4-composer-edit";
import { waitForToastContaining } from "#e2e/helpers/conversation-session-toast";

describe("v4 M4 门禁：sendGoalCommand（/goal slash）", () => {
  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("建立 session → /goal → status panel 投影 → 独立 pause/resume", async () => {
    await prepareV4ConversationE2E();

    await sendV4Prompt("E2E_V4_GOAL_SEED 建立会话");
    await waitForV4TimelineContaining("V4_GOAL_SEED_OK", 45000);
    await waitForV4Pane(
      (s) => s.sessionId !== "draft" && s.sessionId !== null,
      "会话没有建立",
      45000,
    );

    // composer 设目标（objective 含 fixture 匹配 sentinel）
    // 合并恢复：/goal 和普通发送应消费同一份提交档位，而不是重新读取或使用旧会话档位。
    await selectUpstreamThoughtLevelValue("low");
    await setInputValueByTestIdDom(
      TID_V4_COMPOSER_INPUT,
      "/goal E2E_V4_GOAL_OBJECTIVE 完成竖切目标",
      { timeout: 15000, timeoutMsg: "composer 输入框没有出现" },
    );
    await clickV4Send();

    // goal 横幅出现，objective 含 sentinel，状态为 active（continuation 慢流保持窗口）
    await browser.waitUntil(
      async () => {
        const banner = await getV4GoalProjection();
        return banner !== null && (banner.objective ?? "").includes("E2E_V4_GOAL_OBJECTIVE");
      },
      {
        timeout: 45000,
        timeoutMsg: "goal 状态面板投影没有出现或 objective 不含 sentinel",
      },
    );
    const banner = await getV4GoalProjection();
    expect(banner?.objective).toContain("E2E_V4_GOAL_OBJECTIVE");
    expect(["active", "verifying"]).toContain(banner?.status);
    const goalRequest = await waitForUpstreamNetworkRequestStarted("E2E_V4_GOAL_OBJECTIVE");
    assertUpstreamThoughtLevelCapture(goalRequest, "low");

    // 首个输出会新增消息行并递增 revision；只等请求开始就点击，会偶发收到
    // proto.staleRevision。先等真实输出投影，再由关卡保持运行态，不靠固定慢流窗口。
    await waitForControlledReplay("v4-goal-continuation-slow");
    await waitForV4TimelineContaining("V4_GOAL_STREAMING", 15000);

    await openStatusCapsule("goal", 15000);

    await browser.waitUntil(
      async () =>
        browser.execute(() => {
          const button = document.querySelector<HTMLButtonElement>('[data-goal-action="pause"]');
          return Boolean(button && !button.disabled);
        }),
      { timeout: 15000, timeoutMsg: "active goal 没有可用的 pauseGoal 按钮" },
    );
    const activeElapsed = await browser.execute(() => {
      const metric = document.querySelector<HTMLElement>("[data-goal-elapsed-seconds]");
      return Number(metric?.getAttribute("data-goal-elapsed-seconds") ?? -1);
    });
    expect(activeElapsed).toBeGreaterThanOrEqual(0);
    const paused = await browser.execute(() => {
      const button = document.querySelector<HTMLButtonElement>('[data-goal-action="pause"]');
      if (!button || button.disabled) return false;
      button.click();
      return true;
    });
    expect(paused).toBe(true);
    // 点击成功不代表命令已接纳；保留 ACK，区分版本冲突与投影未更新。
    expect(await waitForLatestV4CommandAck("pauseGoal")).toMatchObject({ status: "accepted" });
    await browser.waitUntil(async () => (await getV4GoalProjection())?.status === "paused", {
      timeout: 15000,
      timeoutMsg: "pauseGoal 后目标没有进入 paused",
    });

    await browser.waitUntil(
      async () =>
        browser.execute(() => {
          const button = document.querySelector<HTMLButtonElement>('[data-goal-action="resume"]');
          return Boolean(button && !button.disabled);
        }),
      {
        timeout: 15000,
        timeoutMsg: "paused goal 没有可用的三角 resumeGoal 按钮",
      },
    );
    const resumed = await browser.execute(() => {
      const button = document.querySelector<HTMLButtonElement>('[data-goal-action="resume"]');
      if (!button || button.disabled) return false;
      button.click();
      return true;
    });
    expect(resumed).toBe(true);
    expect(await waitForLatestV4CommandAck("resumeGoal")).toMatchObject({ status: "accepted" });
    await browser.waitUntil(
      async () => {
        const status = (await getV4GoalProjection())?.status;
        return status === "active" || status === "verifying" || status === "verified";
      },
      { timeout: 45000, timeoutMsg: "resumeGoal 后目标没有恢复或完成" },
    );
  });

  it("编辑普通文本为 Goal，再编辑为普通文本：目标类型和状态随新输入转换", async () => {
    await prepareV4ConversationE2E();
    await sendV4Prompt("E2E_V4_GOAL_SEED editable seed");
    await waitForV4TimelineContaining("V4_GOAL_SEED_OK", 60000);
    await waitForV4Pane((snapshot) => !snapshot.canStop, "seed must finish", 60000);
    await beginFirstV4UserQueryEdit("/goal pause");
    await clickV4Send();
    await waitForToastContaining([
      "此处不支持该 Goal 命令",
      "This Goal command is not supported here",
    ]);
    expect((await getV4ComposerEditState())?.state).toBe("editing");
    expect((await getV4PaneSnapshot()).timelineText).toContain("editable seed");
    expect(await getV4GoalProjection()).toBeNull();
    await setInputValueByTestIdDom(
      TID_V4_COMPOSER_INPUT,
      "/goal E2E_V4_GOAL_OBJECTIVE editable target",
    );
    await clickV4Send();
    await waitForV4ComposerEditClosed("text-to-goal did not settle", 30000);
    await browser.waitUntil(
      async () => (await getV4GoalProjection())?.objective?.includes("editable target") === true,
      { timeout: 30000, timeoutMsg: "replacement goal not set" },
    );
    expect((await getV4PaneSnapshot()).timelineText).not.toContain("editable seed");
    // Goal is the latest real-user input; changing it to text removes the Goal state.
    await beginFirstV4UserQueryEdit("E2E_V4_GOAL_REPLACEMENT normal text");
    await clickV4Send();
    await waitForV4ComposerEditClosed("goal-to-text did not settle", 30000);
    await waitForV4TimelineContaining("V4_GOAL_REPLACEMENT_REPLY", 60000);
    expect(await getV4GoalProjection()).toBeNull();
    expect((await getV4PaneSnapshot()).timelineText).not.toContain("E2E_V4_GOAL_OBJECTIVE");
  });
});
