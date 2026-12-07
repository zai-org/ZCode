/**
 * git-review-ui 对外契约：Review 面板分支来源的截断提示与失败文案。
 * 数据只来自 refresh 快照的 branchComparison.truncation 与 branchComparisonError；
 * 本模块不发起 Git 请求，也不解析错误字符串。
 */
import type { ReactNode } from "react";
export type { GitBranchComparisonFailure, GitBranchComparisonTruncation } from "@zcode/shared";
import type { GitBranchComparisonTruncation } from "@zcode/shared";

export interface GitBranchTruncationNoticeProps {
  truncation: GitBranchComparisonTruncation;
  /** 列表中实际显示的文件数（已按 workspace 范围过滤）。 */
  shownCount: number;
  /** 例如 "main -> origin/main"；无上游时为 null，浮层不显示对比行。 */
  comparisonLabel: string | null;
}

/** 分支来源失败时空状态的标题、说明，以及可选的 `?` 说明浮层。 */
export interface GitBranchFailureCopy {
  title: string;
  description: string;
  help?: ReactNode;
}
