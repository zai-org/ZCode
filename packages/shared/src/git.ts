import type { Locale } from "./protocol.js";

export type GitHeadRefType = "branch" | "detached";

export type GitChangeKind = "modified" | "added" | "deleted" | "renamed";

export type GitChangeSourceId = "unstaged" | "staged" | "branch" | "last-turn";

export type GitRepositoryChangeSourceId = Extract<
  GitChangeSourceId,
  "unstaged" | "staged" | "branch"
>;

export type GitChangeSectionId =
  | "staged"
  | "unstaged"
  | "untracked"
  | "conflicted"
  | "branch"
  | "last-turn";

export type GitDiffAvailability = "patch" | "binary" | "truncated" | "unavailable";

export type GitBranchMutationAction = "switch" | "create-and-switch";

export type GitBranchMutationIssueCode =
  | "invalid-branch-name"
  | "branch-already-exists"
  | "target-branch-not-found"
  | "tracked-changes-would-be-overwritten"
  | "untracked-changes-would-be-overwritten"
  | "conflicts-present"
  | "operation-in-progress"
  | "branch-in-other-worktree"
  | "unknown";

export interface GitRepositorySummary {
  workspacePath: string;
  repoRoot: string;
  workspaceInRepoPath: string;
  /** Git 元数据 watcher 边界；workspace 内容 watcher 由 UI 按 workspace Host 平台决定。 */
  autoRefreshWatchPaths: GitRepositoryAutoRefreshWatchPath[];
  branchName: string | null;
  trackingBranchName: string | null;
  headRefType: GitHeadRefType;
  ahead: number;
  behind: number;
  isDirty: boolean;
  isGitAvailable: boolean;
  isRepository: boolean;
}

export interface GitRepositoryAutoRefreshWatchPath {
  path: string;
  recursive: boolean;
}

export interface GitFileChange {
  path: string;
  repoRelativePath: string;
  workspaceRelativePath: string;
  x?: string;
  y?: string;
  kind: GitChangeKind;
  section: GitChangeSectionId;
  added: number;
  removed: number;
  isStaged: boolean;
  isUntracked: boolean;
  isConflicted: boolean;
}

export interface GitDiffRequest {
  path: string;
  staged?: boolean;
  sourceId?: GitChangeSourceId;
}

export interface GitDiffResult {
  path: string;
  availability: GitDiffAvailability;
  patch: string | null;
  beforeContent: string | null;
  afterContent: string | null;
  summary?: string | null;
}

export interface GitIdentity {
  userName: string | null;
  userEmail: string | null;
  nameSource: string | null;
  emailSource: string | null;
  scopeLabel?: string | null;
}

export interface GitRepositoryRequest {
  workspacePath: string;
}

export type GitCommitGraphRefKind = "branch" | "remote" | "tag" | "head";

export interface GitCommitGraphRef {
  name: string;
  kind: GitCommitGraphRefKind;
}

export interface GitCommitGraphCommit {
  hash: string;
  parents: string[];
  refs: GitCommitGraphRef[];
  subject: string;
  authorName: string | null;
  authoredAtMs: number | null;
}

export interface GitCommitGraphRequest extends GitRepositoryRequest {
  maxCount?: number;
  skip?: number;
}

export interface GitCommitGraphResult {
  commits: GitCommitGraphCommit[];
  hasMore: boolean;
}

export interface GitRefreshRequest extends GitRepositoryRequest {
  includeIdentity?: boolean;
  includeBranchComparison?: boolean;
}

export type GitWorkspaceRepositoryKind = "not-repository" | "main-tree" | "linked-worktree";

export interface GitWorkspaceRepositoryInfo {
  workspacePath: string;
  kind: GitWorkspaceRepositoryKind;
  isGitAvailable: boolean;
}

// ── 受管 worktree（docs/git/worktree.md）──
// 唯一事实源是受管根目录扫描 + `git worktree list` + 受管目录布局；这里只描述读出的结果，不保存副本。

/**
 * ok = 受管 worktree；missing = git 仍登记但目录已不存在（prunable）；
 * source-missing = 受管根目录中的 `<bucket>/<name>`，`.git` 是文件但指向的源仓库登记已不存在（§6.3）；
 * removal-leftover = 受管根目录中的 `<bucket>/<name>`，连 `.git` 都没有：git 删到一半留下的目录（§3.11、§6.3）。
 */
export type ManagedWorktreeState = "ok" | "missing" | "source-missing" | "removal-leftover";

