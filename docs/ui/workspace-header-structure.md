# Workspace Header Structure

更新 `packages/ui` 工作区 header 为左右分区结构：

- 左侧：任务名称、项目名称、编辑器快捷按钮、更多菜单
- 右侧：编辑器快捷按钮、终端切换按钮、侧边面板切换按钮

设计约束：

- 任务名作为主标题，项目名作为次级信息
- 终端和浏览器入口改为 icon-only，视觉对齐侧边栏折叠/展开按钮
- 编辑器快捷按钮显示最近一次选中的编辑器图标，主按钮直接打开当前 workspace，箭头按钮下拉切换并持久化选择；文件管理器入口继续保留在更多菜单
- Workspace header 不展示 status panel 切换按钮；status panel 的展开 / 收起由面板自身的收起按钮和 mini 摘要行承担
- 新建任务草稿态（`activeTaskId === null`）不展示完整 Workspace header；草稿态主输入区继续独占顶部注意力，只在桌面端轻量标题栏右上角保留帮助入口和 Terminal 切换入口，直到首发创建出稳定 task 后再恢复 header、workspace 上下文和 task 菜单
- 草稿态 Terminal 入口复用会话态同一按钮、快捷键提示、选中态和切换行为；macOS/普通桌面放在帮助入口旁，Windows/Linux 放在自绘合并菜单旁。手机 Web 远控不增加该桌面标题栏入口
- 侧边面板切换按钮只保留图标，不展示 Git `+added -removed` 变更摘要；Git 仓库操作由顶部目录 Git 浮层、Changes 展开层的独立 Git 区域和 Review 承载；聊天状态栏 Changes 的胶囊数字仅表达 Agent 轮次变更
- 更多菜单集中提供文件管理器、路径、任务与链路 ID 的复制能力，便于排查问题
- “Open provider config” 菜单项使用纯文本文案，复用右上角当前选中的外接应用，不单独维护 editor 状态
- Remote 窗口使用所属 Host 注入服务读取目录和 Git，不能回退到本机同路径

当前菜单项：

- macOS: Open in Finder
- Windows: Open in File Explorer
- 其它平台: Open in File Manager
- Copy path
- Copy task ID
- Copy trace ID
- Copy session ID
- Copy log path
- Open provider config

## 顶部目录 Git 浮层

普通任务顶部目录入口和侧栏项目图标按项目目录数量统一：单目录 `Folder`、多目录 `Folders`，不随展开收起变化。当前任务使用 worktree 时，顶部入口改用 `FolderGit2`；浮层中属于该 worktree 的目录也用 `FolderGit2`，其他目录保留 `Folder`。侧栏项目仍按目录数量显示，不把整个项目标为 worktree。顶部入口只显示图标，不显示 worktree ID 标签，避免挤占任务标题。Worktree ID 仅在 hover 浮层目录组显示 `<bucket>`，不带 Worktree 前缀（例如 `3f2a`）；bucket 从当前任务的 worktreeRoot 读取，不把仓库名或分支当作 ID。不标记整个项目。侧栏项目 hover 内容不变。

顶部浮层按实际执行目录分组，主目录在前；每组依次显示 Folder、目录名、可选择复制的路径、GitBranch 分支切换、FileDiff Pending sync 和 ArrowUpFromLine Commit & Push。各操作行统一 32px 高，16px 图标加 8px 图文间距；目录名、路径与操作文字共用左对齐线。分支行不能沿用通用按钮的 4px 间距与 28px 高度。分支名称占满行内剩余宽度，不沿用工具栏的 100px 上限；图标和箭头保留空间，超长名称单行省略，悬停显示完整名称。组间使用分隔线，底部仅显示一次当前任务 Last active。路径缩写使用所属 Host 的 home；远程设备状态保留。

顶部浮层与状态胶囊 Git 区域的入口统一命名为 `Pending sync` / `待同步`，复用同一翻译键；会话的 `Most recent file changes` 保持原名，避免混淆统计范围。

Pending sync 的唯一数据源为 Git `getBranchComparison`，统计上游与 HEAD 共同基点到当前工作目录的净新增/删除行数，包含已提交未推送、已暂存和未暂存修改；同一行在多个阶段修改只统计最终净差异，不将各阶段行数相加。不读 Agent 会话文件摘要。未跟踪文件复用 Git status 的有界统计与预览，不扫描忽略文件。删除后重建同名文件按共同基点比较；基点内容不可读或超过预览预算时显示错误，不猜成全新增。查询不自动 fetch。点击打开对应仓库的 Review，每次从 Changes 打开都选择 branch 数据源，复用同一仓库 Review 标签但刷新其读取状态。无 upstream 时比较 HEAD 到工作目录，仅展示本地未提交修改；尚无首个提交时使用空树基点。未关联状态显示在分支区域。两个入口均按 changes 文件列表判定显隐：空列表隐藏待同步行，文件夹按钮保留；重命名、二进制等零行数但有文件的变更仍显示。差异超过 Git 输出上限时，服务只返回部分文件，并附带 `git diff --shortstat` 得到的真实总数；待同步行显示真实总行数。总数读取失败时显示“差异过大”，不把部分行数当总数。二进制变更仍可进入 Review，行数沿用 Git 接口口径。非 Git 目录不显示 Git 行；加载、失败不可当作非 Git 或零差异。

