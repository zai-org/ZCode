# Subagent Tool

模型可见工具名是 `Agent`，历史别名是 `Task`。本设计文档称为 `Subagent`，但实现时需要保留 `Agent` 作为模型可见工具名，与兼容的 Claude Code 插件生态中的 agent 配置、transcript 和 SDK 事件保持一致。

## 定位

`Agent` 不是一个普通函数调用，而是一个小型 agent runtime 入口。它根据输入选择一种执行形态：

| 形态                | 触发条件                                                                                                     | 说明                                                                            |
| ------------------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| fresh subagent      | 指定 `subagent_type`，或未启用 fork 时省略 `subagent_type`                                                   | 新建独立 agent 对话，只拿到本次 `prompt` 和该 agent 自己的 system prompt        |
| fork subagent       | fork gate 开启且省略 `subagent_type`                                                                         | 子 agent 继承父会话历史、system prompt 和精确 tool pool，用于 prompt cache 共享 |
| background subagent | `run_in_background`、agent 定义 `background: true`、coordinator、assistant mode、fork gate 或 proactive 强制；ZCode 开关开启（缺省）时 Agent 工具总是后台 | 立即返回 task 引用，完成后以通知重新进入主会话                                  |
| worktree subagent   | `isolation: "worktree"` 或 agent 定义自带 worktree isolation                                                 | 在临时 git worktree 中运行，完成后无变更自动清理，有变更保留路径和 branch       |
| remote agent        | `isolation: "remote"`                                                                                        | 远程环境执行；ZCode 当前不支持                                                  |
| teammate spawn      | `team_name` 和 `name` 同时存在                                                                               | 这是 agent team/swarm，不是普通 subagent，应作为独立工具或独立模式处理          |

关键边界：普通 subagent 不是 OS 子进程，而是在同一进程内创建新的子执行上下文，再运行新的 query loop。外部进程、tmux、in-process teammate 和 remote agent 属于 agent team 或 remote task 分支，不应和普通 subagent 混成一个概念。

## 输入契约

模型可见基础输入：

| 字段                | 类型      | 必填 | 说明                                                                                       |
| ------------------- | --------- | ---- | ------------------------------------------------------------------------------------------ |
| `description`       | `string`  | 是   | 3 到 5 个词的短描述，用于 UI、task 状态、activity 文案                                     |
| `prompt`            | `string`  | 是   | 给子 agent 的任务正文                                                                      |
| `subagent_type`     | `string`  | 否   | 要使用的 agent 类型。fork gate 关闭时省略则默认为 `general-purpose`，开启时省略则触发 fork |
| `run_in_background` | `boolean` | 否   | 请求后台运行。后台任务禁用或 fork gate 开启时 schema 会隐藏该字段。ZCode 在「Agent 总在后台运行」开关开启（缺省）时不暴露这个字段，见「ZCode 当前实现」 |

`Agent` 模型可见输入不包含 invocation 级 `model` 覆盖。旧 transcript 可以保留历史
`model` 字段，但当前输入 schema 会忽略该字段；child runtime 只消费 Settings 或 Markdown
定义解析出的 Agent profile 模型。

扩展输入：

| 字段        | 类型                     | 适用范围                        | 说明                                                                                                |
| ----------- | ------------------------ | ------------------------------- | --------------------------------------------------------------------------------------------------- |
| `name`      | `string`                 | background subagent 或 teammate | 给 spawned agent 起可寻址名称。background subagent 可通过 `SendMessage({ to: name })` 继续          |
| `team_name` | `string`                 | agent team                      | 与 `name` 一起触发 teammate spawn。省略时可使用当前 team context                                    |
| `mode`      | permission mode          | agent team                      | 主要用于 spawned teammate，例如 `plan` 模式。普通 subagent 不应把它当作子 agent permission override |
| `isolation` | `"worktree" \| "remote"` | subagent                        | `worktree` 创建临时 git worktree。`remote` 当前不支持                                               |
| `cwd`       | `string`                 | gated                           | 让子 agent 在指定 cwd 中运行。要求绝对路径，并且与 `isolation: "worktree"` 互斥                     |

ZCode 需要把 schema gating 做成能力协商结果，而不是在 tool 内散落 feature flag。`cwd` 的绝对路径和与 worktree 的互斥关系也应进入 `validateInput`，不能只放在 prompt description。

## 输出契约

公开 output schema 主要有两类：

| `status`         | 字段                                                                  | 说明                                                                  |
| ---------------- | --------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `completed`      | `prompt` 加 `agentToolResultSchema`                                   | 同步完成，返回子 agent 最终文本、usage、tool use 数、耗时和 `agentId` |
| `async_launched` | `agentId`、`description`、`prompt`、`outputFile`、`canReadOutputFile` | 后台启动成功，结果稍后通过 task notification 返回                     |

内部还有两个分支：

| `status`           | 说明                                                         |
| ------------------ | ------------------------------------------------------------ |
| `teammate_spawned` | team/swarm 分支，返回 teammate id、name、team、pane 等信息   |
| `remote_launched`  | remote 分支，返回 remote task id、session URL 和 output file |

`agentToolResultSchema`：

| 字段                | 类型                               | 说明                                                           |
| ------------------- | ---------------------------------- | -------------------------------------------------------------- |
| `agentId`           | `string`                           | 子 agent ID，也是 transcript/task/output 的关联键              |
| `agentType`         | `string?`                          | agent 类型。用于 one-shot 内建 agent 跳过 continuation trailer |
| `content`           | `{ type: "text"; text: string }[]` | 子 agent 最终文本块                                            |
| `totalToolUseCount` | `number`                           | 子 agent 内部 tool use 总数                                    |
| `totalDurationMs`   | `number`                           | 总耗时                                                         |
| `totalTokens`       | `number`                           | 最后一条 assistant usage 汇总出的 token 数                     |
| `usage`             | provider usage object              | input、output、cache、server tool use、service tier 等         |

模型可见序列化不是原样 JSON：

- 同步完成时把 `content` 直接交给父 agent，再追加 `agentId` 和 `<usage>` trailer。`agentId` 行：
  `(use SendMessage with to: '<id>', summary: '<5-10 word recap>' to continue this agent)`。usage 缺失时不输出 `subagent_tokens` 行。
- `Explore` 可以用 SendMessage 继续，所以同步结果同样带 `agentId` 和 usage trailer。
- 同步报告：先输出 `[Subagent hand-back]` 说明段（报告是模型输出，不代表用户授权），再输出报告；报告先把 `\r\n`、`\r`、`\u2028` 等换行变体统一成 `\n`，再逐行缩进两格，报告里顶格的伪造框架行因此可以识别。报告取子代理本次运行最后一个模型 step 的正文；最后一步正文为空时，倒序取本次运行里最近一个正文非空的 step（报告常写在带工具调用的那一步，最后一步只回空正文，或在 Stop hook、guide 续跑后回空），只取正文，不取 reasoning。step 只指子代理自己主循环的模型请求（`querySource: "subagent"` 的 `ModelComplete`）；压缩、goal 校验、标题生成等 sidecar 请求也写 `ModelComplete`，但不算 step，所以轮中压缩的摘要不会被当成报告，压缩前写的报告仍能取到。所有 step 都没有正文时才用 "(Subagent completed but returned no output.)"，同样套框架。前台结果与后台通知用同一份报告。框架只按返回路径决定：后台运行（含前台超时转后台）完成时，task-notification 的 `<result>` 是原始报告，不套框架、不缩进；默认前台还是后台不影响这条规则。这段文本只给模型：父对话里的 Agent 卡片只有单行摘要、不展开，过程和输出从右侧 tab / 手机抽屉按 child session 查看，所以框架前缀不出现在界面上。
- 同步失败：子代理已经开始运行、runner 已把 task 记为 failed 之后报错时，Agent 工具调用仍是失败，卡片仍显示"执行失败"，`error.message`、`code`、`detail` 与 hover 仍只有 provider 原文。只给模型的错误文本在原文之后空一行追加三段：
  1. 本次运行有正文时，先写截断说明 `Everything below is PARTIAL output recovered from the agent before it was cut off. The agent did NOT finish its task — treat these results as incomplete.`，再写部分报告。部分报告按"同步报告"的规则从本次运行 `querySource: "subagent"` 的 `ModelComplete` 倒序取最近一段非空正文，同样套 `[Subagent hand-back]` 框架；超过 1 万字符时只保留头尾。本次运行没有正文时不写这一段。
  2. 与同步完成相同的 `agentId` 行，父模型可以用 SendMessage 续接这个子代理。
  3. `<usage>` trailer：`subagent_tokens` 与同步完成同一口径，累加本次运行 `ModelComplete` 和已计费的失败请求（`model_request_failed`）的 usage，都没有时不输出；`tool_uses` 是本次运行各 step 请求的工具调用数之和；`duration_ms` 是到失败为止的耗时。只认本 child session 的事件，event sink 转发的其他 session 事件不算。

  是否追加与错误类型无关：工具调用状态保持失败，原文仍在第一行，所以不按限流、过载等类型筛选。子代理启动前失败（child session 未就绪、task 已撤销）或被停止（killed）时不追加；写失败产物或发出 `SubagentStopped` 本身出错时，抛出的是那个 I/O 错误，也不追加；父 turn 被取消时，执行器自己的取消结果先生效，同样不追加。交接数据作为不可枚举属性直接加在原错误上，不复制错误，错误身份与 stack 不变。部分报告不进入错误的 `context`，所以不写进日志；这段文本随 tool part 的 `metadata.modelContent` 持久化，冷恢复后原样重放，bootstrap `message-mapper` 发给 App 前会剥掉它，界面上不出现。冷加载时失败行的身份与子会话入口来自 part 上的结构化身份，见下文「Transcript 与 Resume」。后台运行（含前台转后台、SendMessage 续接）失败时，失败通知的 `<result>` 按同一规则带部分报告，见下文「后台终态通知」。

- 后台启动文案：首行带 "(This tool result is internal metadata — never quote or paste any part of it, including the agentId below, into a user-facing reply.)"，第三行说明结果到达前不得报告或猜测；无 output file 时以 "In your own words, briefly tell the user what you launched — do not echo this tool result. …" 结尾。有 output file 时给出 `output_file` 和不读取提示；提示不提 transcript，因为输出文件是子代理输出文本，不是 JSONL transcript。只有父 agent 拥有 `Read` 或 `Bash` 时才提示 output file。App 按 "Async agent launched successfully." 前缀等四个片段识别后台启动，新文案仍满足。
- 压缩后的任务状态：compaction 补回运行中的 agent 和结束不到 30 秒的 agent（不分前台后台），文字不带输出文件路径。规则见 [rewind-compact](../rewind-compact.md) 的“后台任务状态”。
- 后台终态通知（`<task-notification>`）：每个字段单独一行，顺序是 `task-id`、`tool-use-id`、`output-file`、`status`、`summary`、`note`、`result`、`usage`。只转义 `& < >`，引号和撇号原样保留。
  - `status` 只有 `completed`、`failed`、`killed` 三个值；子代理 parked 时的中间通知是 `parked`，见下文「子代理自己的后台工作」。
  - summary：completed 是 `Agent "<description>" finished`；failed 是 `Agent "<description>" failed: <原因>`，原因为空或只有空白时写 `Unknown error`（结构化 error 相同）；killed 按停止者区分：模型用 TaskStop 停止是 `Agent "<description>" was stopped by ZCode`，用户在 App 里停止是 `… was stopped by user`，系统停止（rewind、闲时任务收尾等）是 `… was stopped`。
  - `<note>` 每条都有，终态通知的固定文字：`A task-notification fires each time this agent stops with no live background children of its own. The user can send it another message and resume it, so the same task-id may notify more than once.` 子代理 parked 时发的中间通知用另一句 summary 和 note，见下文「子代理自己的后台工作」。
  - `<result>`：completed 时是原始报告。failed 时是本次运行的部分报告：按"同步报告"的规则取本次运行最近一段非空 step 正文，与同步失败取同一段，但不套框架、不加截断说明；本次运行没有正文时不带 `<result>`。killed 不带 `<result>`。`task-id` 就是 agentId，父模型可以据此用 SendMessage 续接失败的子代理。
  - `<usage>` 只在 completed 和中间通知（`parked`）时出现：`<usage><subagent_tokens>N</subagent_tokens><tool_uses>N</tool_uses><duration_ms>N</duration_ms></usage>`，缺的字段不输出。
  - 不再输出 `<error>`。终态和失败原因另由通知命令的 `originMeta.subagentResult`（`{ status, error? }`，error 只在 failed 时出现，与 summary 里的原因同一字符串；超过 2000 字符时截到 2000 字符并以 `…` 结尾，summary 不截断）结构化下发，随通知消息的 metadata 持久化。App 读状态和失败原因以它为准，不解析 summary；旧会话没有它，读 `<status>` / `<error>`。多条通知合并成一轮时，合成的 originMeta 只保留基字段，不带 subagentResult，失败详情退回该任务自己的整句 summary。App 按 `<task-notification>` 块逐条解析：每块只读块内的标签，按各自的 `tool-use-id` 更新对应的行；只有一个块时才使用 `originMeta.subagentResult`。跨块读取会把下一条通知的 `<result>` 当成前一条失败任务的原因，后面的任务也得不到终态。failed 且带 `<note>` 的块（只有 local agent 通知带 `<note>`），App 解析时丢弃 `<result>`：它是只给模型的部分报告；合并轮没有结构化 error，App 的失败原因会依次退到 `result`，不丢弃时卡片 output 和失败 hover 显示的是半截正文，而不是 summary 里的失败原因。workflow 失败通知不带 `<note>`，它的 `<result>` 照常读取。
  - 整条通知超过 120 000 字符时截断（防止单条通知过长）。
- remote 启动时提示父 agent 简短告知用户已启动，然后结束本轮。
- 子 agent 的结果不会自动展示给最终用户，父 agent 必须负责总结或继续执行。

### 胶囊单项停止

父会话胶囊的前台与后台运行项共用 `stopSubagent` 命令，不改变模型可见的 Agent 或
TaskStop 工具 schema。runner 发布 child 已持久化后的启动事件时携带可停止的真实 task
身份及每次执行新建的 `executionId`；V4 `subagents.running.stopControl` 仅在当前 runtime 有
单项停止能力时提供 `{ taskId, executionId }`，冷恢复、失效、结束时移除。App 不从
`agentId` 或 `backgroundWorks` 猜测能力。命令在父 runtime 校验归属、运行态和执行实例，
并在停止提交前再校验一次，防止迟到的 Stop 停止同一 agentId 经 SendMessage 恢复的新执行。
无能力、无目标、身份不匹配或已终结均明确拒绝。

停止按 task 原有控制器取消，并先确定唯一终态：前台只经原 Agent 工具调用返回停止
结果，不入后台通知队列、不把 stopped 覆写为 failed；后台继续发 killed 通知和
SubagentStopped(stopped)。自然完成与停止竞争只能由先提交的一方生效；其他并行 child
和父执行不受影响。桌面 continuous 与手机 replayable 共享同一 V4 能力投影和父 runtime 门禁。

### 后台 Agent 无进展提醒

原则：运行时只负责「发现并报告」，停掉还是继续等由主代理决定，不做一刀切的超时。主代理结束回合、
空闲等通知时，否则没有任何渠道发现后台 Agent 卡住。

- 进展：child 的新模型请求或回复、工具调用开始或结束、审批结束。Bash 每秒的 `ToolCallProgress`
  心跳不算（卡死的命令也在发心跳），流式 token 不单独算（模型流有自己的 idle timeout）。
  等待用户审批期间不提醒（在等人，界面上已可见）。parked 期间也不提醒（在等自己的后台工作，见下文
  「子代理自己的后台工作」）。审批按工具调用计：并行工具组里多个审批同时挂起时，
  要全部结束（批准、拒绝，或该工具调用以结果/错误结束）才恢复计时。审批请求的发布可能晚于超时、
  取消后的结束事件：已结束的审批（按 requestId）或工具调用（按 toolCallId）再收到迟到的
  `PermissionRequested` 时不再挂起。child 事件按所属执行（`executionId`）归属：SendMessage 恢复成新
  执行后，旧执行的迟到事件不改写新执行的活动快照。
