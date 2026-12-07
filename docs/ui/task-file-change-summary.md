# Task File Change Summary

## 目标

任务结束后，把该任务涉及的文件改动汇总到任务标题和任务条目下方，同时保留后续接入回滚功能需要的轮次信息。

## 数据流

1. Agent runtime 的文件写入继续只记录原始 `fileChanges`
   - 会话文件追踪器在 `packages/services/src/session/fileChangeTracker.ts`
   - 每次写入都会把 `beforeContent` / `afterContent` 记到 session file change tracker

2. 任务摘要在读取任务列表时动态聚合
   - 聚合实现：`packages/services/src/session/taskChangeSummary.ts`
   - 注入位置：`packages/services/src/session/zcodeTaskService.ts`
   - 摘要字段挂在 `ZCodeTaskMeta.changeSummary`

3. UI 只消费摘要，不直接扫描完整快照
   - 格式化实现：`packages/ui/src/lib/taskChangeSummary.ts`
   - 任务列表：`packages/ui/src/TaskList.tsx`
   - 顶部标题：`packages/ui/src/App.tsx`

## 摘要结构

- `fileCount`: 任务涉及的唯一文件数
- `added` / `removed`: 按任务最终结果聚合后的总行数
- `files[]`
  - `path`
  - `added` / `removed`
  - `writeCount`
  - `lastTurnIndex`

## 回滚预留

- 真正的回滚仍然只依赖 `fileChanges`
- `changeSummary.files[].lastTurnIndex` 只是 UI 快速定位入口
- 后续如果要做“回滚整个任务”或“回滚单个文件”，直接复用 session file change tracker 的 rewind/truncate 能力

## v4 每轮文件摘要与文件撤销规划

v4 conversation 不复用旧 `session/previewFileRewind` / `session/applyFileRewind` 入口；每轮文件摘要和撤销要走 v4 投影与命令/查询边界。产品语义固定为“只撤销工作区文件修改”：撤销成功后不删除、不截断、不改写聊天历史，只把对应轮次的文件状态标记为已撤销。

### 状态与事件链路

```text
Write/Edit 等文件工具
  -> core 写入 workspace checkpoint artifact
  -> SessionEvent.CheckpointCreated(snapshotRef/diffRef/messageId/targetMessageId/toolMessageId)
  -> 同步写入既有 session_entry(runtime/workspace_checkpoint)，冷恢复时重建 checkpoint event
  -> v4 ProductProjection 按 stable messageId/turnId 归属到 turnHeader
  -> TurnHeader.fileChanges = { files, additions, deletions }
  -> 胶囊立即更新；该轮进入终态后才在消息尾部显示文件摘要

用户点击撤销文件
  -> previewFileRewind(turn/message target)
  -> core previewWorkspaceFileRewind 做 hash 安全检查
  -> UI 弹窗展示 safe / unsafe / ignored 文件
  -> applyFileRewind
  -> core applyWorkspaceFileRewind 写回或删除文件
  -> SessionEvent.RewindTriggered(scope=workspace, reason=file_summary_rewind)
  -> 同步写入既有 session_entry(runtime/workspace_file_rewind)，冷恢复时重建撤销事件
  -> v4 ProductProjection 标记该轮文件已撤销，不触发 row.removed
```

### 投影边界

- `turnHeader.fileChanges` 只承载轻量摘要：文件数、总新增行、总删除行，以及后续需要的撤销状态；不要把完整 patch 或 before/after content 放进 replayable snapshot。
- 文件明细、readonly diff patch、preview safe/unsafe 列表按需从 host/core 查询；展开面板或点击撤销时再读取 checkpoint artifact。
- `CheckpointCreated` 的 event store 是运行时内存账本；checkpoint payload 还必须写入既有
  `session_entry`，child/main runtime 冷恢复时先重建事件再执行 preview/apply。该持久化复用现有表，
  不新增数据库表或 migration；artifact 仍是 before/after 内容的唯一大对象来源。
