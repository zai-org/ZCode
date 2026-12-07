// ERL：新建任务时失效档位补同模型最高档；档位为空时显示蓝色提示，不再显示「—」。
// 规格见 docs/composer-model-thinking.md「空档位提示与新建任务补档」，用例定义见 case catalog 的 ERL 节。
// 纯 UI：不发送 prompt，不产生 Provider 请求；Provider 写入隔离 HOME 的正式 Personal Config。
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  TID_CHAT_MODEL_SELECT_TRIGGER,
  TID_V4_COMPOSER_SEND,
  TID_V4_MODEL_CONFIG,
} from "@zcode/shared/test-ids";
import { clearAppData, DEFAULT_WORKSPACE, pinE2ELocale } from "#e2e/helpers/desktop-app";
import { seedReplayProvider } from "#e2e/helpers/model-provider-restart";
import { restartIntoWorkspacePreservingProfile } from "#e2e/helpers/model-provider-restart-runtime";
import { startDraftFromProject } from "#e2e/helpers/project-sidebar";
import {
  getV4ComposerText,
  getV4ModelConfig,
  prepareV4ConversationE2E,
  setV4ComposerText,
  switchV4Model,
  waitForV4ComposerText,
} from "#e2e/helpers/v4-conversation";

const CASE_NAME = "conversation-session-composer-empty-reasoning-level";
const PROVIDER_ID = "e2e-erl-provider";
const PROVIDER_NAME = "E2E ERL Provider";
const MODEL = "e2e-erl-model";
const MISSING_MODEL = "e2e-erl-missing-model";
// 用户最初的档位含 xhigh；之后在设置里删掉 xhigh（ERL-01），再只留 low/medium（ERL-03）。
const ORIGINAL_LEVELS = ["low", "medium", "high", "xhigh"] as const;
const CUSTOM_LEVELS = ["low", "medium", "high"] as const;
const REDUCED_LEVELS = ["low", "medium"] as const;
const ROOT_DRAFT_TEXT = "E2E_ERL_03_DRAFT 档位失效的文字草稿";
const EVIDENCE_DIR = join(
  process.env.ZCODE_E2E_ARTIFACT_DIR ?? join(process.cwd(), ".e2e-artifacts"),
  CASE_NAME,
);

const recentKey = (scopeKey: string) => `zcode-composer-recent:v2:${scopeKey}`;
const rootDraftKey = (scopeKey: string) => `zcode-v4-composer-project-drafts:v1:${scopeKey}`;
const triggerSelector = `[data-testid="${TID_CHAT_MODEL_SELECT_TRIGGER}"]`;

type StoredSelection = {
  providerId?: string;
  modelId?: string;
  options?: { reasoningLevel?: string };
};
type StoredRootDraft = { text?: string; mode?: string; modelSelection?: StoredSelection };

let projectScopeKey = "";

function readStorage(key: string): Promise<unknown> {
  return browser.execute((storageKey) => {
    const raw = window.localStorage.getItem(storageKey);
    return raw ? (JSON.parse(raw) as unknown) : null;
  }, key);
}

async function waitForStorage(
  key: string,
  predicate: (value: unknown) => boolean,
  message: string,
) {
  let latest: unknown = null;
  await browser
    .waitUntil(
      async () => {
        latest = await readStorage(key);
        return predicate(latest);
      },
      { timeout: 15_000 },
    )
    .catch((error: unknown) => {
      throw new Error(`${message}: ${JSON.stringify(latest)}`, { cause: error });
    });
}

/**
 * Recent 只在真实发送被接纳后写入。本用例只验证新建初始化，不验证发送链路，
 * 因此按存储格式预置一条 Recent，等价于上次以该选择发送并被接纳。
 */
async function writeRecent(selection: StoredSelection) {
  await browser.execute(
    (key, value) => window.localStorage.setItem(key, JSON.stringify(value)),
    recentKey(projectScopeKey),
    { modelSelection: selection, mode: "build", order: 1 },
  );
}

async function readProjectScopeKey(): Promise<string> {
  const projectId = await browser.execute((workspacePath) => {
    const state = (
      window as Window & {
        __zcodeSessionStoreE2E?: {
          getState(): { workspaces: Record<string, { draftProjectId?: string | null }> };
        };
      }
    ).__zcodeSessionStoreE2E?.getState().workspaces[workspacePath];
    return state?.draftProjectId ?? null;
  }, DEFAULT_WORKSPACE);
  if (!projectId) throw new Error("默认项目草稿没有项目归属，无法计算 Recent 作用域");
  return JSON.stringify(["desktop", "local", projectId]);
}

