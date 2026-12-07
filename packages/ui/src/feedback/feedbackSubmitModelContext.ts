/**
 * 反馈单的「当前模型」上下文。
 *
 * Bug 根因：3.12.1 的供应商重构（9f3a113f92）之后，workspace 的 configOptions 只剩 mode，
 * 模型选择改由各会话自己持有（V4 快照的 config，以及输入框草稿里的下一次提交意图）。
 * 反馈表单仍在 workspace configOptions 里找 category=model，永远找不到，于是每张人写的
 * 反馈单都写「未上报」。全局反馈弹窗拿不到某个 SessionPane 的快照，所以由会话窗格把自己
 * 正在用的模型发布到这里，表单在点击提交的那一刻读取。
 */

export interface FeedbackModelRef {
  providerId: string;
  modelId: string;
  /** 推理档位；模型没有档位或尚未解析出档位时为空。 */
  reasoningLevel?: string;
  /** 供应商展示名；查不到时为空，不拿 providerId 冒充。 */
  providerName?: string;
}

export interface FeedbackSessionModelEntry {
  /** null 表示还没发出第一条消息的新任务草稿。 */
  sessionId: string | null;
  /**
   * 主区会话窗格。没有指明会话的反馈只看主区窗格；子智能体、划词副屏等侧栏窗格
   * 只在反馈指明了它们的会话 ID 时才被读取（例如该窗格里的报错反馈）。
   */
  primary: boolean;
  /** 该窗格此刻是不是用户所在的会话窗格（设置页盖住工作区时为 false）。 */
  focused: boolean;
  /** 会话已接受并生效的模型（V4 快照 config）；草稿没有。 */
  sessionModel?: FeedbackModelRef;
  /** 输入框当前选择，即下一条消息将使用的模型。 */
  composerModel?: FeedbackModelRef;
}

/** 模型取自哪里：会话生效配置、会话的输入框选择（会话配置尚未加载）、新任务草稿。 */
export type FeedbackModelSource = "session" | "session-composer" | "draft";

/** 拿不到模型时的明确原因，写在「未上报」占位词的下一行。 */
export type FeedbackModelMissingReason =
  | "no-session"
  | "target-session-not-open"
  | "model-not-selected";

export interface FeedbackAgentModelContext {
  /** 机器可读的模型标识：providerId/modelId。 */
  model?: string;
  /** 模型展示名，即 Registry 里的 modelId。 */
  display?: string;
  providerId?: string;
  providerName?: string;
  reasoningLevel?: string;
  source?: FeedbackModelSource;
  /**
   * 取到的会话此刻是否在界面上。未指明会话时看窗格是不是用户所在的那个，false 表示取的是
   * 最近所在的会话（设置页盖住，或窗格已被自动化等页面卸载）。指明了会话时只会取到仍然开着的
   * 窗格，恒为 true。
   */
  inForeground?: boolean;
  /** 输入框已改选但尚未发送的模型，与会话生效模型不同时才有。 */
  pendingComposerModel?: FeedbackModelRef;
  missingReason?: FeedbackModelMissingReason;
}

interface RegisteredEntry {
  entry: FeedbackSessionModelEntry;
  /** 最近一次成为所在窗格的顺序号；从未成为过为 0。 */
  focusedAt: number;
}

const registeredEntries = new Map<string, RegisteredEntry>();
let focusSequence = 0;
/**
 * 最近一个被卸载的主区窗格留下的记录。自动化、插件商店等页面会整个替换会话区，
 * 窗格卸载后注册表为空；用户此时提交反馈，仍应带上刚才所在会话的模型。只保留一份，不累积。
 * 只用于没有指明会话的反馈：指明了会话的反馈只认仍然开着的窗格，不读这份历史记录，
 * 否则会话关闭之后模型被改过或会话被删除时，工单会带上过期的模型。
 */
let lastDetachedPrimary: RegisteredEntry | null = null;

/**
 * 会话窗格发布自己当前的模型；窗格卸载时传 null 撤销。
 * 每个渲染进程（窗口）各有一份，天然只包含本窗口的会话。
 */
export function publishFeedbackSessionModel(
  paneKey: string,
  entry: FeedbackSessionModelEntry | null,
): void {
  if (!entry) {
    const removed = registeredEntries.get(paneKey);
    registeredEntries.delete(paneKey);
    if (
      removed?.entry.primary &&
      (!lastDetachedPrimary || removed.focusedAt >= lastDetachedPrimary.focusedAt)
    ) {
      lastDetachedPrimary = {
        entry: { ...removed.entry, focused: false },
        focusedAt: removed.focusedAt,
      };
    }
    return;
  }
  const previous = registeredEntries.get(paneKey);
  const focusedAt =
    entry.focused && !previous?.entry.focused ? ++focusSequence : (previous?.focusedAt ?? 0);
  registeredEntries.set(paneKey, { entry, focusedAt });
}