- workspace-only `RewindTriggered` 同样写入既有 `session_entry`；否则关闭详情或重启后会把已撤销
  turn 重新投影成 active。detached child cold resume 产生新的 raw event epoch 时，以
  `SessionResumed` 重设 gateway raw cursor，但 transport sequence 继续单调递增。
- 同一轮同一文件多次改动时，摘要按该轮最初 before 到最终 after 计算；中间 checkpoint 只用于安全撤销顺序，不重复累计展示行数。
- 归属和撤销目标优先使用 stable `messageId` / `turnId` / checkpoint id；`turnIndex` 只能作为旧数据兼容 fallback，不能作为新协议的主要定位。
- `CheckpointCreated(scope=workspace|both)` 可以贡献文件摘要；shell/bash checkpoint 如果 core 判为 ignored，撤销 preview 只展示 ignored，不作为可安全写回文件。

### 撤销边界

- 只允许在 session 空闲时执行文件撤销；running、compacting、permission/elicitation 等 active 状态下入口 disabled 或命令被拒绝，避免和正在写文件的 tool loop 竞争。这个 session 锁由 `availability.rewindFiles` 表达，行上的 `canRewindFiles` 只表达该轮是否可撤销。
- 因 session 锁禁用时，文件摘要的「撤销」按钮和撤销弹窗的「撤销文件」按钮在 hover 时显示同一条固定文案：会话正在运行或有待处理的请求，完成后可撤销。不按原因区分文案。弹窗打开后才加锁时，「撤销文件」按钮同步禁用，不发命令；锁解除后恢复可用。其他禁用原因（已撤销、运行时未就绪、只读 pane、preview 中有不能安全撤销的文件）不显示这条提示。手机触屏没有 hover，只显示禁用态。
- 编辑重发不是摘要撤销：同一把 session 锁也会禁用编辑态的文件回退选项；选项的提示、选择与提交行为见[编辑态规格](./composer-edit-mode.md)。
- preview 阶段如果任一文件存在外部修改、checkpoint 缺失、checkpoint 不可读或 unsupported patch，确认按钮 disabled；apply 不做部分写回。
- apply 成功后对话行保持不变，只在对应 turn 的文件摘要面板显示已撤销状态，并可保留 diff review 入口。
- Subagent 文件撤销只使用 child projection 的 `canRewindFiles` 与 `availability.rewindFiles` 门禁；父 task 是否仍在运行不新增
  父级 guard。父任务或外部进程对同一文件的修改继续由现有 hash preview 判为 unsafe。
- 右侧 child 详情保持 conversation 只读，仅把 preview/apply 作为显式 workspace capability；不得
  因此开放 composer、edit/retry/fork/stop 或 permission/elicitation response。
- detached live child 没有直接 bootstrap record 时，首次 preview 可以 cold resume 已持久化的
  child record，但不得启动新 turn；后续 apply 仍以 `childSessionId` 为命令 session。
- apply 只恢复真实 workspace 并把目标 child turn 标为已撤销，不改写父 Agent 行、目录、父 task
  aggregate 或任一聊天历史。
- 桌面端 `desktop-continuous` 通过 live delta 更新摘要和撤销状态；手机 `/remote` 的 `web-remote-replayable` 通过同一 host projection/snapshot 恢复，不在 relay 或 main 进程下沉 session/task/stream/file 状态。
- 远程 workspace 必须沿用 `workspaceIdentity` / `remoteSessionId` 贯穿 bridge、snapshot、撤销 target 和缓存 key；身份隔离使用 `workspaceKey = workspaceIdentity?.trim() || workspacePath`。

### UI 形态