/** 用户在设置里改模型档位列表：改写同一份正式 Personal Config 后重启读取。 */
async function restartWithLevels(levels: readonly string[]) {
  await restartIntoWorkspacePreservingProfile(DEFAULT_WORKSPACE, {
    afterElectronProcessExit: async () => {
      await seedReplayProvider({
        id: PROVIDER_ID,
        name: PROVIDER_NAME,
        models: [{ id: MODEL, reasoningLevel: { values: [...levels], map: "{}" } }],
      });
    },
  });
  // 截图按中文界面留存；断言只读数据属性和同屏文案，不依赖语言。
  await pinE2ELocale("zh-CN");
}

/** 等模型身份与该模型的档位列表都到达，说明 View 已对当前选择解析完成。 */
async function waitForModelLevels(levels: readonly string[], message: string) {
  let latest = await getV4ModelConfig();
  await browser
    .waitUntil(
      async () => {
        latest = await getV4ModelConfig();
        return (
          latest.provider === PROVIDER_ID &&
          latest.model === MODEL &&
          (await $(`[data-testid="${TID_V4_MODEL_CONFIG}"]`).getAttribute(
            "data-thought-levels",
          )) === levels.join(",")
        );
      },
      { timeout: 30_000 },
    )
    .catch((error: unknown) => {
      throw new Error(`${message}: ${JSON.stringify(latest)}`, { cause: error });
    });
  return latest;
}

async function readTrigger() {
  return browser.execute((selector) => {
    const trigger = document.querySelector<HTMLElement>(selector);
    const label = trigger?.querySelector<HTMLElement>("[data-composer-thought-label]");
    const empty = trigger?.querySelector<HTMLElement>("[data-composer-thought-empty]");
    const icon = empty?.querySelector<SVGElement>("svg") ?? null;
    // 与自主模式权限按钮同一语义 token；用探针读取当前主题下的实际颜色。
    const probe = document.createElement("span");
    probe.className = "text-icon-blue";
    document.body.append(probe);
    const iconBlue = getComputedStyle(probe).color;
    probe.remove();
    return {
      text: trigger?.innerText ?? null,
      ariaLabel: trigger?.getAttribute("aria-label") ?? null,
      expanded: trigger?.getAttribute("aria-expanded") ?? null,
      thoughtLabel: label?.innerText ?? null,
      empty: Boolean(empty),
      iconColor: icon ? getComputedStyle(icon).color : null,
      iconHidden: icon?.getAttribute("aria-hidden") ?? null,
      iconBlue,
      meterProgress:
        trigger
          ?.querySelector<HTMLElement>('[data-testid="composer-thought-meter"]')
          ?.getAttribute("data-progress") ?? null,
    };
  }, triggerSelector);
}

async function readPanel() {
  return browser.execute(() => {
    const value = document.querySelector<HTMLElement>('[data-testid="composer-thought-value"]');
    const slider = document.querySelector<HTMLInputElement>(
      '[data-testid="composer-thought-slider"]',
    );
    const shortcut = document.querySelector<HTMLElement>(
      '[data-testid="composer-effort-shortcut"]',
    );
    const row = value?.parentElement?.getBoundingClientRect();
    const valueRect = value?.getBoundingClientRect();
    const shortcutRect = shortcut?.getBoundingClientRect();
    const probe = document.createElement("span");
    probe.className = "text-icon-blue";
    document.body.append(probe);
    const iconBlue = getComputedStyle(probe).color;
    probe.remove();
    return {
      value: value?.querySelector<HTMLElement>("[title]")?.getAttribute("title") ?? null,
      empty: value?.hasAttribute("data-composer-thought-empty") ?? false,
      valueColor: value ? getComputedStyle(value).color : null,
      iconBlue,
      valueText: value?.innerText ?? null,
      ariaValueText: slider?.getAttribute("aria-valuetext") ?? null,
      sliderValue: slider?.value ?? null,
      thumb: Boolean(document.querySelector(".composer-thought-slider-thumb")),
      stops: Array.from(document.querySelectorAll<HTMLElement>("[data-composer-thought-stop]")).map(
        (stop) => stop.dataset.filled ?? null,
      ),
      trackProgress:
        document
          .querySelector<HTMLElement>('[data-testid="composer-thought-track"]')
          ?.getAttribute("data-progress") ?? null,
      // 长文案只能在值区内截断，不能挤掉右侧快捷键。
      layout:
        row && valueRect && shortcutRect
          ? {
              valueRight: valueRect.right,
              shortcutLeft: shortcutRect.left,
              shortcutRightGap: row.right - shortcutRect.right,
            }
          : null,
    };
  });
}