- 状态：进展事实只写在 `RuntimeTaskRegistry` 的 local_agent 快照上（`activity`：最后进展时间、
  在途工具及一行摘要、等审批的工具调用，`waitingForPermission` 由它派生），由父 runtime 的 child
  event sink 写入。停滞钟
  （`subagent/background-stall.ts`）只持有每个 Agent 的提醒次数，其余从快照派生，registry 变化时
  对齐唯一的定时器。
- 节奏：无进展 15 分钟首次提醒；主代理不停止它（即「继续等待」）时，下一次间隔加倍：30 分钟、
  60 分钟……上限 4 小时。有新进展后计数清零，回到 15 分钟。Agent 结束或会话关闭后不再提醒。
  `RuntimeConfig.subagents.backgroundStallNotifyMs` / `backgroundStallMaxIntervalMs` 可覆盖。
- 开发验收用环境变量 `ZCODE_SUBAGENT_STALL_NOTIFY_MS`（bootstrap 读取，只改首次阈值，毫秒）：
  - 优先级低于 `runtimeConfig.subagents.backgroundStallNotifyMs`；
  - 不是纯数字或 ≤ 0 时不生效，用默认 15 分钟；
  - 低于 10 秒按 10 秒：每次提醒都会在父会话空闲时开一轮模型调用，间隔从极小值加倍要几十轮才到
    分钟级，误设会在短时间内产生大量模型请求；
  - 很大的值（例如想借它「关掉」提醒）照样生效。`setTimeout` 最多只能等 2^31-1 ms（约 24.8 天），
    超过时 Node 会改成 1 ms；停滞钟每段最多等这么久，到点先判断是否真的到期，没到就再排下一段，
    不会变成忙循环。`runtimeConfig` 传入的值同样适用；
  - 生效值记在 runtime 配置日志的 `subagentStallNotifyMs`。
- 投递：与终态通知同一条后台通知队列（`enqueueBackgroundTaskNotification`）：父会话空闲时开一个
  model-only 新回合，正忙时在回合内插入。`originMeta` 为 `backgroundSource=subagent`、`workId=agentId`、
  标题「<描述> — no progress for N min」，不带 `subagentResult`，因此不改变 Agent 卡片状态；新增的
  `subagentStall` 键只供 CLI 把提醒排除在「消费了后台 Agent 结果」的埋点之外，App schema 会剥掉它：
  - 回合的 `backgroundSource`（App 据此记 `message_source`）只看批内的真实结果；只有提醒的一轮不带
    来源，不记成 `background_subagent`；
  - 同批有其它 Agent 的终态通知时，`<task-notification>` 排在提醒前面：App 与 V4 只在整段输入以
    `<task-notification>` 开头时逐条解析终态并更新工具行。这一轮的标题和代表任务（`workId`）按同一
    顺序取，标题先列结束的 Agent；
  - 出队时提醒已不成立就丢弃：Agent 已结束、生成提醒后有了新进展、正在等审批、已 parked，或已被 SendMessage
    恢复成新执行（`subagentStall` 带生成时的 `lastProgressAt` 与 `executionId`，出队时对比）。父会话
    正忙时提醒要排队到回合结束，这期间情况可能已经变了；模型不会读到过时的「无进展」。
    丢弃的提醒（以及 sealed 子会话里被丢弃的后台 Bash 通知）在 session input 账本里结算为
    `discarded`，等入账写完再结算；否则残留的 `admitted` 会让会话常驻池一直认为有未处理输入，
    挡住空闲时的插件自动重载。
  - 恢复时的上一代对账（下一节）只认 `<task-notification>` 块里的 task-id：收到过提醒、随后随进程
    崩溃的 Agent 仍然报中断。
- 正文（description、工具名与摘要在 XML 块和说明里都按 XML 转义；描述单行、限 200 字，轮标题同此；
  在途工具最多列 5 个，其余只给个数；整条按标准通知上限截断）：系统通知横幅 + `<background-agent-stall>` 块（task-id、描述、已运行与无进展时长、最后进展
  时间、在途工具及摘要、下次报告时间）+ 说明。刻意不用 `<task-notification>`：App 把带
  tool-use-id 的该标签读成 Agent 终态，未知 status 会落成「已完成」。说明先讲「这是状态报告，
  不是失败；测试、构建、仿真、带 sleep 的轮询常常更久」，再讲「符合预期就什么都不做、结束回合」，
  最后才是「只有有具体证据表明卡住时才用 TaskStop」。
- 主代理的手段：`TaskStop` 停止（已有）；不新增「继续等待」工具，不停止即继续等。主代理没有 `TaskOutput`
  （2026-11-20，见「ZCode 当前实现」），提醒里的在途工具与无进展时长就是它看到的进展，说明里不再提 `TaskOutput`。
  有 `TaskOutput` 的 workflow actor（`/expert` 节点后台启动的 Agent）用 `block=false` 读运行中 local_agent 的
  `activity`（与提醒同一份事实，工具名与摘要按 XML 转义；parked 时带 `<parked>true</parked>`，见「子代理
  自己的后台工作」），不只给空输出。
  `SendMessage` 要等 child 下一个工具轮才生效，卡在工具里时不作为手段。

| | 前台 activity watchdog | 后台无进展提醒 |
| --- | --- | --- |
| 活动 | 任何 child 事件（含 Bash 心跳） | 模型请求/回复、工具开始/结束、审批结束 |
| 动作 | 静默一个模型流 idle 窗口后中止（`ToolTimeout`） | 只报告给父会话，由主代理决定 |
| 原因 | 父回合被前台 Agent 阻塞，必须兜底 | 父会话不被阻塞，交给模型判断 |

### 子代理自己的后台工作

用词：child runtime 指子代理内部独立的 `AgentRuntime`，有自己的命令队列和 steer；main 指启动子代理的父 Agent。
后台工作指 child registry 里 `isBackgrounded && status === "running"` 的任务（与 `hasRunningBackgroundRuntimeTask`
同一判据）：后台 Bash、workflow，以后放开嵌套时也包括后台 Agent。

```text
后台启动的子代理（registry status 一直是 running，直到终态）

首轮 executeTurn 返回
  └─► 每次 child runtime 的 registry 变化、写入事件、命令队列清空时，在下一个微任务里按顺序检查：
       ① 首轮之后 child runtime 写过 TurnError 事件？ ── 是 → 按失败结束：close() 停止剩余后台工作
       ② child runtime 有一轮在跑或在队列里？         ── 是 → 不结束；若之前 parked，去掉 parked
       ③ 没有后台工作？                               ── 是 → 正常结束：close()，runner 发终态通知
       ④ 否则                                         ── 若之前不是 parked → 标 parked，给 main 发中间通知

parked 之后开始新的一轮：
  · 后台工作结束 → 它的 task-notification 进 child runtime 自己的命令队列 → 队列开始新的一轮（与 main 相同）
  · main 调 SendMessage → 这次运行的等待是 parked → childRuntime.executeTurn(消息) → 立即再检查一次，去掉 parked
TaskStop、App 停止、main 关闭：close() child runtime，停止后台工作

前台启动的子代理（含前台启动后转后台的）：首轮结束 → 运行结束 → close()，停止后台 Bash
```

- 前台启动还是后台启动，看创建 child runtime 时记下的 `startedInForeground`（见「ZCode 当前实现」）。
  - 前台启动的子代理在最终回复时结束，`close()` child runtime，停止它的后台 Bash。child 的后台 Bash
    文案写的「最终回复时终止」（见 [04-bash.md](04-bash.md)）与此一致。前台启动后转后台的，仍按前台处理。
  - 后台启动的子代理首轮返回后不立即结束。端口（`runtime/methods/subagent.ts`）调用
    `waitForChildRunEnd`（`subagent/child-run-end.ts`），用 `childRuntime.onResidencyWorkChanged` 订阅，
    按上图检查。检查推迟到下一个微任务：后台 Bash 结束时，registry 改为终态和通知放进 child 命令队列在同一段
    同步代码里，立即检查会同时看到「没有后台工作」和「队列为空」，误判为运行结束。
  - 命令队列清空时也调用这些订阅（`drainRuntimeCommandQueue` 末尾，见
    [session-runtime-lifecycle](../session-runtime-lifecycle.md)）。否则一轮结束时 registry 和事件都没有变化，
    没有人检查。
- child 返回前（前台最终回复、后台正常结束、失败、收到取消后返回），端口开始 `close()`，不等它完成就返回执行结果。
  返回之前，端口在同一段同步代码里把关闭的 promise 交给 runner（`registerCleanup`），runner 把它记在 agentId 名下
  （见「SendMessage 当前范围」）：SendMessage 恢复、port 关闭、session 关闭都要等它；执行结果、终态、通知不等它。
  原因：执行结果和资源回收分开。`close()` 里有没有上限的部分（见下），卡住时结果和终态照常交出，只挡住恢复和关闭；
  旧 runtime 关闭完之前，不能在同一个 child session 上再开一个 runtime。
  - 闲时（off-peak）的模型绑定在开始关闭时释放，不等关闭完。绑定只管 child 的模型请求，这些请求都在 child 自己的
    一轮里（child 不生成标题，也不做记忆召回和提取）：`close()` 一开始就中止正在跑的一轮
    （`stopActiveForegroundExecution`），之后的新请求被绑定拒绝。子代理的 registry 记录在认领终态之前一直是
    running，带着闲时执行的 id，所以释放到认领之间闲时任务不会提前完成。等关闭完再释放的话，关闭卡住时闲时任务
    一直不能完成。
  - child 自己结束（最终回复、正常结束、失败）时，runner 拿到执行结果后收尾。看门狗超时、父级取消或停止时，runner
    不等 child 返回就按中止收尾；这时 child 执行还没 settle，同样记在 agentId 名下，挡住 SendMessage 恢复。
  - `close()` 停止 child 的后台 Bash：执行端口发出终止信号（POSIX 上是 SIGTERM，Windows 上是 `taskkill /T /F`）后
    立即按已取消结算，不等进程退出；`close()` 等追踪器写完事件，通常只要几毫秒。POSIX 上不响应 SIGTERM 的进程
    1.5 秒后由 SIGKILL 结束，这一步不在 `close()` 的等待里（这个进程只写自己的输出文件，不写 child session）。
    `close()` 还等 child 的其他常驻工作（例如取消后还在收尾的一轮）；这些等待连同上面的追踪器，都没有超时。
  - 关闭和收尾同时进行：child session 里后台 Bash 的 `BackgroundTaskCompleted`（cancelled）可能写在父会话的
    `SubagentStopped` 之后，child 详情里这个 Bash 会多显示几毫秒运行中。父会话的显示和模型看到的内容不受影响。
  - 关闭失败时只记 warn 日志（`event: subagent.cleanup.pending`），句柄留给 owner 关闭时重试；交给 runner 的 promise
    不会 reject。
  - 原来还有常驻工作时（例如失败时还在跑的后台 Bash）不等关闭、也不登记就返回，这是改用 `close()` 之前 `retire()`
    时期留下的条件（`retire()` 要等后台工作自己结束，子代理的后台 Bash 最长要等 1 小时）。
- 结果：端口在 child 的 `eventSink.onSessionEvent` 里保存本次运行的 `ModelComplete`、模型请求失败事件和
  `TurnComplete`。运行结束时，`response` 取最后一个未取消的 `TurnComplete` 的回复，`events` 是保存下来的事件。
  runner 照「同步报告」的规则取报告：`response` 为空时，倒序取本次运行最近一段非空 step 正文。用量和工具调用数按
  整次运行统计。每一轮的事件都在命令队列清空之前经过
  `onSessionEvent`，所以检查时事件已经保存好。
- 失败：首轮之后 child runtime 写出 `TurnError` 事件时，运行立即按失败结束。失败原因取事件 payload 的错误文字。
  开始 `close()` 停止剩余后台工作，已经在命令队列里的下一轮随之取消，不覆盖这次失败；然后按首轮失败收尾
  （failed 通知、`metadata.json` 写 `failed`）。已知限制：
  - `TurnError` 的错误文字已压缩空白、最长 500 字符；首轮失败用的是原始错误文字。根因相同，格式不同。
  - 不写 `TurnError` 的失败（回合主流程之外的失败，例如写入失败；后台通知写入失败）检查不到。这时运行在
    child runtime 没有工作后按完成结束，报告是最后完成的一轮。main 遇到这类失败也只记日志，不会卡住。
- 停止：TaskStop、App 停止、main 关闭沿用原来的停止路径（killed），`close()` 停止后台工作。
- parked：
  - registry：任务 status 仍是 `running`，加 `parked: true`，与 `activity.waitingForPermission` 同一做法；进入
    终态时去掉。从 parked 进入终态（停止、失败）与从 running 进入终态相同：runner 发的 `BackgroundTaskCompleted`
    显式带 `parked: false`，与 `cancellable: false` 同一做法。事件合并时忽略缺席的字段，不带就会留下 `parked: true`。
  - 只有 `waitForChildRunEnd` 决定进入和去掉 parked（检查 ④ 和 ②），runner 的 `noteParked` / `noteUnparked`
    执行。SendMessage 不直接改 parked，见下文。
  - 进入 parked：`metadata.json` 的 `status` 写 `parked`；给 main 发 `BackgroundTaskUpdated`（`parked: true`）。
    后台工作里没有后台 Agent（`local_agent`）时给 main 发中间通知；有后台 Agent 时不发，它的终态通知会让 child
    runtime 开始新的一轮。ZCode 子代理现在不能派生 Agent，这条规则为以后放开嵌套准备。
  - 去掉 parked（child runtime 开始新的一轮）：`activity.lastProgressAt` 设为当前时间，`metadata.json` 写回
    `running`，给 main 发 `BackgroundTaskUpdated`（`parked: false`）。
  - `metadata.json` 的写入按顺序执行：启动（`running`）、`parked`、`running`、终态，每次等上一次写完。
  - `waitForChildRunEnd` 的错误规则只有两条：
    - 读 child 的状态（`TurnError`、在跑或排队的一轮、后台工作）时抛出的异常结束等待，这次运行按失败上报。
      检查在微任务里运行，漏出去会成为进程级的未捕获异常，等待也不再结束。
    - 进入和去掉 parked 的登记（`onParked` / `onUnparked`）同步抛出时（例如 registry 的订阅者抛出），等待把异常交给
      `onCallbackError`，继续等：这次运行照常继续，后台工作结束后仍开始新的一轮，仍发终态通知。子代理端口在
      `onCallbackError` 里只写一条 warn 日志（`event: subagent.parked.note_failed`）。
  - 登记里的异步步骤不等待：`metadata.json` 改写和 `BackgroundTaskUpdated` 失败时分别写
    `subagent.metadata.status_update_failed`、`subagent.parked.event_failed`；中间通知入队失败写
    `subagent.background.notification.failed`。
  - 无进展提醒跳过 parked 的任务：没有进展是在等后台工作，不是卡住。开始新的一轮时重设进展时间，计时从那时
    开始。
  - `TaskOutput`（`block=false`）的 `activity` 带 `parked`，为 true 时文字多一行 `<parked>true</parked>`
    （与 `<waiting_for_permission>` 同一做法）；`no_progress_for_ms` 照常增长。不报 parked 时，读的一方只看到 running、
    没有在途工具、无进展时长一直增长，可能当作卡住而 TaskStop，连带停掉子代理的后台工作。2026-11-20 起只有 workflow
    actor 有 `TaskOutput`（见「ZCode 当前实现」），主代理看 parked 只靠中间通知。
  - App：`parked` 只由 runner 发出：进入和去掉 parked 时的 `BackgroundTaskUpdated`（`status: running`、`parked`、
    任务身份与描述），以及终态事件里的 `parked: false`。Agent 工具的后台任务追踪器（每秒读一次快照、内容变化才发
    事件）不读也不发 `parked`。这样 parked 的变化立即到达 App；SendMessage 恢复的运行没有追踪器，同样能显示
    parked。事件按调用顺序写入 event store：进入和去掉 parked 都发生在等待结束之前，终态事件在等待结束之后，
    所以终态之后不会再出现 parked。V4 `subagents.running` 里这一项的 `status` 仍是 `running`，另带 `parked: true`，
    界面显示「等待后台任务」，保留停止按钮，见 [Subagent Session Directory](../../../../../../docs/subagent-session-directory.md)。
  - 协议兼容：parked 不作为新的 `status` 值，而是可选字段。远程场景里旧桌面可能连到新 CLI：`status` 是闭集枚举，
    收到不认识的值会拒收整帧；`runningSubagentSummarySchema` 和 `backgroundWorkSummarySchema` 不是 strict，不认识的
    字段会被丢掉，旧桌面照常显示 running。旧版子代理查询（`zcodeSessionRunningSubagentSchema`）是 strict，新字段也
    会被拒收，所以那里 parked 的子代理只报 `running`，读它的 TUI 不显示 parked。桌面的状态面板和子代理目录的运行中
    分组读 V4 `subagents.running`，看 `parked` 字段显示「等待后台任务」。
  - V4 `subagents.running` 的 `parked` 只有一个来源：V4 `backgroundWorks` 里这个 child 的子代理项是 running 且带
    `parked: true`，并且 `subagents.running` 里这一项的 `status` 是 `running`（waiting、blocked 不显示 parked）。
    live 路径（`materializeSubagentProjection`）和冷启动种子用同一个判断。冷启动种子（publisher 首次 hydrate 或
    强制重建时，`seedSubagents` 用旧版子代理查询的结果整体替换 running；已经 hydrate 过的 publisher 直接复用，不用
    种子）本身没有 `parked`；不按 `backgroundWorks` 补上时，parked 的子代理在 main 这边写入下一个事件之前一直显示
    运行中，main 空闲时会持续到 parked 结束。