function pickMostRecent(candidates: RegisteredEntry[]): RegisteredEntry | undefined {
  return candidates.reduce<RegisteredEntry | undefined>(
    (latest, candidate) => (!latest || candidate.focusedAt > latest.focusedAt ? candidate : latest),
    undefined,
  );
}

function isSameModel(left: FeedbackModelRef, right: FeedbackModelRef): boolean {
  return (
    left.providerId === right.providerId &&
    left.modelId === right.modelId &&
    (left.reasoningLevel ?? "") === (right.reasoningLevel ?? "")
  );
}

/**
 * 读取提交这一刻的模型上下文。
 *
 * - 指定了 targetSessionId（任务右键菜单、某个窗格里的报错反馈）：只认那条会话仍然开着的
 *   窗格，主区和侧栏都算；没打开就明确说读不到，不拿当前打开的另一条会话顶替，也不读它
 *   关闭前留下的记录。
 * - 未指定：取用户所在的主区会话窗格；不在会话页（设置页、自动化、插件商店等）时取最近所在的
 *   会话并标明。
 */
export function resolveFeedbackModelContext(
  targetSessionId?: string | null,
): FeedbackAgentModelContext {
  const all = [...registeredEntries.values()];
  const target = targetSessionId?.trim();
  let picked: RegisteredEntry | undefined;
  if (target) {
    const matched = all.filter((candidate) => candidate.entry.sessionId === target);
    picked =
      pickMostRecent(matched.filter((candidate) => candidate.entry.focused)) ??
      pickMostRecent(matched);
    if (!picked) return { missingReason: "target-session-not-open" };
  } else {
    const primaries = all.filter((candidate) => candidate.entry.primary);
    picked =
      pickMostRecent(primaries.filter((candidate) => candidate.entry.focused)) ??
      pickMostRecent(primaries) ??
      lastDetachedPrimary ??
      undefined;
    if (!picked) return { missingReason: "no-session" };
  }

  const { entry } = picked;
  // 指明了会话时取到的一定是仍然开着的窗格；「没有焦点」只说明焦点在别的窗格（分屏、
  // 非当前标签的侧栏），不等于用户不在会话页。
  const inForeground = target ? true : entry.focused;
  const model = entry.sessionModel ?? entry.composerModel;
  if (!model) return { missingReason: "model-not-selected", inForeground };

  const pendingComposerModel =
    entry.sessionModel &&
    entry.composerModel &&
    !isSameModel(entry.sessionModel, entry.composerModel)
      ? entry.composerModel
      : undefined;
  return {
    model: `${model.providerId}/${model.modelId}`,
    display: model.modelId,
    providerId: model.providerId,
    ...(model.providerName ? { providerName: model.providerName } : {}),
    ...(model.reasoningLevel ? { reasoningLevel: model.reasoningLevel } : {}),
    source:
      entry.sessionId === null ? "draft" : entry.sessionModel ? "session" : "session-composer",
    inForeground,
    ...(pendingComposerModel ? { pendingComposerModel } : {}),
  };
}

/** 把 provider/model/档位规整成模型引用；缺 provider 或 model 时返回 undefined。 */
export function toFeedbackModelRef(
  selection:
    | { providerId?: string; modelId?: string; reasoningLevel?: string; providerName?: string }
    | null
    | undefined,
): FeedbackModelRef | undefined {
  const providerId = selection?.providerId?.trim() ?? "";
  const modelId = selection?.modelId?.trim() ?? "";
  if (!providerId || !modelId) return undefined;
  const reasoningLevel = selection?.reasoningLevel?.trim();
  const providerName = selection?.providerName?.trim();
  return {
    providerId,
    modelId,
    ...(reasoningLevel ? { reasoningLevel } : {}),
    ...(providerName && providerName !== providerId ? { providerName } : {}),
  };
}

/**
 * 会话生效配置里的 modelId。
 *
 * `config.model` 的旧投影可能写成 `provider/model`，需要去掉前缀；但有些模型 ID 本身就以供应商名
 * 开头（如供应商 openrouter 下的 `openrouter/auto`），盲目去前缀会报错型号。会话接受的选择
 * `config.modelSelection` 里有原样的 modelId，能对上时以它为准，对不上才按旧投影去前缀。
 */
export function resolveSessionConfigModelId(config: {
  provider: string;
  model: string;
  modelSelection?: { providerId: string; modelId: string };
}): string {
  const provider = config.provider.trim();
  const model = config.model.trim();
  const accepted = config.modelSelection;
  if (
    accepted &&
    accepted.providerId === provider &&
    (model === accepted.modelId || model === `${provider}/${accepted.modelId}`)
  ) {
    return accepted.modelId;
  }
  return provider && model.startsWith(`${provider}/`) ? model.slice(provider.length + 1) : model;
}