async function readSendDisabled() {
  return browser.execute((sendTestId) => {
    const button = document.querySelector<HTMLButtonElement>(`[data-testid="${sendTestId}"]`);
    return button ? button.disabled : null;
  }, TID_V4_COMPOSER_SEND);
}

async function waitForSendEnabled(message: string) {
  await browser.waitUntil(async () => (await readSendDisabled()) === false, {
    timeout: 30_000,
    timeoutMsg: message,
  });
}

async function capture(step: string) {
  await mkdir(EVIDENCE_DIR, { recursive: true });
  const storage = await browser.execute(() =>
    Object.fromEntries(
      Object.entries(window.localStorage).filter(
        ([key]) => key.startsWith("zcode-composer-recent:") || key.startsWith("zcode-v4-composer-"),
      ),
    ),
  );
  await writeFile(
    join(EVIDENCE_DIR, `${step}.json`),
    JSON.stringify(
      {
        composer: await getV4ModelConfig(),
        composerText: await getV4ComposerText(),
        trigger: await readTrigger(),
        panel: await readPanel(),
        sendDisabled: await readSendDisabled(),
        storage,
      },
      null,
      2,
    ),
  );
  await browser.saveScreenshot(join(EVIDENCE_DIR, `${step}.png`));
}

/** 未选模型时弹层没有 Effort 区域，只等面板；已选模型再等滑杆。 */
async function openModelPanel({ effort = true } = {}) {
  const trigger = $(triggerSelector);
  await trigger.waitForClickable({ timeout: 30_000 });
  if ((await trigger.getAttribute("aria-expanded")) !== "true") await trigger.click();
  await $('[data-testid="composer-model-panel"]').waitForExist({ timeout: 15_000 });
  if (effort) await $('[data-testid="composer-thought-slider"]').waitForExist({ timeout: 15_000 });
}

async function closeModelPanel() {
  await browser.keys("Escape");
  await browser.waitUntil(
    async () => (await $(triggerSelector).getAttribute("aria-expanded")) !== "true",
    {
      timeout: 10_000,
      timeoutMsg: "模型弹层没有关闭",
    },
  );
}

async function resizeToolbar(width: string) {
  await browser.execute(
    (selector, value) => {
      const trigger = document.querySelector<HTMLElement>(selector)!;
      const root = trigger.closest<HTMLElement>("[data-composer-trailing-actions]")!.parentElement!;
      root.style.width = value;
    },
    triggerSelector,
    width,
  );
}

