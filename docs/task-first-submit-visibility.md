# 草稿首发：任务列表与详情同时提交

## 行为与原因

用户裁决（2026-09-15）：草稿按发送、成功转圈结束时，左侧已有并选中该任务，右侧进入同一任务详情。复用已有首发生命周期，不新增协议 ACK 字段、任务状态或超时补偿。

实测首发 accepted 已返回，初始化与 SessionStart hook 仍在运行。首输入标题事件发生于 deferred 提升之前，被 CLI 列表发布器过滤；后续摘要虽已持久化，运行 phase 仍可能是 draft，又被 Host 过滤。旧侧栏还会在每个活动帧启动全树读取并废弃在途结果，放大延迟。

## 所有者和顺序

```text
CommandInbox 接受输入 → 现有 deferred 提升 → publishCurrentSummaryToIndex
                                                ↓
                         task-facts 摄入 → tasks-index 提交 → task_created
                                                ↓
                  ProjectDirectoryProvider 接受包含真实行的 readTree
                                                ↓
               同一 UI 提交：更新目录 + handleDraftSessionCreated
                                                ↓
                       首发 Promise 完成，composer 结束 pending
```

- CLI persistence 决定是否为未提交草稿，runtime phase 只表达执行状态。未提交预热不发布到 sessions-index；已提交但未 TurnStarted 的摘要允许落入 Host 索引。
- task-facts 仍是 CLI 事实摄入入口，project Host 仍拥有 projectId/pin/archive。首次摘要落库后直接发布 task_created，不为了补行读取完整会话或等待模型/Hook。
- 共享目录仍只接受 Host readTree 的真实行。首发回调等待完整 workspaceKey + taskId 匹配，目录与原导航在同次 React 提交中更新；不构造 optimistic 项目行。
- 目录刷新合并重叠请求，在途期间收到失效通知只追加一次读取。当前读取可提交，不因持续活动饿死；切换 service/attachment 或卸载后旧结果失效。
- accepted 回调仅是 UI 在途完成工作，不是第二份输入队列。读取失败向调用方报告，离开原 pane 取消导航；都不得自动重发已接受输入。重复通知不会重复导航或生成任务。
- 桌面 continuous 与手机 replayable 共用该 UI/事实链；保留原 owner/lease、CommandInbox 去重及 replay gap/snapshot 恢复，不改 main/relay 或 runtime 创建路径。远端匹配使用 workspaceIdentity，携带原 remoteSessionId。
- 无数据库迁移。不改变已有任务发送、fork、历史打开、项目归属与排序策略。

## 创建成功后的侧栏定位

草稿首发正式提升、当前详情导航成功后，提交一次性会话定位动作。使用权威任务行的完整 workspace/task 身份及 Host/project 归属，不从 cwd 或草稿推断。侧栏按当前视图消费：按项目展开必要的外层分区和目标项目，按分组展开实际所属分组，最近更新直接定位；按未读不改变筛选。沿用各节点的原折叠和分页 owner，不改变排序、其他节点或键盘焦点。

目标行实际挂载并完成必要的展开布局后，只滚动侧栏自己的 viewport。优先同时完整展示最近的上层标题和目标行（空间允许时也展示外层标题）；已可见不滚动，空间不足优先目标行。定位完成后不继续跟随刷新；导航离开、切换视图或用户主动操作侧栏取消尚未完成的定位。定位不是首发发送屏障，不等待回复或发起新 Host 命令。

待定位时展示 Context 只传稳定的任务地址和归属/置顶字段，运行活动及标题变更不改变定位身份。取消监听覆盖整个侧栏（含 viewport 外的吸顶分组标题），即使分组归属尚未到达也接受用户取消。

分组归属提交明确失败时取消本次等待定位，不影响已创建会话和原有组织重试提示；后续组织重试不自动重新发起定位。

虚拟列表滚动后可能重新测量行高；保留同一定位意图至下一布局帧确认位置，不在第一次写 scrollTop 后立即释放目标渲染资格。满足位置后即结束，不持续跟随列表更新。

## 验收

| Case  | 场景/动作                                              | 必须断言                                                                      | 验证层      |
| ----- | ------------------------------------------------------ | ----------------------------------------------------------------------------- | ----------- |
| FSV01 | 预热草稿首发，初始化未产生下一事件                     | accepted 前发布已提升摘要；未提交草稿仍不进列表                               | CLI 单测    |
| FSV02 | 收到已持久化、phase=draft 摘要                         | 真任务行 + task_created；零 readSession/resumeSession；重复摘要不重复创建广播 | Host 单测   |
| FSV03 | 首发完成时已有目录读取在途，持续失效通知               | 不并发堆叠、不饿死；目录含行与详情绑定同次提交；同 cwd 不同 identity 不匹配   | UI 单测     |
| FSV04 | service 切换/卸载、目录错误                            | 旧响应不导航，错误可观察，不重新提交输入                                      | UI 单测     |
| FSV05 | 真实桌面发送草稿                                       | 每帧采样：首次详情帧已有侧栏行且选中；CLI/Host 存在对应事实；未首发时无任务行 | pending E2E |
| FSV06 | 左上角新建、选择目标项目，项目及外层分区均收起，再首发 | 自动展开并滚动，项目标题与新会话完整可见、选中；手动收起后不再次展开          | pending E2E |
| FSV07 | 按分组视图内新建，发送前收起目标分组                   | 等真实分组归属，自动展开并定位实际成员，不切换视图                            | pending E2E |

文本与附件共用首发回调，分别保留 prewarm 与 createSession(firstInput) 原路径。移动端用共享组件与身份单测覆盖接线，实机回归结果单独记录。codegraph 查询因 unresolved_refs 表缺失失败，影响面按源码追踪，未完成图扫描。

