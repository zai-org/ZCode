# managed-worktree-ui

受管 worktree 的 renderer 组件与 hook，规格见 `docs/git/worktree.md` §3。本地项目与远程项目走同一条代码路径：创建相关界面固定从 base services 读取 worktree router，设置页按设备 Scope 读取所选设备的 inventory 服务。

- `WorktreeToggle` / `WorktreeBranchPicker`：新建任务 composer 头部的 worktree 复选框与分支选择。状态存放在 session store 的草稿字段（`draftWorktree`），每次新建草稿重置为关闭；分支选择只记录起点，不切换主目录。分支候选带 workspace identity 经 router 读所在设备。
- `useManagedWorktreeCreations` / `useManagedWorktreeSettlements`：固定从 base services 镜像 router 推送的创建记录与结束事件（本机与各在线远端设备合并），不随远程 workspace 切换服务。记录只在所在设备的 Host 内存中，是创建阶段的唯一数据源；base 未提供 worktree 能力时不订阅。结束事件按记录自带的 workspace identity 找到所属 workspace。
- `ManagedWorktreeCreatingRows`：侧栏项目下"创建 worktree 中"的行。点击时项目 tab 已打开则切过去；否则调用 `onOpenProjectDraft`（与项目"新建任务"同一路径，远程项目先连接设备），草稿就绪后再展示记录。
- `ManagedWorktreeCreationView`：发送后、会话创建前的用户消息与进度卡片，以及失败时的重试 / 不使用 worktree / 放弃。操作经 base router 按记录所属设备转发。创建成功后由 session store 的 `worktreeHandoff` 盖在会话上，直到会话时间线出现内容或订阅出错。
- `WorktreeCreatedMarker`：会话历史中的"已创建 worktree"项（CLI 写入的 timeline 标记）。
- `ForkDestinationMenu` + `ForkDestinationContext`：assistant 行分叉的两项菜单；父任务在 worktree 中时第一项为"在当前 worktree 中分叉"。`SessionPane` 提供 memo 后的 context 值。
- `useTaskWorktreePlacement`：会话的 cwd、worktree 根与可用性，只读 Host tasks-index 任务元数据（`useWorkspaceActiveTaskState.ts` 的 `useIndexedTaskMeta`，与会话头部同一数据源），不读 renderer 任务列表缓存。远程任务读所在设备 Core 的 tasks-index，可用性经 router 问所在设备。
- `getWorktreeId` / `formatWorktreeLabel`：只读任务的 worktreeRoot，从受管目录布局提取 bucket；顶部和目录组共用 ID，不读分支或附加目录猜测身份。
- `WorktreesSettingsSection`：设置 › Worktrees 分区（§3.10、§3.11）。设备选择复用 `settings-scope`（与记忆页相同，只选设备）；列表与删除状态只读 inventory 服务，占用空间逐个请求，列表变化事件触发重新读取。远端设备的 inventory 返回 `MANAGED_WORKTREE_UNSUPPORTED_DEVICE_ERROR` 时显示"该设备的版本不支持"。
- 对服务层的类型依赖只经 `contract.ts`。