/** 设备扫描读出的一个受管 worktree（docs/git/worktree.md §3.10、§6.3）。 */
export interface ManagedWorktreeInfo {
  /** worktree 根目录。 */
  path: string;
  /** 受管根目录下的 4 位 hex bucket。 */
  bucket: string;
  /** worktree 目录名（= 源仓库 basename）。 */
  name: string;
  /** 源仓库 toplevel；源仓库不存在时为 null。 */
  sourceRoot: string | null;
  state: ManagedWorktreeState;
  /** HEAD SHA；不是 ok 时为 null。 */
  head: string | null;
  /** detached 时为 null。 */
  branchName: string | null;
  /** HEAD 提交说明的首行；不是 ok 或读取失败时为 null。 */
  commitSubject: string | null;
  /** 有未提交改动或未跟踪文件；不是 ok 或读取失败时为 null。 */
  dirty: boolean | null;
  /** `<worktree 根>/.git` 文件的 mtime（毫秒）；不可读时为 null。 */
  createdAt: number | null;
}

/** 一个 worktree 的后台删除状态（docs/git/worktree.md §3.11）；只存在于所在设备 Host 内存。 */
export type ManagedWorktreeRemoval =
  | { status: "removing" }
  | { status: "failed"; error: ManagedWorktreeError };

export interface ManagedWorktreeInventoryTask {
  taskId: string;
  /**
   * 任务所属 workspace 的路径（项目主目录）。不带 identity：远端设备返回的是 canonical key，
   * 打开任务时由 renderer 按设备构造（docs/git/worktree.md §3.10）。
   */
  workspacePath: string;
  title: string;
  archived: boolean;
  createdAt: number;
}

/** 设置页 Worktrees 的一行（docs/git/worktree.md §3.10、§9.1）。 */
export interface ManagedWorktreeInventoryEntry extends ManagedWorktreeInfo {
  /** The serving Host checks confirmed task IDs before discarding changes. Absent on legacy Hosts. */
  supportsConfirmedTaskRemoval?: boolean;
  /** 归属项目；null = 未关联项目。 */
  project: { id: string; name: string } | null;
  /** 正在被一条创建记录占用；此时不显示删除按钮。 */
  creating: boolean;
  removal: ManagedWorktreeRemoval | null;
  /** 使用它的任务，按创建时间升序；第一个的标题作为主标题。 */
  tasks: ManagedWorktreeInventoryTask[];
}

/** 一个 worktree 的占用空间（估算值，按 lstat 大小求和，不跟随符号链接）。 */
export interface ManagedWorktreeUsage {
  bytes: number;
  /** 文件的最大 mtime（毫秒）；没有文件时为 null。 */
  lastModifiedAt: number | null;
}

/**
 * 正在进行、会被关闭窗口或停止服务中断的 worktree 操作（docs/git/worktree.md §6.4）。
 * path：删除为 worktree 根目录；创建为 worktree 根目录，目录分配前为任务所属的项目目录。
 */
export interface ManagedWorktreeActivity {
  kind: "worktree-creating" | "worktree-removing";
  path: string;
}

export type ManagedWorktreeErrorCode =
  | "git-unavailable"
  | "not-repository"
  | "invalid-start-ref"
  | "unborn-head"
  | "start-ref-missing-subdir"
  | "bucket-exhausted"
  | "worktree-dirty"
  | "worktree-in-use"
  | "not-managed"
  | "git-failed"
  | "copy-failed"
  | "unsupported-agent"
  | "session-failed"
  | "carry-failed"
  | "session-close-failed"
  | "remove-failed"
  | "source-offline";

/**
 * 远端设备没有声明 managedWorktrees 能力（旧版本 Core）时，source-settings attachment 上的
 * inventory 频道抛出的错误；设置页据此显示"该设备的版本不支持"（docs/git/worktree.md §3.13）。
 */
export const MANAGED_WORKTREE_UNSUPPORTED_DEVICE_ERROR = "worktree.unsupported-device";
/** Stable across old Host / new renderer combinations. */
export const GIT_BINARY_UNAVAILABLE_ERROR = "Git binary is not available";

export interface ManagedWorktreeError {
  code: ManagedWorktreeErrorCode;
  /** Branch observed when reporting an unborn HEAD; needed for explicit initialization. */
  unbornBranch?: string;
  /** git stderr 摘要等诊断信息，只用于展示，不参与流程判断。 */
  detail?: string;
}

export interface CreateManagedWorktreeRequest {
  /** 项目主目录；可以是仓库子目录（monorepo）。 */
  sourcePath: string;
  /** 起点 ref；缺省为 sourcePath 当前 HEAD。 */
  startRef?: string;
  /**
   * 带入 sourcePath 所在 checkout 的未提交改动（已暂存、未暂存、未被忽略的未跟踪文件），
   * 只用于 fork（docs/git/worktree.md §3.6）；与 startRef 互斥，起点固定为当前 HEAD。
   */
  carryChanges?: boolean;
  /** Only after the user confirms initialization of this exact unborn branch. */
  initializeBranch?: string;
}

