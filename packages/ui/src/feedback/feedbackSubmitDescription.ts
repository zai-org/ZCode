import { redactFeedbackText } from "@zcode/shared";
import type {
  FeedbackAgentModelContext,
  FeedbackModelMissingReason,
  FeedbackModelRef,
  FeedbackModelSource,
} from "@/feedback/feedbackSubmitModelContext.js";
import type {
  FeedbackTicketModule,
  FeedbackTicketSeverity,
  FeedbackTicketType,
} from "@zcode/shared";

const TITLE_MAX = 80;
const FEEDBACK_ZCODE_AGENT_LABEL = "ZCode Agent";

type MessageFormatter = (descriptor: { id: string }, values?: Record<string, string>) => string;

// 这段正文是给研发看的排查上下文，与同段其他标签一样固定用中文，不跟随界面语言，
// 这样不同语言用户提交的工单在报表里能按同一组字样统计。
const MODEL_MISSING_REASON_TEXT: Record<FeedbackModelMissingReason, string> = {
  "no-session": "提交时没有打开的会话",
  "target-session-not-open": "反馈所指的任务未打开，读不到它的模型",
  "model-not-selected": "会话尚未选择模型",
};

// 没带模型时「当前模型型号」一行沿用老客户端的占位词。内部反馈平台和日报流水线都按这个词
// 判断「工单没带模型」；换成别的文字会被当成一个模型名统计进去。原因单独写一行。
// 固定中文，不走 i18n（原来的 feedback.submit.notReported 已随之删除）。
const MODEL_NOT_REPORTED_TEXT = "未上报";

const MODEL_SOURCE_TEXT: Record<FeedbackModelSource, string> = {
  session: "当前会话正在使用的模型",
  "session-composer": "当前会话输入框所选模型（会话尚无生效的模型配置）",
  draft: "新任务草稿输入框所选模型（尚未发送）",
};

function describeModelProvider(model: Pick<FeedbackModelRef, "providerId" | "providerName">) {
  return model.providerName ? `${model.providerName}（${model.providerId}）` : model.providerId;
}

/**
 * 反馈正文里的模型段落。有模型时逐项写出型号、标识、供应商、推理档位和来源；
 * 没有时型号一行写占位词「未上报」，下一行写明原因；有模型时绝不出现「未上报」。
 */
export function buildFeedbackModelLines(modelContext: FeedbackAgentModelContext): string[] {
  const { model, display, providerId } = modelContext;
  if (!model || !providerId) {
    return [
      `当前模型型号: ${MODEL_NOT_REPORTED_TEXT}`,
      `未上报原因: ${MODEL_MISSING_REASON_TEXT[modelContext.missingReason ?? "no-session"]}`,
    ];
  }
  const source = MODEL_SOURCE_TEXT[modelContext.source ?? "session"];
  const lines = [
    `当前模型型号: ${redactFeedbackText(display || model)}`,
    `模型标识: ${redactFeedbackText(model)}`,
    `模型供应商: ${redactFeedbackText(describeModelProvider({ providerId, providerName: modelContext.providerName }))}`,
    `推理档位: ${redactFeedbackText(modelContext.reasoningLevel || "无")}`,
    `模型来源: ${modelContext.inForeground === false ? `${source}；提交时不在会话页，取最近所在的会话` : source}`,
  ];
  const pending = modelContext.pendingComposerModel;
  if (pending) {
    lines.push(
      `输入框当前所选（与会话不同）: ${redactFeedbackText(
        `${pending.providerId}/${pending.modelId}，推理档位 ${pending.reasoningLevel || "无"}`,
      )}`,
    );
  }
  return lines;
}

export function buildFeedbackTitle(description: string, formatMessage: MessageFormatter): string {
  const normalized =
    description
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? description.replace(/\s+/g, " ").trim();
  return normalized.slice(0, TITLE_MAX) || formatMessage({ id: "feedback.title.fallback" });
}

export function buildDeveloperFacingDescription({
  raw,
  modelContext,
  ticketType = "bug",
  ticketModule = "其它",
  ticketSeverity = "P2-中",
}: {
  raw: string;
  modelContext: FeedbackAgentModelContext;
  ticketType?: FeedbackTicketType;
  ticketModule?: FeedbackTicketModule;
  ticketSeverity?: FeedbackTicketSeverity;
}): string {
  return [
    "原始反馈",
    "",
    `反馈类型: ${ticketType}`,
    `产品模块: ${ticketModule}`,
    `严重程度: ${ticketSeverity}`,
    "Agent 框架: zcode-agent",
    `当前 Agent: ${FEEDBACK_ZCODE_AGENT_LABEL}`,
    ...buildFeedbackModelLines(modelContext),
    "处理方式: 用户提交轻量表单，客户端自动补齐上下文，后端可异步生成 AI 分析",
    "",
    "用户原始描述",
    raw.trim(),
  ].join("\n");
}