- 中间通知：与终态通知同一队列、同一格式（见上文「后台终态通知」）。
  - `status` 为 `parked`，summary 为 `Agent "<description>" is waiting on its own background work`，`<note>` 为
    `This agent stopped with background work of its own still running. It may resume on its own when that work completes or reports, and the same task-id notifies again if it does; the result below may be interim.`
  - `<status>` 用 `parked` 而不用 `completed`：崩溃后的对账靠它区分中间通知和终态通知（见下一节），不解析 summary
    和 note。
  - `<result>` 是这一轮的报告（同「同步报告」的取法），`<usage>` 统计到此为止。
  - `originMeta` 不带 `subagentResult`：它是这次运行的结构化终态，中间通知不是终态。带 `subagentInterim: true`：
    中间通知不计入「消费了后台 Agent 结果」的埋点（`backgroundSubagentResultConsumed`、
    `message_source=background_subagent`），与无进展提醒的 `subagentStall` 同一做法，App schema 剥掉它。
  - 不把任务标成 `notified`：运行结束时同一个 task-id 还要发终态通知。每次进入 parked 发一条。
  - App 照常按块解析：没有 `subagentResult` 时读 `<status>`；`parked` 不是 failed / lost / stopped / killed，Agent
    卡片附上这条通知，按 completed 显示；运行中的状态看 `subagents.running` 这一项的 `parked`。终态通知到达后卡片换成终态。
- SendMessage（见下文「SendMessage 当前范围」）：每次投递前先调用这次运行的等待的 `startTurnIfParked`。它在一段
  同步代码里完成三件事：确认等待是 parked 且还没结束；用 `childRuntime.executeTurn(消息)` 把消息作为新的一轮
  同步放进 child 命令队列；立即再检查一次，队列里已有这一轮，检查 ② 去掉 parked。不是 parked 时什么也不做，
  返回 false。
  - 是 parked：返回 `queued`，文案多一句（见下文「SendMessage 当前范围」）。之后到达的 SendMessage 看到的不是
    parked，照下一条 steer 进这一轮。这一轮失败会写 `TurnError`，按上面的失败处理。
  - 为什么三件事要在同一段同步代码里：
    - 确认和入队之间等待不能结束，否则这一轮会进入已开始关闭的 child runtime。
    - 入队后不立即检查的话，要等 child 写下这一轮的第一个事件，下一个微任务里的检查才去掉 parked。在那之前
      到达的第二条 SendMessage 仍看到 parked，也排成单独的一轮；第一条的一轮失败、这次运行已按失败结束时，
      排着的第二轮仍会调用模型，结果没有去处。
  - 入队失败（例如已取消）时队列里没有这一轮，检查不改 parked，不需要改回。parked 仍只由 `waitForChildRunEnd` 改。
  - 不读 registry 的 `parked`：它要到写入终态时才去掉。最后一个后台工作结束时没有给 child 发通知（例如用户停止
    child 的 Bash 时进程已不在，记为 `lost`），等待随即结束，之后 runner 才写入终态；
    这段时间里 registry 仍是 parked。按它开始的一轮会在已开始关闭的 child runtime 上调用模型、执行工具，结果没有去处，
    回执还说会再通知。等待结束后 `startTurnIfParked` 一律返回 false，这时的消息按下面「不是 parked」处理：
    steer 得到 `no_active_turn`，重试用完后返回失败，模型再发时按已结束的 agent 恢复（见「SendMessage 当前范围」）。
  - 不是 parked：照原来 steer 进正在跑的一轮。一轮刚结束、还没标 parked 的那几毫秒里到达的消息，steer 得到
    `no_active_turn`，10ms 后重试时已是 parked，走前一条。第一条的一轮已入队、还没开始时，steer 同样得到
    `no_active_turn`，按同一重试等它开始；它在重试之间已经结束时，消息看到 parked，作为新的一轮。
- 进程崩溃：`metadata.json` 停在 `parked` 的 Agent 按被中断处理，见下一节。

### 上一代 runtime 遗留的 Agent

同一个 workspace 的父会话与全部 child 跑在同一个 runtime 进程里。进程意外退出（例如系统可提交
内存耗尽，Windows 退出码 `0xE0000008`）时 child 随之结束，但不会写 `SubagentStopped`、也不会
发 task-notification；新进程的 `RuntimeTaskRegistry` 是空的，持久化的后台启动记录与停在 running 的
Agent part 也不会被改写。旧行为因此把这些 child 永久投影为 running（胶囊计时一直走、停止找不到
目标），模型也不知道它们已经没了。

「登记表里没有它」还有第二种来源：本进程里父会话 runtime 被常驻池回收（无订阅 10 分钟、超过 16 个常驻
session）后重新打开。进程没有变，而原来只按进程启动时间判断遗留，这种 Agent 于是被当成本进程的正常 Agent，
已停止的后台 Agent 被启动回执判回 running（修复原因 2026-11-24，ZCT-2124781830852980736）。

后台启动记录指 `part.metadata.background` 为 `true` 的 Agent part，身份与输出文件也从同一个 part 的
结构化字段读，见「Transcript 与 Resume」；有这些字段时对账不解析启动回执文本。没有这些字段的旧 part（升级前写下）
按原来的逻辑对账，与之前一模一样：启动回执前缀 `Async agent launched successfully.` 表示后台启动，agentId 取
`agentId:` 行，`metadata.json` 先找 `output_file:` 行的目录、再找按 runtime 配置推算的目录
（`readLegacySubagentRunMetadata`），child session 取 part 上记下的 `childSessionId`，没有时按 runner 的命名
`sess_subagent_<agentId>`。新旧 part 的判据与子会话目录查询共用 core 的 `hasStructuredSubagentFacts`（`agentId`、
`childSessionId`、`outputFile` 三项都在才是新 part）：同一个 part 在界面投影与给模型的提醒里不会一边按新、一边按旧。
修复原因（2026-11-11）：对账只认结构化字段时，旧 part 都被跳过。v3.18.0 崩溃遗留、升级后才打开的会话里，子会话
目录按旧逻辑把这个 Agent 显示为结束，模型却收不到「被中断」提醒，会一直等它回报。

判据（只看能证明的事实，不用超时猜测）。遗留指「父会话当前 runtime 实例没有启动或恢复过这个任务」，也就是登记表
里没有它的任务记录（SendMessage 冷恢复失败后写回的占位快照不算）；进程重启和同进程重建用同一条规则：

- 子代理目录查询有三个入口：`session/subagents` RPC、V4 hydrate 里的 `listSessionSubagents`（冷恢复和热会话的
  订阅都会走）、TUI 观察（`createSubagentObservation`）。三者都从父会话当前 runtime 读登记表
  （`runtime.hasRuntimeTask(taskId)`）：本实例启动或恢复的任务，任何状态都算有记录；SendMessage 冷恢复失败后写回
  的占位快照带 `restoredFromRunMetadata` 标记，不算，这个实例没有它的任何事件（见「SendMessage 当前范围」的
  冷恢复）。后台启动的 Agent 在登记表里没有记录，就是遗留，不再算 running。
- 父会话 record 在场时这条判据是充分的：常驻池只在没有在跑的后台任务时才回收会话，登记表又在启动时同步
  登记、早于启动回执，所以登记表里没有的任务不在本进程运行，也不在启动中。
- 本次查询在协议服务端的 `context.sessions` 里取不到父会话 record 时，按空登记表处理。TUI 观察总是带着当前
  会话自己的 runtime，不走这一条。取不到 record 的时刻：
  - 父会话此刻没有 runtime：进程重启后还没有恢复；同一进程里被常驻池回收后还没有重新建 runtime；冷打开时第一帧
    （历史）已经发出、runtime 还在建立。这三种情况下没有任务在跑，全部后台启动的 Agent 都是遗留。
  - 会话重载的窗口（`session/lifecycle/restart`，桌面端「重新加载会话」）：`session-residency.ts` 在
    `app.close()` 完成之前就从 `context.sessions` 摘掉 record。窗口里到达的查询把还在收尾的后台 Agent 当作遗留：
    `metadata.json` 还是 `running` 的，child 没有最后结果时显示 `lost`，有最后结果时按结果；关闭期间任务被统一
    停止并写下 `stopped`，之后显示 `cancelled`。修复前它按时间判据不算遗留，窗口里显示 running。
- 没有 record 的子会话（dwf actor、legacy script workflow child、`subagent_child`）：协议服务端只给建有 record
  的会话登记 `context.sessions`，它们的查询按空登记表处理，其中的后台 Agent 一律显示为遗留。这类子会话不能有
  Agent 工具，core 以 `subagentPort` 在场为准注册 Agent：`createScriptWorkflowAgentRuntime` 固定写入
  `subagents.enabled = false`，回归用例是 `script-workflow-child-runtime.test.ts`「子会话里没有 Agent 工具」；
  `subagent_child` 的子配置（core `runtime/methods/subagent.ts`）同样写入，目前没有专门的回归用例。专家工作流
  child（`createWorkflowFacade`）继承父配置、带 Agent 工具，但只有独立 CLI 的 `/expert` 启动它，它的子会话不进入
  这三个入口。以后给这类子会话开放 Agent 工具、或让它的目录可查，要先改这一条判据。
- 这条判据的已知边界，只在这里列全：
  1. 会话重载的窗口里有一瞬按遗留显示（child 没有最后结果时是 `lost`），关闭完成后显示 `cancelled`。
  2. 「取不到 record 就按空登记表」对没有 record 的子会话成立，靠的是它们没有 Agent 工具（见上一条）。
  3. 两个进程同时打开同一个会话不支持，没有跨进程的会话归属（见本节末尾）。
  4. 时间判据（`performance.timeOrigin`）仍在三处使用，与本节的登记表判据不是同一个定义：前台 Agent（见下）；
     给模型的「上一代 runtime 意外退出」中断提醒（`collectPreviousRuntimeAgentInterruptions`）；SendMessage 冷
     恢复对 `running` / `parked` 的判断（`restoredTaskStatus`）。同一个 Agent，这几处与目录的结论可能不同。
     要统一时抽一个共用判据，不要在各处再各写一份。
  5. SendMessage 恢复准备在启动 child 之前已把 `metadata.json` 写成 `running`。准备失败后快照写回登记表，这个
     Agent 按遗留处理：child 没有最后结果时显示 `lost`，有最后结果时按结果；准备在写文件这一步就失败时文件仍是
     原终态，照常显示（例如 `cancelled`）。
- fork 会话（`session/fork`）有自己的 record 和新的 runtime，登记表为空：复制过来的后台 Agent 全部按遗留
  处理，终态读 `metadata.json`。原会话还在运行的 Agent 在 fork 里：child 还没有最后结果时显示 `lost`，有了
  最后结果按结果；原会话已停止的显示 `cancelled`。
  fork 不继承原会话的运行态（`docs/subagent-session-directory.md`「权威与查询」）。
- 登记表里有记录时不是遗留，仍按本实例内的事实取终态（见下面「投影」的顺序），预读的 `metadata.json`
  不参与：收尾是先认领终态、后写文件，文件可能落后于登记表。
- 调用方拿不到登记表（没有传 `hasRuntimeTask`）时退回原来的时间判据：Agent 的启动时间（本进程 spawn 事件
  的时间优先，否则用 Agent part 的开始时间）早于本进程启动时间 `performance.timeOrigin`，且 child session
  在本进程启动后没有更新。
- 登记表这条规则只用于后台启动的 Agent。前台 Agent 的工具 part 在会话被回收时已经结算，仍只按时间判据：
  三个入口都同时传入登记表与 `runtimeStartedAt`（`resolveSubagentLeftoverInput`），后台 Agent 走登记表，
  前台 Agent 走时间判据。恢复时给模型的中断提醒没有变，仍只用时间判据
  （`collectPreviousRuntimeAgentInterruptions`）。

```text
旧进程崩溃 ── 新进程启动（timeOrigin）── 父会话恢复 ─────────── 下一轮请求
   │                                      │                         │
   └ child 最后落盘 < timeOrigin           ├ sessions 查询：遗留 → ended/lost（胶囊清空）
                                          └ 对账：未通知且无终态 → 暂存提醒 ─────┘ task_status 提醒落盘送达

后台 Agent 已停止（metadata.json = stopped）── 父会话 runtime 被常驻池回收 ── 重新打开
                                                   └ 新 runtime 实例：登记表为空 → 遗留 → 读 metadata.json → cancelled

会话重载：beginShutdown ── 摘除 record ── app.close()（统一停止，写 stopped）── 新 runtime（登记表为空）
                                │                       │
                                └ 这之间到达的查询：      └ 之后显示 cancelled
                                  按空登记表 → 遗留（child 没有
                                  最后结果时 lost，瞬态）

fork 会话：新 record + 新 runtime（登记表为空）── 复制来的后台 Agent 全部是遗留
                                                    └ metadata.json：running → child 没有最后结果时 lost；
                                                      stopped → cancelled
```