- 胶囊和消息内摘要共用同一份 checkpoint 投影，但展示时机不同：胶囊在当前轮首次文件修改后立即更新；消息内摘要只在对应模型轮次结束后显示。运行、等待工具/权限期间不显示当前轮消息摘要；成功、停止、失败的终态保留已发生修改。历史已结束轮次不因新轮运行而隐藏。不新增第二份摘要缓存或延时。
- Last turn 明细读取遇到 stale authority 时复用会话投影的 same-sub recovery。只在新 revision 到达后重查失败请求，同一 key/revision 不循环重试；成功明细按文件摘要版本复用，不随无关 revision 重读。切换会话、轮次或来源后丢弃旧请求结果，不用定时器协调。
- Git toggle 关闭普通或显式轮次 Review 时，使用同一关闭判据；关闭不能执行展开动作或改写展开偏好。已有其他标签时保持收起，关闭末标签也保持收起。目录独立 Review 不属于该关闭范围。侧栏开关通过 `aria-expanded` 暴露当前状态，不依赖翻译文案判断。
- 普通 Git Review 标签属于工作区，切换会话后 `Last turn` 必须读取当前活动会话，不能读取标签创建时的 `ownerTaskId`。显式 `reviewSource` 继续绑定其会话；A → B → A 切换只能显示对应会话的文件和保存 patch，沿用 scope/session/version 请求隔离。
- `View all changes` 复用会话的 Git Review 标签并选中 `Last turn`。该来源通过现有会话投影的 `latestFileChanges` 与文件查询读取最新有修改轮次，空轮保留，运行中跟随版本更新；切换回仓库来源仍可使用同一来源下拉。会话、Host、日志代和摘要版本共同隔离请求，旧响应不能覆盖新会话/轮次。文件 patch 不读仓库 dirty diff，不复活旧 per-turn store。

```text
checkpoint → 同一会话投影 → 胶囊实时更新 / Last turn 按需查明细
                        └→ 对应 turn 终态 → 消息内摘要
View all changes → 复用 Git Review → Last turn
```

- 每轮文件摘要显示在该 turn 的 assistant 工作区尾部，格式为 `N files changed +A -D`；移动端保持同等信息，但按钮和文件行更紧凑。
- 展开后展示每个文件的相对路径和 `+/-` 行数，不展示写入/修改次数；点击文件行或 Review 打开 code viewer diff。
- 写入/修改次数只在文件撤销预检弹窗中展示，用于解释撤销操作边界，不作为摘要行信息。
- 撤销按钮先打开 preview dialog；dialog 区分 safe、unsafe、ignored 文件，unsafe 原因必须可见。
- 手机远控继续隐藏“选择 App 打开”下拉，只保留应用内 diff review 和文件撤销能力。

## 消息内变更摘要交互

- 消息里的变更摘要默认只展开到文件列表，不再支持在单个文件行内继续展开 inline diff
- 单个文件行点击、Enter、Space 的行为与该行的 `Review` 按钮一致：打开右侧 code viewer 的 diff 预览
- `Review` 按钮保留文字入口，不展示图标，避免和整行点击入口形成重复视觉强调
- 文件行仍保留普通文件打开入口；手机远控继续隐藏“选择 App 打开”下拉，只保留应用内预览能力
- diff 预览源继续优先使用 readonly patch，没有 patch 时使用本轮 checkpoint 的 before/after snapshot

## 额外修正

- `task_error` 现在也会持久化本轮 `fileChanges`
- 这样失败任务同样能显示文件汇总，也不会丢掉后续回滚所需的数据

### 状态栏最近轮次引用（2026-11-19）

