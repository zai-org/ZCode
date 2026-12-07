import { memo } from "react";
import { isConversationShareDegradedIssue } from "@zcode/shared";
import type { ConversationShareFailureIssue } from "@/conversation-share-interaction/contract.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  formatConversationShareIssueValues,
  resolveConversationShareWarningMessageId,
} from "@/lib/conversationShareError.js";

export interface ConversationShareWarningGroupsProps {
  warnings: readonly ConversationShareFailureIssue[];
  /** 服务层截掉、没有列出的条数；只能如实说明，数据已不在 UI。 */
  omittedCount?: number;
}

/**
 * 非阻断 warning 的分组列表：「未上传的文件」与「以简化形式显示」。成功浮窗与选择阶段预检共用。
 * 修复原因：此前所有 warning 混在一起，并在标题里统一算成「文件被跳过」；工具结果降级、
 * 工作流摘要并不是文件，用户无法区分哪些真的没进入链接。
 */
function ConversationShareWarningGroupsImpl({
  warnings,
  omittedCount,
}: ConversationShareWarningGroupsProps) {
  const { intl, locale } = useZCodeIntl();
  const groups = [
    {
      key: "files",
      titleId: "conversationShare.warning.groupFiles",
      issues: warnings.filter((issue) => !isConversationShareDegradedIssue(issue)),
    },
    {
      key: "degraded",
      titleId: "conversationShare.warning.groupDegraded",
      issues: warnings.filter(isConversationShareDegradedIssue),
    },
  ].filter((group) => group.issues.length > 0);

  return (
    <div className="grid gap-3">
      {groups.map((group) => (
        <section
          key={group.key}
          data-testid={`conversation-share-warning-group-${group.key}`}
          className="grid gap-1.5"
        >
          <h3 className="text-ui-sm font-medium text-foreground-subtle">
            {intl.formatMessage({ id: group.titleId })}
          </h3>
          <ul className="grid gap-1.5 text-ui-base leading-normal text-foreground">
            {group.issues.map((issue, index) => (
              <li key={`${issue.code}-${issue.rowId ?? issue.productTurnId ?? "global"}-${index}`}>
                {intl.formatMessage(
                  { id: resolveConversationShareWarningMessageId(issue) },
                  formatConversationShareIssueValues(issue, locale),
                )}
              </li>
            ))}
          </ul>
        </section>
      ))}
      {omittedCount ? (
        <p className="text-ui-sm text-foreground-subtle">
          {intl.formatMessage({ id: "conversationShare.issue.more" }, { count: omittedCount })}
        </p>
      ) : null}
    </div>
  );
}

export const ConversationShareWarningGroups = memo(ConversationShareWarningGroupsImpl);