- 投影：`projectSessionSubagents` 不再把遗留 Agent 算作 running。终态按以下顺序取，前面的不被后面的
  改写：background 终态、child projection、工具错误、`SubagentStopped`（本进程内才有）、遗留 Agent 的
  `metadata.json` 终态（`completed`→success、`failed`→failed、`stopped`→cancelled，结束时间取其中的
  `completedAt`）；都没有、child 也没有最后结果时标 `lost`，结束时间取 child 最后一次落盘。`metadata.json`
  停在 `parked` 时标 `lost`，不看 child 的最后结果：parked 前那一轮的回复看起来像完成，其实这次运行没有结束。
  已知限制（原有）：前台启动、之后被 SendMessage 恢复的 Agent，下面的预读不读它的 `metadata.json`（它没有后台
  启动回执），恢复的运行 parked 时进程退出，列表仍按 child 的最后结果显示；恢复时的对账同样只看后台启动的 Agent。
  `metadata.json` 由异步层（V4 冷恢复的 `listSessionSubagents`、TUI 观察）用
  `loadPreviousRuntimeRunMetadata` 预读。预读全部后台启动的候选：登记表里有记录的 Agent 不使用预读结果，
  读它只多一次文件读取。只有旧测试会传入 `runtimeStartedAt`，那些调用仍只读启动早于它的候选。目录取 part 上的
  `outputFile`；新 part 与恢复时的对账共用 core 的 `readSubagentRunMetadata`，两边看到同一份事实。不再按当前
  存储配置推算输出目录：`outputFile` 是启动时定下的路径，用户之后改了存储配置也不受影响。没有结构化字段的
  旧 part 按原来的逻辑找，对账也用同一个函数：先用启动回执的 `output_file:` 行，读不到再按当前存储配置推算
  `<outputRootDir>/<父会话>/<agentId>`（`readLegacySubagentRunMetadata`）。
- 后台启动（`part.metadata.background`；旧 part 是启动回执前缀）与结构化的 `async_launched` 输出同义：父 tool part 的 completed
  只表示「已启动」，终态看 child 的最后结果，没有就是 `lost`。修复原因：之前冷查询里 child 已失败的
  后台 Agent 被显示为 success。
- 区分「被崩溃中断」与「已有终态、只是通知没送达」的持久化事实是 Agent 输出目录里的 `metadata.json`：
  启动与 SendMessage 恢复时写 `running`，parked 时写 `parked`、开始新的一轮时写回 `running`，完成、失败、停止时
  改写为 `completed` / `failed` / `stopped`。runtime 正常关闭时 owner 会统一 stopTask，写 `stopped`，通知因关闭被
  丢弃；只有进程意外退出时停在 `running` 或 `parked`。旧版本不认识 `parked`，读到时忽略整个文件，按 child 判断。
  `SubagentStopped` 等事件只在进程内存的 event store 里，新进程读不到，不能作为判据。
- 模型：父会话恢复时，对上述遗留、transcript 中没有这次运行的 `task-id` 通知（`parked` 中间通知不算）、`metadata.json` 不是终态
  （读不到时按 child 判断）、child 也没有终态（最后一条 assistant 带错误，或不含工具调用且已完成；
  stream recovery 作废的半截回复不算）的后台 Agent，生成标准 local_agent
  通知（`status=failed`，失败原因固定为
  `the ZCode runtime process exited before it finished`），前面一段说明「上一代 runtime 意外退出、
  这些后台 Agent 不会再回报，重新派发前先检查它们已做的改动」。恢复本身不开新轮：打开旧会话不消耗 token，也不在内存仍紧张时立刻
  重新派发；提醒在下一轮第一次请求前作为 `task_status` 隐藏提醒落盘并进入上下文，之后的恢复按
  transcript 中 `<task-notification>` 块里的 `task-id` 去重（无进展提醒也带 task-id，不算）。去重按「最近一次运行」：SendMessage 恢复沿用同一个 agentId，并在
  `metadata.json` 记下 `resumedAt`；只有晚于它的通知才算这次运行已通知，之前那次运行的完成通知不能
  挡掉恢复后运行的中断。
- parked 过的遗留 Agent（子代理自己的后台工作）：
  - `<status>parked</status>` 的通知（中间通知）不算已通知，不论 `metadata.json` 是什么状态。parked 之后开始新的
    一轮时 `metadata.json` 已写回 `running`，所以不能只在 `metadata.json` 是 `parked` 时才排除中间通知。
  - 这次运行 parked 过（`metadata.json` 是 `parked`，或 transcript 里有这次运行的 parked 中间通知）时，
    不看 child 是否已有终态：parked 前那一轮的回复看起来像终态；开始新的一轮之后、child 的第一步还没写下新的
    assistant 消息时也是这样。开始新的一轮时 `metadata.json` 已写回 `running`，所以还要看 transcript。
  - 已知限制：开始新的一轮之后、child 的第一步还没写下新的 assistant 消息时进程退出，`metadata.json` 已是
    `running`，child 最后一条仍是 parked 前那一轮的回复：
    - 子代理列表只看 `metadata.json`，按 child 的最后结果显示，不标 `lost`。
    - 对账时，如果 main 还没处理中间通知（中间通知在 main 处理它时才写进记录，main 正忙时它只在内存队列里），
      也按 child 的最后结果判断，不发中断通知。
  - 代价：parked 过的运行在最后一轮真正结束、终态还没写进 `metadata.json` 时崩溃，也按被中断报告。这个窗口只有
    几毫秒，报告「被中断」会让 main 先检查已做的改动，比漏报安全。
  - 本对账自己落盘的中断提醒是 `failed`，再次恢复时按它去重。「child 在本进程启动后仍有落盘」的判断照旧，另一个
    进程仍在运行它时不发。
- 已有终态（完成、失败、被停止，包括正常关闭时的统一停止）但通知没送达的 child 不在本节范围：它没有
  被崩溃中断，不发「进程意外退出」提醒，也不改写真实的停止者和错误原因。把这类终态如实补报给模型，
  属于「关闭期间丢弃终态通知」这一原有问题，另行处理。
- 同一会话由两个进程同时打开（如桌面与终端 TUI）不受支持，没有跨进程租约。目录查询给出登记表之后，不再用
  「child 仍在落盘」为另一个进程保留 running：那个进程正在运行的 child 在本进程的目录里按遗留显示。
  没有给出登记表的调用仍保留这条条件，已知限制也照旧：child 执行一个长时间不落盘的工具时挡不住；
  要严格区分需要跨进程的会话租约，或在 `metadata.json` 里记下运行它的进程并检查存活。

## Agent 定义契约

ZCode 的用户／项目自定义 Markdown 仅从各自 `agents` 根目录直接文件加载
（`.md` / `.markdown`，大小写规则不变），不扫描子目录；独立 CLI、Host 和 Settings
使用同一范围。插件 agent 继续遵循已有插件发现规则。详见根目录 `docs/subagent-runtime-refresh.md`。

agent definition 有三类来源：

| 来源     | 说明                                                          |
| -------- | ------------------------------------------------------------- |
| built-in | 代码内建，system prompt 动态生成                              |
| custom   | 用户、项目、policy、flag settings 中的 markdown 或 JSON agent |
| plugin   | plugin 提供的 agent，agent type 会带 plugin namespace         |

agent definition 的核心字段：

| 字段 | 说明 |
| --- | --- |
| `agentType` | 模型调用 `subagent_type` 时使用的稳定名称 |
| `whenToUse` | 写入 Agent tool prompt 的选择说明 |
| `getSystemPrompt` | 子 agent system prompt |
| `tools` | 允许 tool spec。省略或 `["*"]` 表示可用全集经过 filter 后全部允许 |
| `disallowedTools` | 在允许全集上再次剔除 |
| `model` | agent 默认模型，`inherit` 表示继承父模型 |
| `effort` | 推理 effort 覆盖 |
| `permissionMode` | agent 内部工具权限模式。ZCode 省略时继承父会话模式与 Plan 状态（内置 Explore 相同）；父为 guarded 时，yolo（含 `bypassPermissions`、`dontAsk`）一律收紧为 guarded。用户级 profile 按声明生效，项目级 profile 忽略，插件 profile 只能收紧，见「ZCode 当前实现」 |
| `maxTurns` | agent 内部 query loop 最大轮数 |
| `skills` | 启动时预加载的 prompt skill |
| `mcpServers` | child 可见的 parent MCP server 范围；设计上可支持引用或 inline config，ZCode 当前只接受 parent server name 列表 |
| `requiredMcpServers` | agent 可用性前置条件，必须有匹配 server 且有工具 |
| `hooks` | agent 生命周期内注册的 session scoped hooks |
| `background` | agent 总是后台运行 |
| `initialPrompt` | agent 初始 prompt 扩展 |
| `memory` | user/project/local agent memory |
| `isolation` | agent 默认隔离模式 |
| `injectAgentsMd` | 是否向 child 注入 AGENTS.md；只读内建 agent 默认不注入以省 token，见下文 |

加载优先级是 built-in、plugin、user、project、flag、managed 逐组覆盖，同名 agent 后面的源会覆盖前面的源。解析失败的 markdown 只在看起来像 agent 文件时进入 `failedFiles`。

### ZCode AGENTS.md 注入契约

ZCode 的 custom agent Markdown 额外支持可选 frontmatter 字段 `injectAgentsMd: boolean`。它只控制 child request 是否注入父 runtime 已解析的 AGENTS.md，不改变 agent system prompt：

| Profile                | `injectAgentsMd` 缺省行为     |
| ---------------------- | ----------------------------- |
| 内建 `general-purpose` | 注入                          |
| 内建 `Explore`         | 不注入                        |
| custom                 | 注入；显式设为 `false` 时关闭 |

child runtime 只接收父 runtime `contextSourceSnapshot.userInstructions` 的快照；父级没有 snapshot 时不注入，也不在 child 中重新读取文件或构造 fallback。provider-visible 位置与 Main 相同，复用 Main 的 Request User Context formatter：

```text
父 runtime 已解析的 userInstructions
              |
              v
child initial system（产品 prefix；专用 prompt + 启动方消息段 + Notes）
MCS 开：user [context_prefix, child task] -> system [environment, model, skills, date]
MCS 关：user [environment, model, skills, context_prefix, date, child task]
```

context_prefix 只在允许注入且 AGENTS.md 非空时出现。child task 由 coordinator 以
`coordinator_input` 提交（首轮任务和恢复终态 child 的新任务），投影位置等同 Main 的真实用户
prompt：请求前的公告排到它之前，它前面紧挨的 user 文本以换行结尾。它的身份仍不是真实用户。

AGENTS.md 不得拼入 agent-specific prompt、common Notes 或 environment announcement；child 也不继承 Main 的 Project Context 或 Project Memory。Settings 的 user custom agent 表单在 system prompt 编辑器下方以单行“注入 AGENTS.md”开关展示该字段，文案与 Switch 垂直居中，不显示辅助说明；修改在下一次 runtime/profile 加载时生效，不增加热刷新链路。
指令正文与 Main 共用同一 formatter，并按聚合 request-user-context 是否非空渲染一次。
环境与当前执行模型共用 `buildEnvironmentSections`，通过各自会话的动态公告历史下发，
不再放入 child 初始 system；普通 custom child 的专用正文不触发 Main 的 custom-system 跳过规则。
child 不继承 Main Project Memory，因此在 child 链路中实际判断仍等价于父 snapshot 是否包含非空
AGENTS.md；Explore、显式关闭注入的 custom agent 以及父 snapshot 没有 AGENTS.md 时均不渲染。

child 的初始 context snapshot 只由父级传下的配置组成（envInfo、日期、指令快照），初始化时不调用
`resolveContextSources`，不重新查找 project root，也不探测 Project Context。child 仍持有父级的
`ContextSourcePort`，只用于 child 内 cwd 变化后、以及 child 冷恢复后第一次环境公告的
`resolveEnvironment`（见 `meta-user-context.md`）。

## Tool Pool

子 agent 不是简单继承父工具。普通 subagent 使用：

1. 用 agent 的 `permissionMode` 生成 worker permission context。ZCode 省略时继承父会话模式，按来源的规则见「ZCode 当前实现」。
2. 按 worker permission context 和当前 MCP tools 组装候选工具。
3. 应用 agent 的 `tools`、`disallowedTools` 和全局 subagent 过滤（区分同步与后台 agent）。
4. agent 专属 MCP server 初始化后，其 MCP tools 与 resolved tools 合并并按 name 去重。

全局过滤规则：

- MCP tools 对所有 agents 可用。
- `ExitPlanMode` 只在 plan-mode agent 中特殊允许。
- `TaskOutput`、`ExitPlanMode`、`EnterPlanMode`、`AskUserQuestion`、`TaskStop` 等默认禁止给 subagent。
- 禁止 subagent 再调用 `Agent`，避免递归。
- 自定义 agent 继承同一批 disallowed tools。
- async agent 只能使用后台 agent 允许工具集，包括 read/search/web fetch/shell/edit/write/notebook/skill/tool search/worktree enter-exit 等。
- in-process teammate 有额外允许的 task tools 和 `SendMessage`，用于 team 协作。

`Agent(...)` tool spec 有特殊含义：在主线程可以携带允许的 agent type 列表，限制模型能选择哪些 `subagent_type`。在 subagent 内部这个 spec 只保留元数据，不真正解析出 `Agent` 工具。

fork 路径例外：fork child 使用父 agent 的精确 tool array，同时继承父 thinking config 和 non-interactive 设置。这是为了让 system prompt、tools、model、messages 和 thinking config 保持 byte-identical，从而命中 prompt cache。

## 执行流程

普通 fresh subagent：