状态栏复用本文件的 V4 checkpoint/query 链路，最终规则见
[Changes](chat-summary-panel.md#7-changes最近有修改的-agent-轮次)。最新引用由完整有效
历史归约，不能从前端有界 rows.window 扫描或保存在 localStorage。每次 checkpoint 持久化
后发布轻量汇总及版本，首次修改即替换；ModelComplete 按版本补齐终态摘要，不覆盖更新的记录。
ApplyPatch 多文件、删除、移动使用同一 checkpoint artifact；已完成副作用的记录不因后续
取消或失败丢失。父子 session 独立。大内容仍仅存在 artifact 中，无新增数据库表。

checkpoint 附加存储失败时，CLI 保留已完成副作用的当前轮摘要，记录警告并继续执行；最终 ModelComplete 可发布该摘要。保存失败的 checkpoint 不提供回退能力；若最终事件也无法保存，不保证重启后恢复这些变更。

删除与移动源的 checkpoint 使用 `afterContent: null` 区分文件不存在和存在的空文件；空文件删除仍计入文件数。在线和冷恢复摘要保持相同的存在性与连续修改判定，只在行数计算时将不存在视为空内容。撤销删除要求磁盘仍不存在；外部重新创建文件时整轮拒绝撤销。缺字段的旧 checkpoint 保留原 patch 推导行为，不从空字符串猜测删除。

### 部分 checkpoint 保存失败的一致性

实际文件修改仍由 runtime 当前轮记录拥有；checkpoint 保存失败后，该路径标记为缺少完整回退记录。下一条成功持久化记录必须携带缺失路径的真实摘要；最终摘要版本较新时替换旧 checkpoint 汇总。冷恢复和详情合并相同的缺失路径事实，对缺失路径不提供不完整 patch。撤销预览将缺失路径列为 checkpoint_unreadable，整轮禁止 apply，不能仅回退可读子集并报告成功。无任何后续持久化成功时不保证恢复完整摘要，但新 checkpoint 缺少收尾证明时必须禁止撤销。兼容旧记录，不新增数据库表。

回归先注入 artifact/事件保存失败，覆盖先成功后失败、先失败后成功、同路径重复修改；断言实时/冷摘要与详情一致、preview/apply 拒绝且文件未变化。

每个有实际修改的轮次收尾写入既有 session_entry 的 runtime/file_change_summary 类型，字段经 schema 校验；恢复为摘要事件参与同一 messageId 聚合。正常轮次也保存完整性证明，以便冷恢复区分成功与收尾记录丢失。checkpoint 的可选 items 仅携带缺口路径计数，不重复保存正文。旧客户端不保证理解新缺口标识，含缺口历史不可交给旧版执行撤销。

### checkpoint 收尾与失败隔离

- 每个新 checkpoint 标记需要轮次收尾证明。runtime 在释放当前轮之前，按稳定 messageId 从唯一的 currentTurnFileChanges 生成完整摘要，并持久化为既有 workspace_file_change_summary 记录；成功、停止、模型失败走同一收尾路径，不依赖 ModelComplete。
- 已发生的文件副作用先标记 checkpoint 缺口，再判断取消。辅助摘要保存失败只记录结构化警告，不改变模型完成结果，不阻断完成事件发布。
- 冷恢复的新 checkpoint 必须找到同轮、同 messageId、版本不低于 checkpoint 的收尾摘要；没有证明时 preview/apply 均拒绝整轮撤销。任何缺口仍禁止部分写回。旧 checkpoint 无此标记，保持旧协议兼容。
- 内部 checkpointMissing 只用于摘要恢复和撤销校验；文件详情 RPC 显式选择公开字段，缺口路径无 patch，正常路径保留 patch，结果必须通过严格传输 schema。
- 回归覆盖 artifact/事件/持久化失败后的 Stop、模型报错、正常结束，以及辅助摘要写失败；使用实际内存文件系统和全新 runtime 验证 preview/apply 拒绝且文件不变。完整成功轮冷恢复仍可撤销。

### 整批结算与在线收尾摘要

- Runtime 收到 executor 的 batch_complete 结果时，在 ToolBatchComplete 事件及任意异步结果持久化之前，同步登记整批已发生的文件副作用。tool part、usage、附件或恢复锚点保存中途失败时，尚未完成 checkpoint 收尾的路径全部标为缺口；同一路径之前已有缺口时不能被后续成功清除。登记不依赖 tool part 保存成功，每次真实写入只累计一次。同批结果已经全部落盘，因此该批首个 checkpoint 的摘要即包含整批实际修改，后续 checkpoint 可携带相同版本；版本代表实际写入次数，而非已保存 checkpoint 数。
- checkpoint 与最终收尾共享当前轮修改记录；中途异常仍由既有错误路径处理，不把持久化错误伪装成工具成功。收尾证明不得遗漏同批已写文件。
- 在线投影同时消费 CheckpointCreated 和 WorkspaceFileChangeSummary，按稳定消息找到原产品轮，以版本单调更新同一 header 和 latestFileChanges。保留该行既有成功、失败、停止及文件已撤销状态，不借当前 runtime 轮次挂到后续排队消息。旧消息、已删除消息、其他 session 和低版本事件不能抢占最新引用。
- desktop-continuous 与 web-remote-replayable 使用相同 delta；Stop、模型失败、全部 checkpoint 失败时，在线摘要、详情查询和冷恢复的计数必须一致。
- 回归：同批 A/B 实际写入后，只拒绝指定完成态 savePart，允许收尾保存；在线/全新 runtime 的 preview/apply 都拒绝，A/B 均保持写入结果。投影覆盖两种 delivery、停止/失败、部分/全部 checkpoint 失败及迟到收尾、空轮保留和撤销状态。

### 辅助摘要故障边界

- 批次事件保存失败仍保留已写文件登记，尚未完成 checkpoint 的路径标记缺口；多批和同路径重复写入均只登记一次。在线与冷恢复的整轮 preview/apply 必须拒绝，不能回写成功子集。
- 冷恢复中辅助摘要查询失败只记录结构化警告，继续恢复 transcript 与 checkpoint；没有同轮完整性证明时拒绝撤销，允许继续新消息。
- 每条收尾摘要的计算和发布共享错误边界；摘要故障不改变成功或停止终态。轮次锁、active turn、配额和取消监听释放不依赖辅助结算成功。
- 回归注入第二批 ToolBatchComplete 保存失败、仅摘要类型查询失败、成功及停止收尾计算异常；检查磁盘内容、新轮准入和原有终态。

### 在途文件 IO 与原始格式恢复

- 文件工具在调用写入或删除端口前登记该次在途操作。Stop/timeout 仍取消工具，但 executor 必须等待已进入 IO 的操作确认完成或失败，再结束该工具和释放本轮；取消后禁止开始下一笔 IO。不用超时猜测磁盘是否写入，也不让迟到结果进入下一轮。
- 成功副作用直接交给当前模型步的 runtime 登记，再发布工具完成/错误事件；事件保存失败不能使副作用消失。并行批次中一个工具失败，仍等待同批其他工具完成收尾。未完成 checkpoint 的登记维持缺口，在线与冷恢复均拒绝部分回退。
- `stale_write` 表示 revision 校验在写入前拒绝：直接传播错误，不读回并归属外部内容。其他 IO 错误读回时，只有内容等于本工具预期结果且确有变化才登记；内容未变则不登记，其他结果或读回失败保留 `checkpointMissing`，拒绝整轮撤销。编码变化不能单独证明修改归属。在线与冷恢复均不得覆盖外部写入。
- 新 checkpoint 可选保存每个文件修改前的 encoding、lineEndings；删除、移动源、覆盖的移动目标分别保存各自真实格式。回退写入与失败补偿均使用该文件对应时点的格式，不沿用移动源格式覆盖目标。旧 checkpoint 缺少格式时保持旧行为。
- 验证：可控 IO 中先 Stop 再放行写入，工具完成和错误事件同时保存失败，以及未写入的 IO 失败；断言原轮登记与冷恢复安全性、下一轮无串入。真实 Node 文件适配器覆盖 UTF-8/CRLF 与 GBK 文本的删除、移动、覆盖目标，以及第二次回退写失败后的字节级补偿。