/** 新建的受管 worktree。 */
export interface CreatedManagedWorktree {
  /** worktree 根目录。 */
  path: string;
  bucket: string;
  /** 源仓库 toplevel。 */
  sourceRoot: string;
  /** 检出的 commit SHA。 */
  head: string;
}

export type CreateManagedWorktreeResult =
  | {
      ok: true;
      worktree: CreatedManagedWorktree;
      /** 任务 cwd = worktree 根 + sourcePath 相对 toplevel 的路径。 */
      cwd: string;
    }
  | { ok: false; error: ManagedWorktreeError };

export interface RemoveManagedWorktreeRequest {
  path: string;
  /** 设置页预检时是否按目录删除（源仓库不存在或删除未完成）。后台执行时状态已变则保留目录，不切换到另一种删除方式。 */
  expectedSourceMissing?: boolean;
  /** 显式丢弃未提交改动（`git worktree remove --force`）；由调用方执行占用检查（§3.11）。 */
  force?: boolean;
}

export type RemoveManagedWorktreeResult = { ok: true } | { ok: false; error: ManagedWorktreeError };

export interface PruneWorktreesRequest {
  sourcePath: string;
}

export type ManagedWorktreeCreationKind = "new-task" | "fork";
export type ManagedWorktreeCreationPhase = "creating" | "starting-session" | "failed";

/**
 * 一次正在进行的 worktree 创建（docs/git/worktree.md §6.2）。只存在于 Host 内存，
 * 是创建阶段的唯一数据源；会话创建成功、放弃或"不使用 worktree"完成后删除。
 */
export interface ManagedWorktreeCreation {
  id: string;
  kind: ManagedWorktreeCreationKind;
  projectId: string;
  /** 所属 workspace（项目主目录）；任务创建在这个 workspace 下。 */
  workspacePath: string;
  /** 远程项目的 workspace identity（对外为 stable identity，经 Source Server 的 identity seam 映射）。 */
  workspaceIdentity?: string;
  phase: ManagedWorktreeCreationPhase;
  /** 起点；null = 源目录当前 HEAD。fork 时为父任务 cwd 的 HEAD。 */
  ref: string | null;
  /** bucket 预留后写入的 worktree 根目录。 */
  worktreePath: string | null;
  /** git 与拷贝输出，只保留末尾（MANAGED_WORKTREE_OUTPUT_LIMIT）。 */
  output: string;
  error: ManagedWorktreeError | null;
  /** 新建任务：首条消息正文，用于用户气泡与"放弃"后恢复草稿。fork 时为 null。 */
  promptText: string | null;
  /** fork 的父任务；新建任务为 null。 */
  parentSessionId: string | null;
  createdAt: number;
}

/** 创建结束时发布一次；renderer 据此切换到真实会话或恢复草稿。 */
export type ManagedWorktreeCreationSettlement =
  | {
      creationId: string;
      outcome: "session-started";
      workspacePath: string;
      workspaceIdentity?: string;
      sessionId: string;
    }
  | {
      creationId: string;
      outcome: "dismissed";
      workspacePath: string;
      workspaceIdentity?: string;
      promptText: string | null;
    };

export const MANAGED_WORKTREE_OUTPUT_LIMIT = 32 * 1024;

/** 新 worktree 起点候选（docs/git/worktree.md §3.2）；不执行 fetch，远端分支来自本地 remote-tracking ref。 */
export interface ManagedWorktreeStartRefs {
  /** 当前 HEAD；detached 时 branchName 为 null。仓库无提交时为 null。 */
  head: { sha: string; branchName: string | null } | null;
  localBranches: string[];
  /** 形如 origin/main；不含 <remote>/HEAD 符号引用。 */
  remoteBranches: string[];
}

export interface GitSwitchBranchRequest extends GitRepositoryRequest {
  targetBranchName: string;
}

export interface GitCreateBranchRequest extends GitRepositoryRequest {
  branchName: string;
  startPoint?: string;
}

export interface GitChangesRequest extends GitRepositoryRequest {
  sourceId: Extract<GitRepositoryChangeSourceId, "unstaged" | "staged">;
}

export interface GitIgnoredPathsRequest extends GitRepositoryRequest {
  paths: string[];
}

export interface GitDiffQuery extends GitRepositoryRequest, GitDiffRequest {}

export interface GitBranchComparison {
  baseRef: string | null;
  headRef: string | null;
  comparisonLabel: string | null;
  changes: GitFileChange[];
  /** numstat 输出超过上限时存在：changes 只含已读到的部分文件。旧版本服务端不返回该字段。 */
  truncation?: GitBranchComparisonTruncation | null;
}