1. 校验 agent team 权限和嵌套 teammate 限制。
2. 解析 `effectiveType`：显式 `subagent_type` 优先，省略时根据 fork gate 选择 fork 或 `general-purpose`。
3. 按 MCP requirement 和 permission deny rule 过滤 agent。
4. 如果 required MCP server 还在 pending，最多等待 30 秒，每 500ms 轮询。
5. 解析模型，记录 agent 选择事件。
6. 获取 agent system prompt，加入环境细节和可用工具信息。
7. 构造单条 user message，内容为 `prompt`。
8. 组装 worker tool pool。
9. 如需要，创建 worktree 并让后续执行在该 cwd 下运行。
10. 创建子执行上下文并运行 child query loop。
11. 外层 runner 必须同时监听父级 abort signal，并维护 foreground child activity watchdog。
    watchdog 默认复用模型流 idle timeout 窗口，并在 child session event 上重置；如果 child
    promise 在静默窗口后仍无响应，应以 `ToolTimeout` 结束并写入 `SubagentStopped`。如果父级
    abort 后 child promise 不 settle，应以 `ToolCancelled` 结束，避免 foreground `Agent` 长期
    停在 running。转后台时 watchdog 永久解除：child 仍持有 `reportActivity`，旧实现下一条 child
    事件会重新挂上中止，后台 Agent 静默一个窗口就被当作失败杀掉。后台无进展只报告，见
    「后台 Agent 无进展提醒」。
    child 就绪前（启动阶段）被停止、超时或启动失败时，父会话的子代理事件也要成对，结果与就绪后相同，全部以
    registry 为准。三个入口（前台启动 `run`、后台启动 `start`、SendMessage 恢复已结束的 agent）用 runner 里
    同一份逻辑（2026-11-19 起）：
    - child 就绪时（`onSessionReady`）：发起 `SubagentSpawned` 写入前读 registry，本次执行的任务已移除、已换执行
      或已是终态时不写 Spawned，拒绝让 child 收尾。写完后再看一次取消信号和 registry，写入期间被取消或停止同样
      拒绝；这时 Spawned 已写出：被停止时终态由停止入口写；没被停止时只有前台启动补写 `SubagentStopped(failed)`
      （见下文），后台启动和 SendMessage 恢复撤销登记、不补写终态。`onChildSessionReady` 在 Spawned 写完后、
      这次检查之前调用。
    - 启动准备失败（写启动元数据失败、child 就绪前失败或被拒绝）时按 registry 处理：记录仍是本次执行、且没被停止
      时撤销登记：前台、后台启动移除记录，SendMessage 恢复放回恢复前的终态快照。其他情况不碰这条记录，按被停止
      处理：本次执行已被停止入口（`stopTask`：胶囊单项停止、TaskStop、App 停止、rewind 取消、闲时任务收尾、
      owner close）收口为 killed，或被停止后又被恢复成另一次执行；终态事件由 `stopTask` 写（后台执行另发 killed
      通知），不补写 `failed`。
      SendMessage 恢复放回的若是按 `metadata.json` 重建的快照，它带 `restoredFromRunMetadata` 标记：子代理目录
      不把它当作本实例的任务记录（见「上一代 runtime 遗留的 Agent」）。修复原因（2026-11-24，终审）：没有标记时
      它被当作「有记录」，恢复失败的 Agent 不去读 `metadata.json`，停在工具调用上的又显示成 running。
    - 被停止时的结果：前台、后台启动的 Agent 结果是 `ToolCancelled`（`Subagent was stopped by user`）；SendMessage
      返回结构化失败（见「SendMessage 当前范围」）。其他失败照旧抛出原错误。
    - 前台启动另有一步：撤销登记时 Spawned 已开始写，等它写完补一条 `SubagentStopped`（`failed`，错误文字与前台
      失败相同）。顺序靠写入的先后依赖保证，不靠计时。
    - 后台启动和 SendMessage 恢复在启动 child 前，用与 child 就绪时同一个判断读 registry：记录缺失、已是终态或已
      换成另一次执行时不启动 child。上一次执行在 agentId 名下的工作（包括恢复的准备和停止入口的收尾）全部结束之前，
      SendMessage 拒绝恢复（见「SendMessage 当前范围」），所以生产上记录不会在准备期间换成另一次执行；这项检查和
      上面失败处理里「已换成另一次执行」的分支留作防御。修复原因（2026-11-20）：写停止产物失败时停止收尾曾提前
      结束，本次的准备还没结束，另一次 SendMessage 就能登记新的执行；那时这里只看是否终态，本次的 child 照样启动，
      与新的执行同时打开同一个 child session；准备失败时记录已不是本次执行，SendMessage 以内部错误结束，不返回
      被停止的结果。
    - 修复原因（2026-10-29）：启动阶段被停止时，child 的持久化照样做完，随后仍写出 `SubagentSpawned`，却没有
      `SubagentStopped`；V4 投影因此一直显示一个运行中的子代理，而且没有停止入口。修复原因（2026-11-12）：
      `stopTask` 要等 `SubagentStopped(stopped)` 写完才取消前台 child，这期间 child 就绪仍会写出排在终态之后的
      Spawned；启动阶段移除了 killed 记录，owner close 时 `stopTask` 读不到记录就不写终态；单项停止的结果曾变成
      普通失败。修复原因（2026-11-19）：后台启动与 SendMessage 恢复各有一份启动代码，2026-11-12 的修复只改了
      前台启动那份：写 Spawned 前不读 registry，失败时不看 registry 就移除记录或放回旧快照。SendMessage 恢复准备
      期间被 TaskStop 时，父会话的事件顺序是「已停止 → 开始运行」，V4 一直显示运行中、停止无效；停在写启动元数据
      期间时，放回的旧快照盖掉 killed，`stopTask` 随后不写终态事件，SendMessage 却以报错结束。
    - 启动阶段的已知限制（2026-11-12 评审记录）：
      - 启动阶段补写的 `SubagentStopped(failed)` 不写失败产物，`metadata.json` 停在 `running`，与原来的启动失败
        路径相同。启动阶段的错误不带 agentId，父模型不会对它 SendMessage；冷恢复先按 Agent part 的 error 判断，
        目前不会读到这份 metadata。
      - 写启动元数据期间（任务的 abort 控制器登记之前），停止入口提交 killed 后取消不到 child：前台启动照常启动
        child，child 持久化后在 `onSessionReady` 被拒绝；后台启动和 SendMessage 恢复在启动 child 前读 registry，
        不启动。
      - 启动阶段被停止后，child 已持久化的 session 不清理，留在 store 里（孤儿 child session）。
12. 收集子 agent messages，转发 tool progress、bash/powershell progress、token metrics。
13. 结束时提取最后 assistant text、usage 和 tool use 总数。
14. 如 auto mode classifier 开启，对 subagent handoff 做安全复核。
15. 清理 foreground task、hooks、skills、dump state、worktree。

fork subagent：

1. 省略 `subagent_type` 且 fork gate 开启。
2. 先用 `querySource` 和消息中的 fork boilerplate tag 防止 fork child 再 fork。
3. 使用合成的 fork agent 定义，其 `agentType` 是 `fork`、`model` 是 `inherit`、`permissionMode` 是 `bubble`、`tools` 是 `["*"]`。
4. 子 agent 使用父会话已经渲染好的 system prompt。若不可用才重算，但这可能破坏 cache。
5. 克隆父 assistant message 的全部 tool_use/thinking/text block，给每个 tool_use 填同一个 placeholder tool_result，再追加 per-child directive。
6. fork child 被强制后台运行，最终通过 task notification 回到主循环。
7. fork + worktree 时追加 worktree notice，提醒路径来自父 cwd，需要转换到 worktree 并重读可能过期的文件。

background subagent：

1. 预先创建 `agentId`，注册 `LocalAgentTask`。
2. task 输出路径写入 `output.txt` 和 `task.output`；子 agent 的 messages/parts 和恢复所需 session state 由 session store（默认 SQLite）持久化。
3. 返回 `async_launched`，父 agent 继续处理别的工作或结束本轮。
4. 后台 lifecycle 消费 child 消息流，持续更新 progress。
5. 完成后先把 task 标记为 completed，避免 output 读取方被 classifier 或 worktree cleanup 卡住。
6. 通过 `<task-notification>` 把 status、summary、output file、usage、worktree 信息重新送进主会话。
7. 停止标记 killed，通知带停止者（`SubagentStopOptions.initiator`：TaskStop 传 `model`，App 停止传 `user`，系统路径不传）；其他异常标记 failed。failed notification 必须从异常 cause 链取最接近 provider 的原始 message：summary 写成 `Agent "<description>" failed: <原文>`，不翻译、不映射错误码，失败原因也不写进 `<result>`；failed 的 `<result>` 只放本次运行的部分报告（见上文后台终态通知）。
   - 收尾顺序（后台完成、失败）：执行有结果后（child 自己结束时 child runtime 已开始关闭，收尾不等关闭完；中止时不等 child，见「子代理自己的后台工作」），在同一段同步代码里先确认 registry 里仍是本次执行、还没有终态，再认领终态（completed 或 failed），再把通知放进 main 的命令队列；之后写结果文件（`output.txt`、`task.output`、`metadata.json`），最后写 `BackgroundTaskCompleted`、`SubagentStopped`。停止入口用同一个规则，见下面「停止的顺序」。
     - 先认领的一方赢，没认领到的一方什么都不写。child 已结束、收尾还没认领时被停止：停止入口认领 killed，收尾直接返回。收尾先认领：停止入口返回 not running（TaskStop 得到 not running，App 的停止不起作用），之后照常收到完成或失败通知。修复原因：原来先写文件再认领，写文件期间被停止时两边都写文件，registry 是 killed，`metadata.json` 却可能是 completed。
     - 认领和入队在同一段同步代码里：`-p` 的退出判断（registry 没有运行中的后台任务、命令队列为空）看到终态时，一定也看到排着的通知；按 registry 判断的读取方（executor 的后台任务追踪器、`TaskOutput`）看到终态时，任务已经 notified。
     - 读取方不等文件：`TaskOutput` 在终态时用 registry（completed 的结果，failed、killed 的 `error`），按有没有取值，不按是否为空：报告为空也用 registry。原因：恢复过的 agent 沿用同一个 `output.txt`，文件里可能还是上一次运行的内容。两者都没有时（冷恢复重建的快照）才读文件。main 按通知里的 `<output-file>` 读文件时，文件可能还没写完，结果以通知为准，后果与写文件失败相同。
     - 一次执行只走一条收尾：完成收尾抛出的写入错误不再转进失败收尾。写 completed 或 failed 文件失败时只记 warn 日志（`event: subagent.artifacts_failed`，带 `background: true` 和 `status`），终态、通知、终态事件照常，最后再抛出写入错误；这时 `metadata.json` 停在写入前的状态（`running` 或 `parked`），对账时按 transcript 里这次运行的通知认为已通知。`output.txt` 可能不存在，也可能还是上一次运行（SendMessage 恢复前）的内容，通知的 `<output-file>` 读到的就是它，这次的结果以通知为准。修复原因：原来写 failed 文件失败时直接抛错，任务一直停在 running（parked 时还一直带 parked），main 收不到通知，`-p` 一直等，界面一直显示运行中；写 completed 文件失败时按 failed 收尾，已经完成的运行被报成失败，失败原因是写入错误。
     - 这些收尾全部结束前 SendMessage 不恢复，见「SendMessage 当前范围」。
   - 停止的顺序（`stopTask`）：在同一段同步代码里认领 killed；后台任务随即取消 child，并把 killed 通知放进 main 的命令队列；之后写停止产物（`output.txt`、`task.output`、`metadata.json` 写 `stopped`），最后写 `BackgroundTaskCompleted`（后台任务）和 `SubagentStopped`。写停止产物失败、通知没能入队时，事件照常写，最后再抛出错误。前台任务没有通知，顺序不变：写停止产物、写 `SubagentStopped` 之后才取消 child。修复原因：原来后台任务认领 killed 之后先等写文件，再入队通知。这段时间里 executor 的后台任务追踪器读到 killed、还没 notified，会多写一条 `BackgroundTaskCompleted`（状态按 failed 显示，之后才被 cancelled 盖掉）；`TaskOutput` 读到终态时会先把它标成 notified（已发布版本里 main 也有 `TaskOutput`），停止入口随后入队落空，以 `notification was not enqueued` 报错。
8. 父侧 Agent 工具最初的 `completed` 只表示后台任务已成功启动；匹配 `tool-use-id` 的 failed notification 才能覆盖 launch ACK。live event 与 snapshot/restore 都必须用 notification 的 failed 状态和失败原因覆盖，保证现有“执行失败”状态文案和 hover 错误详情在切换任务后不丢失。失败原因取自 `originMeta.subagentResult.error`（旧会话读 `<error>`）；单条通知的轮次 hover 只显示原文，不带 `Agent "…" failed:` 前缀；多条通知合并成一轮时没有结构化原因，hover 显示该任务自己的整句 summary（见上文后台终态通知）。V4 投影（桌面、Web、手机）把 `killed` 和旧会话的 `stopped` 都显示为已停止；legacy 快照路径（bots 的 `getTaskSnapshot`、`zcodeSessionProjection`）只用 failed 覆盖 launch ACK，killed 仍显示为完成。

sync 转 background：