describe("Composer 空档位提示与新建任务补档（ERL）", () => {
  before(async () => {
    await prepareV4ConversationE2E({ skipProvider: true });
    await startDraftFromProject(DEFAULT_WORKSPACE);
    projectScopeKey = await readProjectScopeKey();
    await restartWithLevels(ORIGINAL_LEVELS);
  });

  afterEach(async () => {
    // 失败时弹层可能仍打开，遮罩会挡住下一条用例的侧栏和模型按钮。
    if (
      (await $(triggerSelector)
        .getAttribute("aria-expanded")
        .catch(() => null)) === "true"
    )
      await closeModelPanel();
  });

  after(async () => {
    await clearAppData();
  });

  it("ERL-01：没有文字草稿时 Recent 档位失效，新建任务补同模型最高档", async function () {
    this.timeout(300_000);
    await writeRecent({
      providerId: PROVIDER_ID,
      modelId: MODEL,
      options: { reasoningLevel: "xhigh" },
    });
    // 用户在设置里删掉 xhigh，上次的档位不在新列表里。
    await restartWithLevels(CUSTOM_LEVELS);
    await startDraftFromProject(DEFAULT_WORKSPACE);
    await waitForModelLevels(CUSTOM_LEVELS, "ERL-01 新建任务没有沿用 Recent 的模型");
    await capture("erl-01-new-task");
    // 改前：沿用失效档位，按钮显示「—」、发送被静默禁用；改后：补同模型最高档。
    expect((await getV4ModelConfig()).thought).toBe(CUSTOM_LEVELS.at(-1));
    const trigger = await readTrigger();
    expect(trigger.empty).toBe(false);
    expect(trigger.text).not.toContain("—");
    expect(trigger.thoughtLabel?.trim()).toBeTruthy();
    expect(trigger.thoughtLabel).not.toContain("—");
    // 只检查发送按钮状态，不发送；随后删空正文，不留下文字草稿。
    await setV4ComposerText("E2E_ERL_01_SEND_READY");
    await waitForSendEnabled("ERL-01 补档后发送仍不可用");
    await setV4ComposerText("");
    await waitForV4ComposerText("", "ERL-01 正文没有删空");
    // 补档只改本次草稿；Recent 仍只在真实发送被接纳时写入。
    const recent = (await readStorage(recentKey(projectScopeKey))) as {
      modelSelection?: StoredSelection;
    } | null;
    expect(recent?.modelSelection).toEqual({
      providerId: PROVIDER_ID,
      modelId: MODEL,
      options: { reasoningLevel: "xhigh" },
    });
  });

  it("ERL-02：Recent 的模型已不存在时新建任务留空，不换成其他模型", async function () {
    this.timeout(180_000);
    await writeRecent({
      providerId: PROVIDER_ID,
      modelId: MISSING_MODEL,
      options: { reasoningLevel: "high" },
    });
    await startDraftFromProject(DEFAULT_WORKSPACE);
    await waitForV4ComposerText("", "ERL-02 新建任务不应恢复文字草稿");
    // mode 与模型在同一次初始化写入；mode 到达而模型为空，说明初始化已按 Recent 留空。
    let latest = await getV4ModelConfig();
    await browser
      .waitUntil(
        async () => {
          latest = await getV4ModelConfig();
          return Boolean(latest.mode) && latest.provider === "" && latest.model === "";
        },
        { timeout: 30_000 },
      )
      .catch((error: unknown) => {
        throw new Error(`ERL-02 模型没有留空: ${JSON.stringify(latest)}`, { cause: error });
      });
    // 打开再关闭模型弹层，确认目录已就绪后选择仍留空。
    await openModelPanel({ effort: false });
    await closeModelPanel();
    expect(await getV4ModelConfig()).toMatchObject({ provider: "", model: "" });
    const trigger = await readTrigger();
    expect(trigger.text).not.toContain("—");
    expect(trigger.thoughtLabel).toBeNull();
    await capture("erl-02-model-missing");
  });

  it("ERL-03：已有文字草稿的档位失效时留空，显示蓝色提示，点首格后选中", async function () {
    this.timeout(300_000);
    await startDraftFromProject(DEFAULT_WORKSPACE);
    // 主动选模补该模型最高档；只关菜单不经滑杆：弹层是模态的，打开时触发按钮不可点击。
    await switchV4Model(PROVIDER_ID, MODEL, "");
    let draftLevel = "";
    await browser.waitUntil(
      async () => {
        draftLevel = (await getV4ModelConfig()).thought ?? "";
        return Boolean(draftLevel);
      },
      { timeout: 15_000, timeoutMsg: "ERL-03 主动选模没有补档位" },
    );
    expect(REDUCED_LEVELS).not.toContain(draftLevel);
    await setV4ComposerText(ROOT_DRAFT_TEXT);
    // 重启会结束 renderer；先等文字草稿（含 mode 与档位）落盘。
    await waitForStorage(
      rootDraftKey(projectScopeKey),
      (value) => {
        const draft = (value as { scopes?: Record<string, StoredRootDraft> } | null)?.scopes
          ?.__draft__;
        return (
          draft?.text === ROOT_DRAFT_TEXT &&
          Boolean(draft.mode) &&
          draft.modelSelection?.options?.reasoningLevel === draftLevel
        );
      },
      "ERL-03 文字草稿没有落盘",
    );
    // 用户在设置里把档位改成 low/medium，草稿的档位不在新列表里；已有草稿不走新建补档，留空等用户选择。
    await restartWithLevels(REDUCED_LEVELS);
    await startDraftFromProject(DEFAULT_WORKSPACE);
    await waitForV4ComposerText(ROOT_DRAFT_TEXT, "ERL-03 文字草稿没有恢复", 30_000);
    await waitForModelLevels(REDUCED_LEVELS, "ERL-03 草稿模型没有恢复");
    // 先留存按钮与弹层两处证据再断言，基线（改前）运行也能拿到弹层截图做对比。
    await capture("erl-03-empty-trigger");
    const trigger = await readTrigger();
    await openModelPanel();
    await capture("erl-03-empty-panel");
    const empty = await readPanel();
    await closeModelPanel();
    expect((await getV4ModelConfig()).thought).toBe("");
    expect(trigger.text).not.toContain("—");
    expect(trigger.empty).toBe(true);
    expect(trigger.iconColor).toBe(trigger.iconBlue);
    expect(trigger.iconHidden).toBe("true");
    expect(trigger.meterProgress).toBe("0");
    // 发送门禁不变：档位为空时不能发送。
    expect(await readSendDisabled()).toBe(true);

    // 收起态：图标与原档位文字一样收起，竖条仍显示空槽。
    try {
      await resizeToolbar("240px");
      await browser.waitUntil(
        async () =>
          browser.execute((selector) => {
            const current = document.querySelector<HTMLElement>(selector)!;
            const label = current.querySelector<HTMLElement>("[data-composer-thought-label]");
            const meter = current.querySelector<HTMLElement>(
              '[data-testid="composer-thought-meter"]',
            );
            return (
              current.getAttribute("data-composer-compact") === "true" &&
              Boolean(label) &&
              getComputedStyle(label!).display === "none" &&
              Boolean(meter) &&
              getComputedStyle(meter!).display !== "none" &&
              meter!.getAttribute("data-progress") === "0"
            );
          }, triggerSelector),
        { timeout: 10_000, timeoutMsg: "ERL-03 收起态没有收起空档位图标或竖条不是空槽" },
      );
      await capture("erl-03-empty-compact");
    } finally {
      await resizeToolbar("");
    }

    expect(empty.empty).toBe(true);
    expect(empty.value?.trim()).toBeTruthy();
    expect(empty.value).not.toBe("—");
    expect(empty.valueColor).toBe(empty.iconBlue);
    // 标题占位文案、滑杆无障碍文字与按钮无障碍名称同源。
    expect(empty.ariaValueText).toBe(empty.value);
    expect(trigger.ariaLabel?.endsWith(` ${empty.value}`)).toBe(true);
    expect(empty.thumb).toBe(false);
    expect(empty.stops).toEqual(REDUCED_LEVELS.map(() => "false"));
    expect(empty.trackProgress).toBe("0");
    expect(empty.layout).not.toBeNull();
    expect(empty.layout!.valueRight).toBeLessThanOrEqual(empty.layout!.shortcutLeft);
    expect(empty.layout!.shortcutRightGap).toBeLessThan(2);

    // 点首格：range 的物理位置本来就是 0，也必须按完成的手势选中首格。
    await openModelPanel();
    const point = await browser.execute(() => {
      const stop = document.querySelector<HTMLElement>("[data-composer-thought-stop]")!;
      const rect = stop.getBoundingClientRect();
      return {
        x: Math.round(rect.left + rect.width / 2),
        y: Math.round(rect.top + rect.height / 2),
      };
    });
    await browser.performActions([
      {
        type: "pointer",
        id: "erl-first-stop",
        parameters: { pointerType: "mouse" },
        actions: [
          { type: "pointerMove", duration: 0, x: point.x, y: point.y },
          { type: "pointerDown", button: 0 },
          { type: "pointerUp", button: 0 },
        ],
      },
    ]);
    await browser.releaseActions();
    await browser.waitUntil(async () => (await getV4ModelConfig()).thought === REDUCED_LEVELS[0], {
      timeout: 15_000,
      timeoutMsg: "ERL-03 点首格没有选中首档",
    });
    await browser.waitUntil(async () => (await readPanel()).thumb, {
      timeout: 5_000,
      timeoutMsg: "ERL-03 选中后滑块没有出现",
    });
    const selected = await readPanel();
    expect(selected.empty).toBe(false);
    expect(selected.value).not.toBe(empty.value);
    expect(selected.ariaValueText).toBe(selected.value);
    await capture("erl-03-selected-panel");
    await closeModelPanel();
    const after = await readTrigger();
    expect(after.empty).toBe(false);
    expect(after.text).not.toContain("—");
    await waitForSendEnabled("ERL-03 选中档位后发送仍不可用");
    await capture("erl-03-selected-trigger");
  });
});
