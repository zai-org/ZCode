/**
 * git-review-ui 标准调用示例：失败时取空状态文案，截断时渲染提示条。
 */
import type { useZCodeIntl } from "@/i18n/IntlProvider.js";
import type { GitBranchComparisonFailure, GitBranchTruncationNoticeProps } from "./contract.js";
import { getGitBranchFailureCopy } from "./index.js";

export function exampleGitReviewUi(
  intl: ReturnType<typeof useZCodeIntl>["intl"],
  failure: GitBranchComparisonFailure | null,
): GitBranchTruncationNoticeProps | ReturnType<typeof getGitBranchFailureCopy> {
  if (failure) {
    return getGitBranchFailureCopy(intl, failure);
  }
  return {
    truncation: { limitBytes: 512 * 1024, total: { files: 7001, added: 7001, removed: 0 } },
    shownCount: 5958,
    comparisonLabel: "main -> origin/main",
  };
}