- 同步 agent 一开始也注册 foreground task。
- 超过 2 秒后 UI 可展示 background hint。
- 用户或自动 background 触发后，当前 iterator 先 `return()` 清理，再以同一个 task id 重新以后台方式运行 child。
- 返回给父 agent 的结果改成 `async_launched`。
- 后台启动事件只写一次，且不排在终态之后（2026-10-30）：executor 的 tracker 在发起 `BackgroundTaskStarted` 写入前同步读 registry，本地 Agent 任务已是终态（runner 收尾或 `stopTask` 已提交终态，`BackgroundTaskCompleted` 由提交方写）就不写 Started，之后的追踪与收尾照旧。所有进入后台的路径都适用：`run_in_background` 的 child 很快结束、`autoBackgroundMs` 定时转后台、立即发送转后台。修复原因：child 在 tracker 开始追踪前就结束时，Started(running) 排在 Completed 之后，投影按后到的事件把它一直显示成运行中。tracker 读 registry 与发起 Started 写入在一段同步代码里，event store 在发起写入时分配序号；runner 收尾和 `stopTask` 都先认领终态、写完产物之后才写 Completed，所以 tracker 读到终态时就不写 Started，没读到时 Started 的序号一定在 Completed 之前。tracker 读到本地 Agent 任务的终态时，任务已经 notified（认领终态与入队通知在同一段同步代码里，见上文后台流程第 7 步），所以 tracker 不再写自己的 Completed。
- ZCode 的触发入口：`subagents.autoBackgroundMs` 定时器，以及立即发送抢占（2026-10-29）。抢占时父 Agent 的 abort 原因是 `InputPreemptionAbortReason`；runner 经调用方传入的 `SubagentRunOptions.inputPreemption` 注册判断函数，executor 与 runner 按同一个结果处理。只有前台等待中（runner 在等 child 完成或转后台请求）才认领：调用 `registry.requestBackground`，成功就不取消 child，runner 立即返回 `async_launched`；启动阶段、收尾阶段（child 已完成、失败或闲置超时，runner 在写结果文件和完成事件）、`modelOverride.background: "deny"`、没有传入接管点的调用方、任务已结束和其他原因的父 abort 照旧取消。
- 前台等待不论从哪个出口结束（含 child 失败、闲置超时），都先关闭认领、再读 registry、再选分支。前台等待中转后台与 child 完成或失败几乎同时发生时，以 registry 为准：registry 已标为后台就走后台分支，结果经 task-notification 送回（completed 或 failed）。规则见 [turn-steering 前台子代理转后台](../loop/turn-steering.md#前台子代理转后台2026-10-29)。

## 子上下文隔离

子执行上下文默认隔离所有可变状态：

| 状态                          | 默认行为                                                                                       |
| ----------------------------- | ---------------------------------------------------------------------------------------------- |
| read file state               | 从 parent clone，结束时 clear                                                                  |
| abort controller              | 新 child controller。同步 Agent 可以显式共享 parent controller，后台 agent 使用独立 controller |
| app state 读取                | 默认标记为避免权限弹窗，防止后台 agent 弹交互权限                                              |
| app state 写入                | 默认 no-op。需要 task 注册和 kill 时只通过 task 专用入口写 root store                          |
| response length               | 可选择共享，让子 agent 计入父响应 metrics                                                      |
| memory/skill/dynamic triggers | fresh Set                                                                                      |
| content replacement state     | clone parent，fork 用于保持 cache replacement 决策一致                                         |
| query tracking                | 新 chain id，depth 在 parent 基础上加一                                                        |

child 运行时还会：

- 创建或使用传入的 `agentId`。
- 为 fork 过滤不完整 tool call，避免 orphaned tool use 破坏 API 请求。
- 加载 user/system context，read-only built-in agent 可省略部分 context。
- 执行 `SubagentStart` hooks，并把 hook additional context 作为 attachment message 加进初始消息。
- 注册 agent frontmatter hooks，Stop hook 会转换成 `SubagentStop`。
- 预加载 agent frontmatter 中指定的 prompt skills。
- 初始化 agent 专属 MCP servers，结束时清理。
- 写输出 artifact 和 metadata；不再额外写入 `transcript.jsonl`，子 agent history 由 session store（默认 SQLite）落库。
- 在 finally 中清理 MCP、session hooks、prompt cache tracking、read cache、todos、background shell/monitor tasks。

## Transcript 与 Resume

ZCode 不再写入独立的 `transcript.jsonl` 文件。子 agent 的 messages/parts 与恢复所需 session state
由 session store（默认 SQLite）持久化；session event store 负责运行期事件排序、live sink 和
进程内事件回放。任务 artifact 目录只保存 `output.txt`、`task.output` 和 `metadata.json`。

metadata 至少保存：

| 字段           | 说明                                                        |
| -------------- | ----------------------------------------------------------- |
| `agentType`    | resume 时恢复原 agent 类型。fork resume 需要知道它是 `fork` |
| `worktreePath` | worktree agent resume 时恢复 cwd                            |
| `description`  | notification 用原始描述                                     |

父 transcript 里的 Agent tool part 在 `part.metadata` 上结构化保存子代理事实：

| 字段             | 何时有                                                                          | 来源                                                                |
| ---------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `agentId`        | child session 就绪之后（同步完成、同步失败、后台启动）                          | runner 在 child session 就绪、发出 `SubagentSpawned` 的同一时刻报告 |
| `childSessionId` | 同上                                                                            | 同上                                                                |
| `outputFile`     | 同上                                                                            | 同上；runner 为这次运行定下的输出文件，`metadata.json` 在同一目录   |
| `background`     | launch 返回 `async_launched`（显式后台、profile 后台、前台转后台），值为 `true` | launch 返回值，与模型可见的启动回执是同一个对象                     |

- 记录：runner 在 child session 就绪时经 launch 选项 `onChildSessionReady` 报告 `agentId`、`childSessionId`、
  `outputFile`；Agent 工具记到执行上下文（`recordSubagent`）。launch 返回 `async_launched` 时，Agent 工具再记
  一次，带上 `background`。执行器把最后一次记录挂到这次工具结果上（成功、失败都挂），结算时写进 part；
  运行中的 part 不带这些字段。child session 就绪之前就失败（profile 不存在、metadata 写入失败等）没有 child，不写。
  只在结算时写就够：模型只能从结算后的工具结果（同步结果、启动回执、之后的通知）拿到 agentId，它能用
  SendMessage 续接的 agent，part 上都已有这些字段。
- 读的一侧先读这些字段，有字段时不解析模型可见文本，也不按当前存储配置推算输出目录：冷加载重建 Agent 行、子会话目录
  查询按身份取子会话入口；子会话目录查询与恢复时的崩溃对账按 `background` 判断「completed 只表示已启动」；
  这两处与 SendMessage 冷恢复都按 `outputFile` 找同目录的 `metadata.json`（见「上一代 runtime 遗留的 Agent」
  与「SendMessage 当前范围」）。
- 有这些字段之前写下的旧 part（升级前的会话）：`part.metadata` 上没有这组结构化字段（`agentId`、`childSessionId`、
  `outputFile` 由结算一起写入）时，冷加载、子会话目录查询与恢复时的崩溃对账走原来的逻辑，与引入这些字段之前一模一样：
  agentId 取回执文本里的 `agentId:` 行，后台启动看回执前缀 `Async agent launched successfully.`，输出目录取
  `output_file:` 行，没有时按当前存储配置推算。冷加载沿用原来的读取顺序（先读结构化 `agentId`，没有才读回执文本）；
  子会话目录查询与崩溃对账三项都在才按新 part 读，判据是 core 的 `hasStructuredSubagentFacts`，两处共用。
  修复原因（2026-11-11，!3624 评审 CR-01）：只读结构化字段时，升级前的 Agent 行冷加载后都没有子会话入口，
  子会话目录也不再列出它们；崩溃对账跳过旧 part，升级前崩溃遗留的后台 Agent 收不到「被中断」提醒（对账提醒随
  v3.18.0 发布）。兼容只读、只认缺字段的旧 part，新 part 仍只有结构化这一个来源。
- 不兼容旧 part 的一处（已知限制）：SendMessage 冷恢复只按结构化 `outputFile` 建的索引找，旧 part 返回找不到
  （这是新功能，升级前也不能续接）。
- 已知限制：`outputFile` 是启动时定下的绝对路径。存储目录的内容被挪走、home 目录改名，或在另一台机器上
  恢复备份后，记下的路径不再存在，按读不到 `metadata.json` 处理：子会话目录查询与崩溃对账退回按 child
  会话判断，SendMessage 冷恢复返回找不到（`no_metadata`）。按 child 会话判断时，子会话目录把这个 Agent 显示为
  `lost`，不是它真实的终态；被正常停止、没有送达通知、child 也没有最后结果的后台 Agent，崩溃对账会误发一条
  「进程退出时被中断」提醒。只有手动搬动 CLI 数据才会遇到：App 的数据存储路径设置不搬 CLI 数据
  （见 `docs/settings-storage-management.md` §1.2）。原来的读法读不到时还会再试按当前配置推算的目录；
  有 `outputFile` 时不加这个兜底，路径只有这一个来源，否则又会有两个来源各读到一份。
- 修复原因（2026-11-10）：原来这些事实只在模型可见文本里（`agentId:`、`output_file:` 行与启动回执前缀），
  读的一侧只能用正则从文本里找。同步失败的 part 是 error 状态，`agentId:` 行只在 `metadata.modelContent`
  里，冷加载读不到，失败行身份退回 tool call id、没有子会话入口，冷恢复后 SendMessage 续接时另起一行；
  父代理没有 `Read` / `Bash` 时启动回执不带 `output_file:` 行，只能按当前存储配置猜输出目录，用户改过存储
  配置就找不到。

`SendMessage` 可以继续一个已 spawned subagent：

- `to` 可以是注册过的 name，也可以是 raw `agentId`。
- running task 收到消息时 steer 进当前这一轮（parked 时作为新的一轮）；进不去时返回失败，不排队，见「SendMessage 当前范围」。
- stopped task 会通过 `resumeAgentBackground()` 自动恢复。
- task 不在 registry 里（冷恢复后）时，按父 transcript 里 Agent part 记下的输出文件找到 `metadata.json`，找回目标，见「SendMessage 当前范围」。
- resume 会读取 session store 中的 messages/parts 和 session entries，过滤未配对 tool use、重建 content replacement state、恢复 worktree cwd，并把新 prompt 追加为 user message。
- fork resume 必须重建父 system prompt，且不会重复传入原 fork parent context slice，避免重复 tool_use id。

当前持久化边界是：session store（默认 SQLite）负责 child history 和 session state；session event store
负责运行期事件排序、live delivery 和进程内 replay。resume 从 session store 读取，不再维护第二份
transcript sidecar。

## 权限与副作用

如果 `Agent` 的只读声明固定为 `true`（理由是它只负责编排，实际副作用由子 agent 调用的底层工具做权限检查），对 tool framework 方便，但对 ZCode 的审计语义不够细。

ZCode 建议拆成两层声明：

| 维度                    | 建议                                                                                  |
| ----------------------- | ------------------------------------------------------------------------------------- |
| `orchestrationReadOnly` | `true`，spawn 本身不直接写文件、跑命令或联网                                          |
| `effectiveReadOnly`     | 动态，取决于 agent tool pool、permission mode、prompt intent、isolation 和 background |
| `sideEffectScope`       | `session`、`workspace`、`git`、`network`、`system`、`userInteraction` 的并集          |
| `concurrencySafe`       | spawn 编排可并发，但同一 worktree/cwd 的写工具仍需由底层工具和 file locks 保护        |
| `destructive`           | 如果 agent 可用写入、shell、git 或 network tool，则应提升为潜在 destructive           |

权限规则：

- `Agent(...)` permission deny 可以禁止某个 agent type。
- auto mode 下直接 allow。
- 子 agent 不应自动继承父 agent 的 tool 限制；它通过自己的 tool pool 和 permission mode 重新组装。
- 但当父权限模式是 `bypassPermissions`、`acceptEdits` 或 `auto` 时，子 agent 会继承该能力边界，不允许 agent definition 覆盖成更低权限。这是高风险点。
- ZCode 当前规则与上一条不同：子会话模式按 profile 来源决定，插件声明只能收紧，见「ZCode 当前实现」。
- async agent 默认避免弹权限 prompt，除非 permission mode 是 `bubble` 或显式允许显示 prompt。
- `AskUserQuestion` 在 subagent 内默认不可用，避免子 agent 直接向用户发起交互。

ZCode 的权限系统应在 spawn 前生成 `SubagentPolicy` 快照，记录 agent type、allowed tools、permission mode、side effect scopes、是否允许 background、是否允许 resume、是否允许 worktree 和是否允许 user prompt。

## Hooks、MCP、Skills

### 官方 Computer Use 子 Agent边界

子 Agent 借用 parent MCP port 时，官方 `zcode-cua` 不能通过 wildcard 继承。Core 使用冻结的
official server authority 将其从 child snapshot、tool allowlist 和 SkillPort 中移除；profile
显式声明官方 CUA server、tool、selector 或 Skill 时，在 child 首次模型请求前返回
`SUBAGENT_COMPUTER_USE_UNAVAILABLE`。这条规则适用于 Explore、general-purpose、custom、
background 和 resume。

该过滤只改变 child 视图，不改变 parent snapshot、MCP lifecycle 或主 Agent 的官方 CUA 工具。
Producer 仍需在 `runtime_scope=subagent` 时拒绝所有 CUA tool call，作为不能由 tool surface 绕过的
执行期 backstop。完整契约见 `docs/cua/2026-08-18-subagent-computer-use-unavailable-spec.md`。

subagent 不是只跑模型和工具，还会触发扩展系统：

- `SubagentStart` hooks 输入包含 `agent_id` 和 `agent_type`，可返回 additional context。
- agent frontmatter hooks 注册为 session scoped hooks，并在 agent lifecycle 结束时清理。
- agent Stop hooks 会以 `SubagentStop` 事件执行。
- agent frontmatter `mcpServers` 设计上可在父 MCP clients 基础上 additive 合并，inline MCP client
  结束时 cleanup；ZCode 当前 child 只借用 parent-owned MCP 连接，不创建 inline client。
- plugin-only policy 下，用户可控 frontmatter MCP 和 hooks 会被跳过或限制。
- `skills` 会在 agent 启动时解析并预加载为 meta user message；plugin skills 可通过 bare name、plugin prefix 或 suffix match 解析。

ZCode 应把 hook/MCP/skill 都视为外部 I/O 或扩展边界，必须带 trace、权限、timeout、cleanup 和 source trust。

## 失败路径

关键失败路径：

- agent teams 未启用却传 `team_name`。
- teammate 试图再 spawn teammate。
- in-process teammate 试图 spawn background subagent，或选中的 agent definition `background: true`。
- fork child 再次触发 fork。
- `subagent_type` 不存在。
- `subagent_type` 存在但被 `Agent(agentType)` deny rule 禁止。
- required MCP server pending 超时、failed、未认证或没有工具。
- remote agent eligibility 不满足，bundle 或 session 创建失败（remote 当前不支持）。
- agent system prompt 获取失败，fallback 到 default agent prompt。
- agent-specific MCP 初始化失败。
- child 运行完成后没有 assistant message，结果收尾阶段报错。
- sync agent AbortError。
- sync agent 开始运行后异常：工具调用仍为失败，给模型的错误文本附部分报告（有正文时）、`agentId` 行和 `<usage>`，规则见上文「同步失败」。runtime task error（TaskOutput 读它）、`metadata.json` 的 `error`、`output.txt` / `task.output` 和 `SubagentStopped.payload.error` 与后台相同，写从 cause 链取到的 provider 原始 message；外层 `Turn execution failed` 不能覆盖它。
- sync agent 收尾在拿到执行结果之后开始（child 自己结束时 child runtime 已开始关闭，收尾不等关闭完；中止时不等 child，见「子代理自己的后台工作」），先提交终态（completed 或 failed），再写结果文件，再写 `SubagentStopped`。写结果文件失败时只记 warn 日志（`event: subagent.artifacts_failed`，带 `background: false` 和 `status`），照样写与终态一致的 `SubagentStopped`，最后再抛出写入错误：工具调用以这个 I/O 错误失败，不附部分报告（与原来相同）。completed 时 registry 与子代理行是完成，Agent 工具调用是失败。修复原因：原来写文件失败后直接抛错，不写 `SubagentStopped`，V4 里子代理一直显示运行中，停止也无效（registry 已是终态）。
- async agent AbortError，标记 killed；通知不带 `<result>`（killed 暂不带部分报告，见上文后台终态通知）。
- async agent 普通异常，标记 failed；本次运行有正文时，通知 `<result>` 带部分报告，App 不展示它。
- async agent 普通异常的 provider 原始 message 必须同时进入 task notification summary、runtime task error 和 `SubagentStopped.payload.error`；外层 `Turn execution failed` 只能作为 detail 保留，不能覆盖父模型或 Agent 卡片看到的失败原因。
- worktree cleanup 失败或 worktree 已被外部删除，resume 时回退到 parent cwd。
- classifier 不可用或判定 handoff 危险，需要把 warning 插入父 agent 可见结果。
- session store 中 child history 缺失，resume 失败。
- registry 里没有目标（App 重启、进程崩溃、session 闲置被关闭后再打开），`SendMessage` 按父 transcript 里记下的输出文件读 `metadata.json` 找回目标；transcript 里没有、找不到文件、不属于本会话、缺 child session 或 profile 时返回结构化失败，规则见下文「SendMessage 当前范围」。

## ZCode Explore MVP（历史基线）

本节记录最初 Explore MVP 的收窄范围，不再代表当前完整能力：

- 模型可见工具名为 `Agent`，输入包含 `description`、`prompt`、可选 `subagent_type` 和可选 `run_in_background`。
- 当时第一版仅支持 `subagent_type: "Explore"`，省略时默认 `Explore`。
- `Explore` 支持同步 one-shot 和 `run_in_background: true` 后台运行；后台完成后通过父会话 notification 进入下一轮模型请求。
- 当时第一版未支持 resume、fork、worktree、team、MCP、hooks、agent skills 或 `SendMessage`。
- child runtime 使用独立 session id，但继承父 `traceId`，`SubagentSpawned` / `SubagentStopped` 事件写入父 session，child tool/model/turn 事件写入 child session。
- child `tool_call_scheduled` / `tool_call_started` / `tool_call_progress` / `tool_call_result` /
  `tool_call_error` 事件必须镜像到父 runtime 的 live event sink，供兼容消费者、运行态诊断和 telemetry 观察
  Explore 内部正在运行的工具。镜像事件使用父 session id、父 turn id 和 namespaced toolCallId，
  payload 保留 `source: "subagent"`、`parentToolCallId`、`childSessionId`、`childToolCallId`、
  `agentId`、`agentType` 和 `description`。镜像事件不写入父 event store；事实来源仍是 child
  session 中已经持久化的原始事件，避免把 child tool 误计为父 agent 的模型可见工具调用。
- ZCode Protocol V4 把 Agent/Task 详情统一放在 child session。父 ProductProjection 在 materialize
  tool row 前必须丢弃 `source: "subagent"` 的 mirrored lifecycle，不能生成父 `ToolCallRow`、plan
  或文件摘要；child topic 仍按原始事件生成完整工具行。foreground child 的等待态由父 Agent tool
  和 main turn phase 表达，background child 由 subagent manifest/background work 表达；权限、提问等
  阻塞交互继续按 subagent origin 代理到父会话。桌面 continuous 与手机 replayable 使用同一投影边界。
- child runtime 的模型只来自已解析的 Agent profile；profile 未配置模型时继承父 runtime 当时的 `modelRef` 和 `modelProviderOptions`。`Agent` tool input 不提供 invocation 级模型覆盖，避免历史 tool call 参数覆盖 Settings 或 Markdown profile 的当前配置。
- 主 runtime 当前默认采用 embedded search 分支；主模型请求和
  Explore child 请求都隐藏 direct `Glob/Grep`，并通过 Bash `find` / `grep` function 承接
  broad file/code search。Windows CMD 或 legacy shell fallback 无法注入 Bash function 时，
  才回到 non-embedded/direct 分支并暴露 `Glob/Grep`。
- child tool pool 按 embedded search branch 切换：默认为 `Bash`、`Read`、`WebFetch`、`WebSearch`、`TodoWrite`；direct fallback branch 额外包含 `Glob`、`Grep`。它始终显式排除 `Agent`、`Write`、`Edit`、`ApplyPatch`、`Skill`、`AskUserQuestion` 等递归、写入或用户交互能力。
- `Agent` 自身声明为编排层 read-only、`sideEffectScope: session`、不需要审批；实际文件读取仍由 child 的 read-only tool 走各自 schema、权限和 trace。`Bash` 是 child tool pool 中唯一可能产生副作用的入口；它的只读约束由权限层（继承父会话模式与 Plan 状态，shell AST 判定只读，见下一条）、Explore system prompt 的 read-only 禁令和缺失文件写工具共同承担。
- child runtime 继承父会话的权限模式、Plan 状态和权限服务（allowedTools、disallowedTools、会话内授权），配专用 Explore system prompt。Bash 是否只读由 shell AST 判定：只读命令放行；非只读命令在父会话 build/edit 下请求审批（代理回父会话），在 Plan 下拒绝，在 yolo 下放行，在 guarded 下命中危险命令规则时单次确认、其余放行；WebFetch 同样按父会话模式判定。修复原因：Explore 曾固定以 yolo 和独立权限服务运行，只靠 prompt 约束只读，提示注入后模型可经 `Agent(Explore)` 在 build 或 Plan 父会话下免审批执行任意 Bash。业务代码通过 `SubagentPort` 调度，不直接依赖 runtime 内部实现。

后台 subagent 的原始设计来源见 [Background Subagent 第一版实施规划（历史）](./07-subagent-background-plan.md)。该文档用于解释第一版 lifecycle 取舍，不覆盖本节和 `RespondToCoordinator` 当前契约。

该阶段规划后续增加新 agent 类型时必须先补：

- `AgentDefinitionRegistry` 或等价契约，声明 agent type、描述、system prompt 来源、tool pool、权限边界、是否允许 background/resume/worktree/user prompt。
- `ToolPoolResolver`，把 agent 声明解析成模型可见 tool contracts，并用测试证明递归 Agent、用户交互和写入工具不会意外泄露。
- 子 agent session history / task state 存储契约，支持 resume、kill、progress、notification 和 event replay。
- hooks、MCP、skills、remote agent 等扩展边界的 capability、权限、timeout、cleanup、trace 声明。

## ZCode 当前实现

当前实现已经从最初 Explore MVP 扩展为 profile-backed local agent：

- 模型可见工具名仍为 `Agent`；`subagent_type` 省略时默认 `general-purpose`，显式值通过当前 runtime 已加载的 agent profile 解析。
- 「Agent 总在后台运行」开关（2026-11-18，`AgentRuntimeConfig.subagents.alwaysBackground`，缺省开启）。创建 runtime 时固定：CLI 参数 `--agent-always-background on|off`（prompt、target、TUI，只对本次启动有效）；App 设置「子智能体总在后台运行」（`agentAlwaysBackgroundEnabled`，默认开启），由 Host 随会话运行偏好下发，创建或冷恢复时读一次，热 runtime 保持原值，fork 与旁路会话沿用父记录，旧 Host 不带这个字段时按开启处理。会话控制（CreateSession）新建的根会话：App 里由 Host 创建，读当前设置；独立 CLI 里只借用基础设施、重新构造 runtime 配置，不继承本次启动参数，按缺省开启（与 `--total-tokens-reminder` 相同）。两个工具注册入口（首次装配与分支刷新）都经 `resolveRuntimeAgentAlwaysBackground` 取值，Agent 与 Task 别名的 schema、描述和 handler 一起切换。
  - 开启：模型可见输入没有 `run_in_background`，描述的后台一行是 `- Subagents run in the background; you'll be notified when one completes. Never fabricate …`，每次调用都在后台启动，返回 `async_launched`，结果经完成通知在之后的回合送回。模型或插件指令仍传入 `run_in_background`（任何值）时，runtime schema 解析丢掉这个字段，不报错，也不影响执行形态；只有同一次输入还有别的错误时，错误列表才会把它列为多余参数。profile 的 `background` 不改变结果。设计原因：父回合不被子代理阻塞，用户可以在子代理运行时继续交代别的工作。
  - 开启时本次执行禁止后台（`modelOverride.background: "deny"`）：Agent 静默改为前台运行，不报错。原因：开启时每个调用都请求后台，沿用关闭时的报错会让禁止后台的执行里每个 Agent 调用都失败。
  - 关闭：与开关出现前相同。输入有可选 `run_in_background`（排在最后，tools 段字节与之前相同），省略时前台运行；显式 `true` 或 profile `background: true` 时后台运行；请求后台又禁止后台时抛 `Idle-time tasks do not support background agents. Run this agent in the foreground.`。
  - workflow 子会话（`taskType: "workflow_child"`，例如 `/expert` 的节点）不看开关，固定按关闭运行，由 `resolveRuntimeAgentAlwaysBackground` 按 taskType 决定。原因：节点结果只取子会话一次回合的回复，之后的完成通知回合没有读取方；后台启动的子代理结果会丢。显式 `run_in_background: true` 或 profile `background: true` 在这里仍会后台运行，结果同样会丢，这是开关出现前就有的限制。
  - 后台任务继续使用 `RuntimeTaskRegistry`、child session、completion notification 和 runtime command queue，不建立第二套任务状态。
- 前台 agent 运行中用户立即发送时，agent 转入后台（同一个 agentId、同一套后台 lifecycle），父侧结果是 `async_launched`；启动阶段、收尾阶段（child 已完成或失败）的 agent 和禁止后台的执行照旧取消；Stop 等其他停止仍取消前台 agent。开关开启时前台只剩禁止后台的执行，这条转后台路径与 `autoBackgroundMs` 只在开关关闭时触发。
- 创建 child runtime 时记下它是否由前台 Agent 启动（`subagents.startedInForeground`），之后不再改；前台转后台不更新这个值。SendMessage 恢复的 child 在后台运行（恢复前已登记为后台），值为 false。开关开启时只有禁止后台的执行里值为 true。child 的后台 Bash 按这个值选择后台文案（同步子代理的“最终回复后不再通知”句，见 [04-bash.md](04-bash.md)「模型 result 映射规则」）；运行结束时按这个值决定直接结束还是进入 parked，见「子代理自己的后台工作」。
- runtime 仅在 `SubagentPort.sendMessage` 可用时注册模型可见 `SendMessage`；当前 profile-backed child 固定关闭 subagent 能力且不注入该 port，因此不会注册 `SendMessage`。若未来 child 提供该 port，tool allowlist/disallowlist 仍会继续过滤模型可见工具。
- 内建 agent 包含默认的 `general-purpose` 和只读搜索用的 `Explore`；project/user profile 可以覆盖 system prompt、tool policy、model、skills 和 background 设置，permission mode 见下一条。profile 的 `tools: ["*"]` 仍需经过全局 child tool filter、profile `disallowedTools` 和 runtime allow/disallow 规则收敛。
- 子会话权限模式：profile 省略 `permissionMode` 时继承父会话模式与 Plan 状态，内置 Explore 相同；父为 guarded 时，任何来源的 yolo（含 `bypassPermissions`、`dontAsk`）都收紧为 guarded。用户级 profile 按声明生效；项目级 profile 的声明在解析时剥离；插件 profile（官方与第三方同一规则）只在比父会话模式更严格时生效，严格程度从严到宽为 plan、build、edit、guarded、yolo，`auto` 未实现，按继承处理。规则与威胁边界见 [项目配置信任边界](../../../../../../docs/security/deep-link-project-trust-boundary.md)。
- 用 `SendMessage` 恢复已结束的子会话时，按父会话**当前**的模式与 Plan 状态重新计算子会话模式（规则同上），覆盖子会话落盘时的执行状态。修复原因：恢复路径曾沿用子会话落盘的模式，父会话从 yolo 改为 build 后恢复的子会话仍以 yolo 运行，升级前落盘为 yolo 的 Explore 与插件 bypass 子会话也不受上述规则约束，父会话开启 Plan 后恢复的子会话也不在 Plan。
- `Agent` 与 `SendMessage` 都声明为只读（`readOnly: true`），父会话开启 Plan 时都能调用；子代理的工具按上面算出的子会话模式判定。给运行中的子代理发消息只投递消息，不重算它的模式。修复原因：`SendMessage` 曾声明为非只读，被 Plan 闸门拒绝，父会话在 Plan 下无法唤醒已结束的子代理补发报告，上一条的 Plan 恢复路径从模型侧也无法到达。
- provider-visible `TaskStop` 可以停止当前 runtime 中已经 background 的 `local_agent` / `local_bash`；`local_agent` 的 result `command` 使用短 `description`，不得回退为完整 `prompt`。
- `TaskOutput` 只注册给 workflow actor（`taskType` 为 `workflow_child` 或 `nested_workflow_child`），main 与 subagent
  不注册（2026-11-20，由 `resolveRuntimeDisallowedTools` 按 taskType 决定，变更链见
  [00-tool-change-chain.md](00-tool-change-chain.md)「TaskOutput 只给 workflow actor」）。main 与后台启动的子代理等后台
  Agent 或后台 Bash 的方式是结束本轮、等完成通知（子代理进入 parked）；运行中要看进展时，用无进展提醒、`SendMessage`
  （子代理用 `RespondToCoordinator` 回复）或 Read 后台 Bash 的输出文件；Bash 描述写明完成会通知、不要轮询输出文件
  （04-bash.md「Prompt 约束」）。前台启动的子代理在最终回复时结束，后台命令随之停止，本轮内要等结果时没有专门的
  工具，是已知限制。原因：`TaskOutput`
  （`block=true`）让本轮阻塞在后台任务上，连续超时时整轮卡住。workflow actor 必须在这次 ask 里交出结果，本轮结束后
  没有读通知的一方，所以保留 `TaskOutput` 在本轮内等待。

### Built-in Explore 身份边界

- `AgentProfile.source` 是加载器写入的身份事实，frontmatter 不能覆盖。project/user profile 可以用
  同名 `Explore` 覆盖内置定义，但覆盖后仍保留自己的 source。
- 只有 `name === "Explore" && source === "built-in"` 才使用内置只读 prompt、动态 Explore
  tool pool、`explore` toolset、专用 permission service 和未显式设置 permission mode 时的 yolo。
- 同名自定义 Explore 与其他自定义 profile 一致，使用自己的 prompt、tools，并按自己的
  `mcpServers` 限定 parent MCP 可见范围；使用 `main` toolset，并继承普通 custom agent 的权限语义。

### Child MCP 所有权与启动快照

- MCP adapter 的连接与关闭生命周期属于 parent runtime。child 只等待并复用 parent
  `mcpStartupPromise` 保存的启动 snapshot，不在创建时重新调用 parent `status()` 或 `listTools()`。
- `mcpServers` 只接受 parent server name 字符串列表；省略或空列表表示不额外限制。非空列表按
  descriptor 原始 `serverName` 精确限定 snapshot，只有启动时状态为 connected 的 descriptor 可见。
- wildcard/继承工具集和显式 MCP tool 校验使用同一份 scoped snapshot；显式 tool 按完整模型可见名称
  匹配，不从 `mcp__<server>__<tool>` 拆分反推 server。
- child 持有 snapshot-backed borrowed port：`status()` / `listTools()` 只回放固定 snapshot，
  `callTool()` 委托 parent；connect、reconnect、disconnect 均拒绝，child close 不传播给 parent。
- 这是固定启动快照语义：parent 启动后才经 OAuth 或重连出现的新 descriptor，要到 parent runtime
  重建后才会进入 subagent 候选工具集。

```text
Parent startup -> MCP snapshot -> parent registry
                         |
Child spawn     -> scoped fixed snapshot -> provider tools -> parent.callTool
                         |
Child finish    -> no parent MCP cleanup
```

### SendMessage 当前范围

- `to` 必须是本会话启动过的 `local_agent` 的 task/agent id。当前不支持名称 alias。消息只投递给本进程 registry 里的 task，不转发给另一个进程里正在运行的子代理；registry 里没有的，按下文「冷恢复后找回目标」从 `metadata.json` 找回已结束的子代理，在本进程恢复。
- provider-visible description 和字段说明只覆盖 local-agent 子集；teammate mailbox、shutdown、
  plan approval 等 ZCode 未支持的 team protocol 不进入工具说明。
- 输入 schema（不支持跨会话消息）：`required` 为 `["to","message"]`；`summary` 可选，
  描述为 `A 5-10 word summary shown as a one-line preview in the UI. Defaults to the first line of a plain-text message; longer summaries are truncated to 200 characters rather than rejected.`，
  provider schema 声明 `maxLength: 200`，运行时超长不拒绝：超过 200 个 UTF-16 码元时保留前 199 个码元
  （末尾是高位代理时再去掉它，不切断 emoji 等代理对）并加 `…`；`message` 描述保持 `Plain text message content`。
  交付给 child 的只有 message（无论是否带 summary；summary 只用于预览），只有空白的 message 在 PreToolUse hook 与权限之前判为输入错误，模型收到 `<tool_use_error>message must not be empty</tool_use_error>`，不触发 PostToolUseFailure；resume 终态 child 时沿用原 task 描述，summary 不改描述；App 的 SendMessage 卡片标题用 message 的第一个非空行（与描述里的 "Defaults to the first line" 一致）。`to` 的描述与长度限制不变；不支持名称、teammate 和 `"main"`。
- running agent：sink 依次尝试，前一步不成才走下一步：
  1. agent parked：消息作为新的一轮放进 child 命令队列，返回 `queued`，见「子代理自己的后台工作」。
  2. steer 进当前这一轮，返回 `steered`。得到 `no_active_turn`（没有正在跑的一轮）时每 10ms 重试，最多再试 20 次
     （约 200ms），每次重试前重新做第 1 步；得到 `turn_not_steerable`（这一轮在写最终回复，不再读消息）时不重试，
     重试也进不去。
  3. 仍进不去，或这次运行还没注册 sink（正在启动），返回结构化失败，什么都不排队，模型收到纯文本、没有 `is_error`：
     `${to} could not take the message right now. Nothing was queued; send it again in a moment. If it has finished by then, SendMessage resumes it with the message.`
     文案不说原因：agent 正在启动、两轮之间、正在被停止时都会到这一步。再发时 agent 已结束，就按下一条恢复它；
     还在跑，就再走一遍第 1、2 步。每次返回这条失败写一条 info 日志
     （`event: subagent.send_message.not_taken`）：还没注册 sink 时 `reason` 为 `no_message_sink`，否则是 sink 抛出的
     错误文字，例如 `Subagent message rejected: no_active_turn`。
  - 修复原因：原来第 3 步把消息放进任务的待投递列表（`pendingMessages`），回执说 `queued`。这个列表只在一次运行
    注册 sink 时读一次，之后进入列表的消息没有人读，运行结束时丢弃。现在不排队，删掉这个列表和读写它的代码
    （`queueMessage`、`drainMessages`、注册 sink 时的补投递、闲时任务把它算作未完成工作的条件）。
  - SendMessage 的 message 最多 20000 字符，steer 的上限是 200000 字节，所以 steer 不会因为输入太大被拒绝；
    空白的 message 在工具入口就被拒绝。实际到第 3 步的只有上面两种原因。
  - agent 刚结束、还在收尾（包括被停止、看门狗超时）时，再发可能先得到下文「上一次执行还没结束时不恢复」的拒绝，
    那条拒绝自己说明原因，稍后再发即可恢复。
  - 已知限制：steer 先把消息放进这一轮的待读输入，再写事件。写事件抛错时 sink 抛错，runner 照样回复
    `Nothing was queued`，但消息已在这一轮里，模型再发会让 child 收到两次。目前事件存储在内存里，写事件不会抛错，
    生产上走不到，所以不改代码。以后事件存储可能抛错时，要先让 runner 只把 steer 明确的拒绝转成这条失败，其他
    异常照常抛出。
- terminal agent 仍保留 profile 和 child session id 时，`SendMessage` 复用原 child session 并在后台恢复；目标、profile 或 child session metadata 缺失时返回结构化失败。
- 冷恢复后找回目标：registry 只在进程内存里，App 重启、进程崩溃，或 session 闲置被常驻池关闭（无订阅 10 分钟、超过 16 个常驻 session）后再打开，registry 里就没有之前的子代理，但父模型仍能从 transcript 里拿到 agentId。registry 里没有 `to` 时，按父 transcript 里这个 agent 的 Agent part 记下的 `outputFile`，读同目录的 `metadata.json`，重建一个终态 task 快照（`agentId`、`parentSessionId` 都要与本次一致，并要有 `childSessionId` 与 `profileId`），再走上面同一条恢复路径；恢复时登记的是新的 running 快照，这份重建的快照只在恢复准备失败时写回 registry
  （「执行流程」的启动准备失败），并带 `restoredFromRunMetadata` 标记：子代理目录不把它算作本实例的任务记录
  （见「上一代 runtime 遗留的 Agent」）。`agentId → outputFile` 的索引在父会话 resume 时从已读出的全部消息里建，只在内存里，不多一次 IO：用全部消息而不是 active 分支，compact 之前与 rewind 掉的 agent 也在索引里，与进程内 registry 不按分支过滤一致；resume 在第一轮之前完成，SendMessage 不会先于索引执行。路径只来自 transcript，不按当前存储配置推算：用户之后改了存储配置也能找到。重建的快照带上这个 `outputFile`，恢复的运行在同一目录写 `output.txt` 与 `metadata.json`，下次冷恢复按同一路径读到最新状态。transcript 里没有这个 agentId（旧 transcript、`to` 写错）时返回找不到。状态按 metadata：`completed`、`failed` 照用，`stopped` 记为 `killed`；`running`、`parked` 表示那次运行没有写下终态，只有 child session 在本进程启动前就不再写入（与恢复时的中断对账用同一个写入时间判断）才当作 `failed` 恢复，否则可能还有别的进程在跑它，不恢复；对账还要求 child 没有终态，这里不要求：child 已有最后结果时照样按 `failed` 恢复，续接不受影响，只是成功文案写 `stopped (failed)`。child session 不存在时也不恢复。不恢复的情况返回与找不到目标相同的结构化失败。读文件期间另一次 SendMessage 已恢复同一目标时，以 registry 里的为准，不再起第二个 runtime。每次找回写一条 info 日志（`event: subagent.send_message.cold_restore`）：`outcome` 为 `snapshot_rebuilt`（快照已重建，带 metadata 里的状态和恢复用的状态；之后的恢复仍可能失败，例如 profile 已不可用），或不恢复的原因 `not_in_transcript`、`no_metadata`、`metadata_mismatch`（`parentSessionId` 不一致，或缺 `childSessionId` / `profileId`；`mismatch` 字段列出对不上的字段名）、`child_session_missing`、`may_be_running_elsewhere`。修复原因（2026-11-10）：原来 registry 里没有就直接返回找不到，父模型拿着 transcript 里的 agentId 也无法续接。已知限制：`running` 只按 child session 的最后写入时间判断。另一个进程正在跑这个子代理、而它正在执行一个长时间不写盘的工具时，最后写入早于本进程启动，会被当作被中断，在本进程恢复，两个 runtime 交错写同一个 child session。要严格区分，需要在 `metadata.json` 里记下运行它的进程并检查是否存活，目前不做（与「上一代 runtime 遗留的 Agent」同一限制）。同一限制的另一种情况：两个进程同时打开同一个父会话、registry 都没有目标，并几乎同时对同一个已结束的 agent 调用 SendMessage，两边都在对方写下 `running` 之前读到终态，各自重建快照并恢复同一个 child session（「以 registry 为准」只协调本进程内的调用）。当前产品不支持两个进程同时打开同一个会话：桌面端是单实例，同一 workspace 只有一个 CLI 进程；独立 CLI/TUI 没有官方产物，与桌面端同时使用是禁止的，Preview 与生产版同时使用同理。所以不加跨进程锁。以后要支持多进程同时打开同一会话时，父会话本身也会被两边并发写入，应整体引入跨进程的会话归属，不要只给子代理恢复单独加锁（!3624 评审 CR-01，2026-11-11）。
- 上一次执行还没结束时不恢复，返回结构化失败 `Cannot resume local agent <agentId>: its previous run is still stopping. Wait a moment, then send the message again. If this keeps failing, start a new Agent instead.`，registry 里的终态不变。task 是终态不代表执行已结束：看门狗超时、TaskStop 或 App 停止时，runner 先提交 failed / killed，child runtime 收到中止后还在收尾（abort 后也可能一直不 settle）；正常结束时，认领终态之后还要写结果文件和终态事件。这时恢复，两次执行会交错：两个 runtime 交错写同一个 child session；上一次执行的 `BackgroundTaskCompleted` 不带 executionId，排在新执行的 `SubagentSpawned(resumed)` 之后，会把新执行的后台行标成已结束；上一次执行的终态 `metadata.json` 会写在新执行的 `running` 之后。
  - 是否结束只看 runner 按 agentId 记下的工作（`agentWork`）：child 执行（`runExploreAgent`）、child runtime 的关闭（端口在返回执行结果之前交给 runner；关闭失败时句柄留给 owner 关闭，见「子代理自己的后台工作」）、后台运行与收尾（后台启动、前台转后台、SendMessage 恢复）、停止入口（`stopTask`）的收尾、恢复的准备、启动阶段补写的终态事件。每段工作 settle（成功或失败）才移除，不加超时；旧执行一直不 settle 时一直拒绝，文案末句给出改用新 Agent 的退路。
  - 停止入口的收尾在提交 killed 的同一段同步代码里记下，恢复的准备在登记新执行的同一段同步代码里记下，所以 SendMessage 读到终态时一定也读到它们。前台启动的收尾在 Agent 结果返回之前做完，模型拿到 agentId 时它已经结束。
  - 拒绝时写一条 info 日志（`event: subagent.send_message.resume_refused`，`reason: previous_run_stopping`）。文案对正常结束、还在收尾的执行同样说 still stopping：模型只需要知道稍后再发。
  - 修复原因（2026-11-20）：恢复准备期间（写元数据时）被停止的执行没有 child 在跑，原来停止入口还在写产物时，另一次 SendMessage 就能登记新的执行；停止入口随后按 agentId 读到新的执行，这次停止在父级没有终态事件；killed 通知标到新的执行上，新的执行完成时的通知被当成重复丢掉；停止的 `metadata.json` 写在新的执行之后，新的执行运行期间是 `stopped`；第一次 SendMessage 也以内部错误结束。
  - 修复原因（2026-11-21）：原来 child 还有常驻工作（例如还在跑的后台 Bash）时执行先返回，旧 runtime 在后台继续运行（已发布版本用 `retire()`，要等后台工作自己结束），这时恢复的 runtime 与旧 runtime 交错写同一个 child session。现在 child runtime 的关闭也记在 agentId 名下，关闭完之前不恢复。另外，收尾改为先认领终态、再写结果文件和终态事件（后台流程第 7 步）之后，认领到写完事件之间恢复会出现上面的交错，所以后台运行与收尾也记在 agentId 名下。
- queued 和 terminal resume 的模型可见成功文案分别固定为：
  `Message queued for delivery to ${to} at its next tool round. If it finishes first, it is resumed with the message and notifies again, so wait for that notification before resending.`
  （`queued` 只有一种情况：agent parked，消息作为新的一轮放进 child 命令队列。这一轮结束后 agent 一定会再通知
  一次：再次 parked 时是中间通知，否则是终态通知。）
  `Agent "${to}" was stopped (${status}); resumed it in the background with your message. You'll be notified when it finishes. Output: ${outputFile}`。
  `steered` 是 ZCode 的 active-turn 扩展，保持现有独立文案。
- 找不到目标（registry 与冷恢复都没有，或目标不是 local agent）时返回结构化失败，模型收到纯文本、没有 `is_error`：
  `No agent named '${to}' is reachable.\nUse the agentId returned in the Agent result to message a local agent.`
  （2026-11-14，原来是 `No active local_agent task found for target ${to}.`）。ZCode 没有列出可联系对象的工具，
  所以第二行指向 Agent 结果里的 agentId。
- terminal resume 继续只发布 `SubagentSpawned(background=true, resumed=true)`；V4 在同一次投影中
  复用原 `agentId` / `childSessionId` 恢复 running row 和 cancellable background work，并保留原
  `Agent` tool call 的 `parentToolCallId` 作为 row 展示锚点。不得用本次 `SendMessage` call id 覆盖，
  也不得为同一次 resume 再补发 `BackgroundTaskStarted`；Stop 继续走现有 runtime task abort 路径。
  CLI 的后台任务表（`SessionProjection.backgroundTasks`，旧版子代理查询和 V4 冷启动种子读它）按同一个事件：
  收到这条 Spawned 时把这一项原位换成运行中（`status: running`、`cancellable: true`、`startedAt` 为事件时间，
  `toolCallId` 为本次 SendMessage 的 call id，与之后的终态事件一致；不带上一次运行的结束时间和输出），表里没有
  时追加。之后 parked 的 `BackgroundTaskUpdated` 和终态的 `BackgroundTaskCompleted` 照常改这一项。修复原因
  （2026-11-19）：这张表原来只由 Agent 工具追踪器的 `BackgroundTaskStarted` 建项，恢复的运行没有追踪器。冷恢复
  （App 重启、常驻池关闭）后表里没有这一项，parked 事件只改已有项，子代理目录和 V4 冷启动种子把正在运行（含
  parked）的恢复运行显示成已结束；没有冷恢复时，恢复后到第一次 parked 之前显示上一次运行的已结束状态。
- 恢复准备期间（登记新的执行之后、`SubagentSpawned` 写完之前）agent 被停止（胶囊单项停止、TaskStop、App 停止、
  rewind 取消、闲时任务收尾、owner close）时不恢复，按「先 SendMessage、后停止就不唤醒」处理，返回结构化失败，
  模型收到纯文本、没有 `is_error`：
  `${to} was stopped before it could take the message. The message was not delivered.`
  停止入口照常写终态事件、发 killed 通知；registry 保持这次执行的 killed，不放回恢复前的快照。被停止后又被另一次
  SendMessage 恢复成新的执行时，这次准备同样返回这句，不碰新的执行。写一条 info 日志
  （`event: subagent.send_message.resume_stopped`）。之后再发 SendMessage 仍按已结束的 agent 恢复。规则见
  「执行流程」第 11 步。停止入口判断目标是否已结束时，registry 里有这个任务就只看 registry，没有时才看后台任务表；
  带执行身份的停止（V4 子代理停止）原来就只看 registry。修复原因（2026-11-20）：上一次运行在表里有一项时（后台
  运行或中途转了后台），恢复准备期间这一项还是上一次运行的终态，到这次的 Spawned 才换成运行中；原来两边有一边是
  终态就当作已结束，TaskStop 返回 not running，rewind 和闲时任务收尾当作已停止，恢复的这次执行照常运行。
- `status: "success"` 只表示消息已被 `queued`、`steered` 或通过 `resumed_background` 接受，不表示目标 agent 已读取、接受任务或回复。
- lowercase `send_message` 是独立的 session mailbox 工具，不复用 `SendMessage` 的 local-agent 路由、output 或 display 语义。
- 当前没有独立的通用 resume tool，也不把 fork、worktree、team 或跨 session mailbox 能力隐式归入 `SendMessage`。

### RespondToCoordinator 当前范围

- `SendMessage` 保持 parent/main-only。running child 在当前 tool batch 结束后的合法 round 边界接收带
  `Message from coordinator:` 标识的 steer input，不中断正在执行的单个工具或 parallel batch。
- coordinator response port 已配置、`taskType === "subagent_child"` 且未被全局
  `toolDisallowlist` 禁用时，child 才暴露 child-only `RespondToCoordinator`。Explore runtime 会在最终
  allowlist 求交后补回这个 child control tool；Plan mode 通过显式 capability 放行，不把 session
  mutation 伪装成 read-only。
- `RespondToCoordinator` 只把回复排入 parent runtime command queue，不结束 child 当前任务；enqueue
  success 不表示 parent 已经读取、持久化或回复。
- response command 被 parent drain 后，完整 `<summary>` / `<message>` carrier 以 source
  `subagent_message`、visibility `model-only` 写入 parent model history 和 session store。它不进入用户
  可见消息、session title 或 `ReadSession` 的读取结果，但原始 session 导出、诊断、存储预算和 compact
  必须按可能包含该内容处理。
- synthetic user message source `subagent_message` 不是 `SessionEventType.SubagentMessage`
  lifecycle/progress event，也不是 child transcript 镜像。完整契约见
  [Subagent RespondToCoordinator](../../../../../../docs/subagent-respond-to-coordinator.md)。

### SendMessage 与 TaskStop display projection

- 工具 output 和 model content 保持各自 provider-visible 契约；展示层数据通过独立 `ToolResultDisplayPayload` 生成，不得反向修改模型可见结果。
- `local_agent_message` 只包含业务 `status`、可选 `error` 和可选 `message`；`error`、`message` 分别受 4 KiB UTF-8 预算约束。
- `task_stop` 包含 `taskId`、`taskType`、可选 `command`、`message` 和可选 `truncated`；`command`、`message` 分别受 16 KiB UTF-8 预算约束。
- display 从 handler 原始 output 生成，通过 live `tool_call_result.result.display` 下发，并写入 completed tool part 的 versioned metadata，不能混入 hook additional context。
- Desktop/Web 展示规范见 `docs/ui/tool-display-rendering.md`；CLI TUI 的暂缓适配和验收条件记录在 [Tool Change Chain](./00-tool-change-chain.md) 的 `TODO(TUI display parity)`。

## ZCode 设计结论

第一版不建议把 `SubagentTool` 直接写成一个巨型工具。应拆成一组稳定接口：

- `SubagentTool`：模型可见 schema、权限入口、result serialization。
- `AgentDefinitionRegistry`：加载 built-in/project/user/plugin/policy agents，做覆盖、解析失败报告和 capability filtering。
- `ToolPoolResolver`：按 agent policy、permission mode、async/fork/team 解析可用工具。
- `SubagentContextFactory`：创建隔离的 `ExecutionContext`，负责 trace、abort、read cache、content replacement、app state proxy。
- `AgentRuntime`：执行 query loop，消费 message stream，触发 hooks、skills、MCP cleanup。
- `SubagentTaskService`：管理 foreground/background 状态、progress、kill、auto-background、notification。
- `SessionStorePort`：session messages/parts、session entries、resume hydration。
- `SubagentMessageRouter`：按 agentId/name 投递消息（接不了时返回失败，不排队），支持 stopped resume。
- `WorktreeIsolationPort`：创建、检测变更、清理和恢复 worktree。
- `RemoteAgentPort`：远程 agent eligibility、bundle、launch、status、notification。

最低测试集：

- 省略 `subagent_type` 在 fork off 时选择 `general-purpose`，fork on 时走 fork。
- unknown agent type 和 denied agent type 返回不同结构化错误。
- required MCP pending 后可成功，failed 或无工具时报可操作错误。
- agent tool pool 正确排除 `AskUserQuestion`、`TaskOutput`、递归 `Agent` 等。
- async agent 返回 `async_launched`，完成后产生 task notification。
- running agent 的 `SendMessage` steer 进当前一轮（parked 时开始新的一轮），接不了时返回失败、不排队；stopped agent 可从持久化 session history resume。
- worktree 无变更自动清理，有变更保留路径和 branch。
- fork 子 agent 继承父 system prompt、tool pool、thinking config，并禁止递归 fork。
- sync agent 可被 background，并继续用同一 task id 完成。
- abort、静默超时、异常、无 assistant message、session history 缺失都有稳定错误；其中 abort
  需要覆盖 child runner/model promise 永不 settle 时，外层 `Agent` 仍能停止等待，静默超时
  需要覆盖 child 没有任何 session event 且 promise 永不 settle 的场景。
- 所有 spawn、tool call、hook、MCP、task state、notification、resume 事件都携带同一个 `traceId`，并记录 parent session/turn/toolCall/span 关系。