export interface GitBranchComparisonTruncation {
  /** 触发截断的 Git 输出上限（字节）。 */
  limitBytes: number;
  /** 真实总数（git diff --shortstat 加未跟踪文件统计）；读取失败时为 null。 */
  total: { files: number; added: number; removed: number } | null;
}

/** 分支对比失败的原因。由服务按 Git 退出码区分，界面不解析错误字符串。 */
export type GitBranchComparisonFailure =
  | {
      /** `git merge-base` 退出码 1 且无输出：上游与当前分支没有共同提交。 */
      code: "no-common-history";
      branchName: string | null;
      trackingBranchName: string;
    }
  | { code: "failed"; message: string };

export interface GitLocalBranch {
  name: string;
  isCurrent: boolean;
  upstreamName: string | null;
  commitHash: string | null;
  commitTimestampMs: number | null;
}

export interface GitLocalBranchListResult {
  headRefType: GitHeadRefType;
  currentBranchName: string | null;
  branches: GitLocalBranch[];
}

export interface GitBranchMutationIssue {
  code: GitBranchMutationIssueCode;
  message: string;
  paths?: string[];
  detail?: string | null;
}

export interface GitBranchMutationResult {
  ok: boolean;
  action: GitBranchMutationAction;
  branchName: string | null;
  didChange: boolean;
  created: boolean;
  summary: GitRepositorySummary;
  issues: GitBranchMutationIssue[];
}

export interface GitPathMutationRequest extends GitRepositoryRequest {
  paths: string[];
}

export interface GitDiscardPathsRequest extends GitPathMutationRequest {
  staged?: boolean;
}

export interface GitCommitRequest extends GitRepositoryRequest {
  message: string;
  paths?: string[];
  stagedOnly?: boolean;
}

export interface GitCommitResult {
  commitHash: string;
  summary: GitRepositorySummary;
}

export interface GitGenerateCommitMessageRequest extends GitRepositoryRequest {
  workspaceIdentity?: string;
  locale?: Locale;
  includeUnstaged?: boolean;
  currentSessionFilePaths?: string[];
  conversationContext?: GitCommitMessageConversationContext;
}

export interface GitCommitMessageConversationContext {
  sessionId?: string;
  omittedMessageCount?: number;
  messages: GitCommitMessageConversationMessage[];
}

export interface GitCommitMessageConversationMessage {
  role: "user" | "assistant";
  content: string;
}

export interface GitGenerateCommitMessageResult {
  message: string;
  providerId: string;
  model: string;
}

export interface GitPushRequest extends GitRepositoryRequest {}

export interface GitPushResult {
  branchName: string | null;
  trackingBranchName: string | null;
  remoteName: string | null;
  setUpstream: boolean;
  summary: GitRepositorySummary;
}

export interface GitRefreshResult {
  summary: GitRepositorySummary;
  identity: GitIdentity | null;
  unstagedChanges: GitFileChange[];
  stagedChanges: GitFileChange[];
  branchComparison: GitBranchComparison | null;
  /** 分支对比单独失败时的错误；不影响 status 派生的其他来源。 */
  branchComparisonError?: GitBranchComparisonFailure | null;
}

export type GitCheckpointScope = "workspace";

export type GitCheckpointConflictReason =
  | "content-mismatch"
  | "missing-in-worktree"
  | "unexpected-file-in-worktree"
  | "type-mismatch";

export interface GitCheckpointMeta {
  checkpointId: string;
  workspacePath: string;
  repoRoot: string;
  workspaceInRepoPath: string;
  createdAt: number;
  refName: string;
  commitOid: string;
  scope: GitCheckpointScope;
}

export interface GitCheckpointRequest extends GitRepositoryRequest {
  checkpointId: string;
}

export interface GitCheckpointDiffQuery extends GitRepositoryRequest {
  fromCheckpointId: string;
  toCheckpointId: string;
}

export interface GitCheckpointFileDiff {
  path: string;
  repoRelativePath: string;
  workspaceRelativePath: string;
  originalPath?: string | null;
  kind: GitChangeKind;
  added: number;
  removed: number;
}

export interface GitCheckpointDiff {
  fromCheckpointId: string;
  toCheckpointId: string;
  files: GitCheckpointFileDiff[];
}

export interface GitCheckpointRestoreQuery extends GitCheckpointDiffQuery {
  force?: boolean;
}

export interface GitCheckpointConflict {
  path: string;
  repoRelativePath: string;
  workspaceRelativePath: string;
  reason: GitCheckpointConflictReason;
}

export interface GitCheckpointRestoreResult {
  success: boolean;
  conflicts?: GitCheckpointConflict[];
  restoredPaths?: string[];
}