## 验证记录（2026-09-15）

- CLI sessions-index：21/21；Host syncer：68/68；UI 首发/身份/取消/服务换代、目录刷新与稳定化：9/9；原 composer 连续性：8/8。
- 桌面回放 `desktop-e2e-20260915132619485-p5768-b01dc2cd458ba130`：全局、项目内首发 2/2。逐帧分别记录 231/49 帧；首个详情帧都是一条新增行、可见且选中，之前的草稿帧新增行数均为 0。同时校验 Host projectId/CLI 创建时间、真实用户消息、回复及 idle；两个主请求和两个标题请求均 200。
- `pnpm typecheck`、`pnpm lint`（47 项既有 warning，0 error）、desktop `typecheck:e2e`、bootstrap `typecheck`、本 case `e2e:fixture:check` 通过。未进行手机、Windows、Linux 实机回归；没有改变这几端的接口或传输语义。
- 修改前后架构门禁均只有既有 `root/resolveConversationWorkspaceTarget.ts` 的 unmanaged-new-file；本修复没有增加违规。bootstrap scoped lint 原有 19 个 max-lines 错误（包括既有大文件 gateway）未处理。
- 扩跑 gateway 的 93 个用例有一个既有失败：Core admission ACK 后旧 revision retry/file rewind 预期 stale，实际 executionFailed。临时移除本修复的 gateway 改动重跑仍失败，其余 92 个通过。
- 全量 case coverage audit 仍受既有 28 个 pending fixture 元数据、D19/I74/I75 缩写与生成文档统计过期阻塞；本 case fixture 检查通过，不自动晋升 formal。
- 前一次双入口运行：全局通过，项目用例重复执行初始化导致等待默认工作区失败，已改为点击真实项目新建入口；一次构建在用例启动前遇到共享输出目录 ENOTEMPTY。最终使用现有 KEEP_BUILD_CACHE 开关重新编译，并由 runner 复制到本轮独立 app 目录后通过，未跳过源码构建。

## 定位验收（2026-11-25）

- 基于 staging `4d4425accc`。首次 Linux Electron 回放 `desktop-e2e-20261125040546797-p3298-31f5b3aa63ec1857` 到达真实新会话、展开且选中，滚动仍为 0。诊断轮 `desktop-e2e-20261125040944902-p6812-313806eafdd701db` 确认任务行的 `ContextMenuTrigger` 带 `data-state=closed`，并非折叠内容；限定真实折叠容器后，不再等待与布局无关的菜单状态。
- 修复后重建桌面，FSV06 独立回放 `desktop-e2e-20261125041226432-p9491-d0be3d387eae1bc3` 1/1 通过：目标在视口外、项目与外层分区收起、选择后保持收起、首发后真实滚动并完整展示标题与选中会话、手动收起后不重定位。截图 `FSV06-reveal.png`。
- 同一已验证的桌面与 Agent 构建，FSV06/07 联合回放 `desktop-e2e-20261125041529180-p12781-38ab1f2c2175e0a1` 2/2 通过（用例代码增加 FSV07，产品源码未变）。FSV07 使用真实分组新增、收起、首发与成员投影，不构造临时分组归属。保持两例 pending；本批不重跑已有 FSV05 逐帧规格，未验收手机实机、其他桌面平台、Worktree 独立创建流程。
- 同一构建回放已有 GRP06/CR-01 和 GRP10，`desktop-e2e-20261125041638397-p15450-6b59cfc87a5e0107` 2/2 通过：组织 RPC 挂起后新导航保留、共享目录仍刷新、释放后只入组一次；千行分组虚拟滚动、吸顶与折叠重载不变。

### 首轮评审后复核

- 浏览器组件真实回放 `reveal-review-final2`：FSV06 定位等待期间连续四次活动更新及一次真实目录行更新，只重渲染目标行；FSV07 通过 viewport 外吸顶标题取消等待，迟到分组成员不重新展开；主动再次定位 101 行虚拟组尾部，结束后目标完整可见、挂载不足 80 行。两例均通过，保留 pending。
- Linux Electron 完整首发规格 `desktop-e2e-20261125061558958-p24427-7bd49d2e8bd589b4`：FSV06/07 通过；FSV05 全局和项目入口各失败一次，均为草稿期间提前出现新行两帧，首个正式详情帧仍有同一选中行。
- 精确切换至未包含本次变更的基线 `4d4425accc` 重建 desktop，回放 FSV05 `desktop-e2e-20261125061851360-p26775-1d654571ee5e0b94` 两例同样失败：两入口分别为 115/31 帧，末尾各三帧草稿提前显示行，首个正式详情帧均存在且选中。与[已有问题](issues/e2e-promotion/05-first-submit-project-frame-order.md)一致，不修改首发机制或放宽断言。候选源码已精确恢复。
- 恢复候选源码并重新构建 desktop，FSV06/07 `desktop-e2e-20261125062009486-p28898-0b780fd0df617cc2` 再次 2/2 通过。类型检查、lint（0 error）、完整 MR 基线架构检查与覆盖审计通过；受影响工程测试选中零例。
- 相邻 GRP06/CR-01、GRP10 `desktop-e2e-20261125062133647-p32329-eedec25b126bf172` 再次 2/2 通过。末尾防御性处理亦覆盖无目录提交屏障时组织先同步失败的顺序，不改变成功路径；未单独测试该失败分支。
- 分组组织失败时释放本次等待资格，未单独注入组织失败回放；手机实机及其他桌面平台仍未验收。