目录绑定只通过 projectService.resolveSessionDirectories 读取；worktree 使用已持久化的 cwd 与 additionalDirectories，不在 UI 重新猜测映射。主仓库 worktree 和实际位于其中的附加目录显示 Worktree；其他仓库目录保持原路径。Git 查询和动作使用实际目录解析出的 repoRoot，因此同仓库的多个目录展示同一仓库统计。分支切换、提交/推送均复用现有操作和确认界面，不直接绕过确认执行 push。

```text
项目/任务目录绑定 → 所属 Host 服务 → 实际目录 → Git repoRoot
                                               ├─ 分支 / 未推送差异 → 目录组
                                               └─ 切换 / 提交 / 推送 → 刷新 Git
Changes 点击 → 带 Host、repoRoot 的 Review 标签 → branch diff（共同基点 → 工作目录）
```

Git 是分支与差异的 owner，会话只提供目录关联和最近活动。浮层打开时读取 Git；操作完成后刷新所有目录组，避免同仓库目录不同步。任务/Host/目录变化使旧请求失效；远端断连不能回退本机。Review 标签按任务 owner、Host、仓库隔离，读取实时 Git 而非创建会话快照。

悬停、键盘聚焦或点击打开；鼠标可移入浮层选择路径与操作。分支菜单保留目录浮层，Esc 先关闭分支菜单。Commit & Push 关闭目录浮层，在外部稳定宿主打开提交或推送对话框；取消、完成或 Esc 关闭对话框后不重新打开目录浮层；切换任务/主机时丢弃打开意图，返回原任务不重开旧对话框。Changes 关闭浮层并进入 Review，外部点击关闭浮层。浮层受可用视口限制并可内部滚动，手机触屏使用点击。支持深浅主题及中英文。

验收：单/多目录图标稳定；实际 worktree/附加目录绑定；两仓库独立分支与差异；仅有未提交修改、已提交后继续修改、暂存后继续修改、修改抵消、未跟踪文件均使用最终差异统计与预览；无 upstream/非 Git/失败；Changes 跳转目标；切换分支和提交对话框；任务切换拒绝旧响应；390px/1200px 深浅主题。浏览器验收使用真实 React 组件和受控服务响应，桌面 E2E 使用真实 Git；手机硬件结果单独记录。

回归环境：顶部 Git 与多目录项目桌面/手机 E2E 复用启动前的账号控制面夹具，营销投放返回空列表。真实营销弹窗曾遮挡项目选择入口；隔离外部投放，不通过强制点击绕过弹窗。营销专用用例仍使用自己的投放场景。

尚未创建 taskId 的远程草稿只展示当前工作目录；任务创建后改由 Host 返回目录绑定。每次打开浮层重新读取 Git 与目录绑定，切换任务或主机后丢弃旧请求结果。

### Git 查询失败隔离

目录绑定失败才阻断整个入口。逐目录 Git 查询失败仅在该目录显示错误；成功仓库按 repoRoot 去重，仍可使用。比较失败仅使待同步 Changes 显示错误并禁用 Review，不伪造零差异或无 upstream；分支切换与 Commit & Push 保留。异步结果仍按任务、Host、目录和请求生命周期隔离。回归覆盖两个入口、主/附加目录失败、反向响应顺序，以及深浅主题和窄屏。

### Review 标签来源与计数文案

会话轮次通过通用 Git Review 的 Last turn 来源展示，标签使用 `Git changes` / `Git 变更`；仓库 Review 使用 `Git changes · <仓库目录名>` / `Git 变更 · <仓库目录名>`。View all changes 复用通用 Git 标签，不另建轮次标签。标题从现有 tab 来源派生，不新增持久化状态；标签、悬停提示与标签搜索共用同一标题。路径按 Windows/POSIX 分隔符取目录名。

Changes 胶囊英文按文件数量选择单复数键，展示 `1 file changed` 与 `N files changed`；中文计数保持原样。回归覆盖单数、复数、中英文、深浅主题、窄屏及两类 Review 同时存在。

### 顶部目录 hover 连续移入回归（2026-11-23）

鼠标从图标直线或斜向移向目录面板，应连续保持展开；从面板返回按钮也保持。触发器、面板及两者之间的几何通道属于同一 hover 边界；离开整个边界才关闭。不依赖关闭延时，不扩大其他 Popover 的命中区域。面板内分支菜单及点击固定行为不变。回归使用真实逐点鼠标移动穿过间距，不能用直接跳到面板中心或点击固定代替。

顶部 Git 浮层的分组与底部分隔线统一使用 border-border/50。首组不再叠加分组顶部 padding；目录标题距外框 12px，底部 Last active 文字下留白同为 12px。组间与最后一组到 footer 的分隔线两侧各 8px；外框不降透明度。

提交／推送统一入口使用 ArrowUpFromLine（16px），包括 Review 工具栏、顶部目录浮层与 Changes 胶囊，不随当前默认操作切换图形；执行中沿用 loading 图标。具体提交、推送操作项保留各自语义图标。
