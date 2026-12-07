# Git 架构设计

## 相关文档

- [Git 分支切换与创建底层能力设计](./branch-switching-service-design.md)

## 背景

当前项目已经具备一套比较清晰的分层和跨端通信骨架：

- UI 通过 hooks 消费服务，不直接访问底层实现
- Desktop / Web / Remote 都通过 `IServiceAccessor` + RPC 服务链路访问业务能力
- `IPlatformService` 只承载必须经过宿主环境的动作，不承载常规业务逻辑

Git 功能如果要长期可维护，应该复用现有服务架构，而不是走新的直连路径。

## 设计目标

- Git 能力在本地、远程、Web 三种运行方式下保持统一抽象
- Git 相关逻辑严格落在 `Types -> Config -> Repo -> Service -> Runtime -> UI` 依赖方向内
- Git 能读取用户环境里的真实 Git 配置，而不是维护一套项目自己的伪 Git 配置
- UI 能复用现有右侧 side pane、diff 渲染、文件树组件，避免再造一套壳

## 非目标

- v1 不做完整 Git 客户端
- v1 不做 rebase / cherry-pick / stash / submodule 管理
- v1 不接管用户的全局 Git 安装、SSH、GPG 或 credential helper 生命周期
- 会话级回滚与基于 Git 的撤销能力不在本文讨论范围内

## 核心判断

### 1. Git 应该是标准业务服务，不应放进 `IPlatformService`

推荐新增 `IGitService`，走现有 RPC 服务链路。

原因：

- Git 不是只在 Electron main 才能做的宿主动作，而是常规业务能力
- Remote 模式下 Git 必须在远端工作区所在环境执行，不能绑定到本机平台层
- Web 模式本质上也是通过服务端工作区提供 Git 能力，仍然适合放在 service 层

这也符合当前 `IPlatformService` 的职责边界：它只放 native dialog、窗口控制、外链打开之类“必须穿越宿主边界”的操作。

## 推荐方案

### 方案 A：新增独立 `GitService`，本地 / 远程都走同一服务协议

这是推荐方案。

#### 高层结构

```mermaid
flowchart LR
  UI["UI / Hooks / Side Pane"] --> Runtime["useGitRepository / useGitActions"]
  Runtime --> RPC["RPC Channel"]
  RPC --> Service["IGitService"]
  Service --> Repo["GitCliRepo"]
  Repo --> Provider["GitCommandProvider"]
  Provider --> Git["System Git CLI"]
```

#### 为什么推荐

- 完全贴合现有项目的服务化架构
- 本地与远程只是在服务实现来源上不同，不会把 UI 设计绑死在某个平台
- Git 命令、解析、容错、日志都能在服务层统一收口
- 后续要扩展 staged/unstaged、branch、commit、discard 等能力时不会散到 UI

## 分层设计

### Types

建议新增 Git 领域 DTO，放到 `packages/shared/src/git.ts`，并在 `packages/shared/src/index.ts` 导出。

建议至少包含：

- `GitRepositorySummary`
  - `workspacePath`
  - `repoRoot`
  - `workspaceInRepoPath`
  - `branchName`
  - `headRefType`
  - `ahead`
  - `behind`
  - `isDirty`
  - `isGitAvailable`
  - `isRepository`
- `GitFileChange`
  - `path`
  - `repoRelativePath`
  - `workspaceRelativePath`
  - `x`
  - `y`
  - `kind`
  - `isStaged`
  - `isUntracked`
  - `isConflicted`
- `GitDiffRequest`
- `GitDiffResult`
- `GitIdentity`
  - `userName`
  - `userEmail`
  - `nameSource`
  - `emailSource`

### Config

建议新增 Git 领域配置层，负责：

- Git binary 解析策略
- 命令默认参数
- 超时、输出大小、日志脱敏规则
- repo root 与 workspace 子路径关系的判定策略

建议文件：

- `packages/services/src/git/config.ts`

### Providers

为了符合项目里“横切关注点通过 Providers 进入”的原则，Git 域内部建议显式引入 Provider 层。

建议至少拆成两个 provider：

- `GitCommandProvider`
  - 负责统一执行 `git` 命令
  - 负责 cwd、env、timeout、stderr、exit code、日志
- `GitEnvironmentProvider`
  - 负责发现 Git binary
  - 负责补齐安全环境变量
  - 负责平台差异适配

Provider 层只做“如何执行”和“如何适配环境”，不做 Git 业务语义。

### Repo

Repo 层是对 Git CLI 的薄封装，不承载 UI 语义。

建议文件：

- `packages/services/src/git/repo/gitCliRepo.ts`

建议职责：

- `resolveRepository(workspacePath)`
- `getStatus(workspacePath)`
- `getDiff(workspacePath, path, staged)`
- `stage(workspacePath, paths)`
- `unstage(workspacePath, paths)`
- `discard(workspacePath, paths, stagedScope)`
- `commit(workspacePath, message)`
- `getIdentity(workspacePath)`

### Service

Service 层对 UI 暴露稳定语义，并隐藏 Git CLI 细节。

建议文件：

- `packages/services/src/git/git.ts`
- `packages/services/src/git/gitService.ts`

建议对外接口：

- `getRepositorySummary`
- `getChanges`
- `getDiff`
- `getBranchComparison`
- `stagePaths`
- `unstagePaths`
- `discardPaths`
- `commit`
- `getIdentity`
- `refresh`

如果后续需要订阅式刷新，再补动态事件：

- `onDynamicRepositoryEvent(workspacePath)`

### Runtime / UI

UI 层只通过 hooks 消费 `IGitService`。

当前 hooks：

- `packages/ui/src/hooks/useGitRepository.ts`
- `packages/ui/src/hooks/useGitActions.ts`
- `packages/ui/src/hooks/useGitAutoRefresh.ts`

UI 组件建议：

- `GitPane`
- `GitRepositoryHeader`
- `GitChangeSourceSelect`
- `GitChangesTree`
- `GitDiffPanel`
- `GitCommitPanel`

### Git pane 内部的数据来源切换

Git pane 左侧建议有一个变更来源下拉，不同模式切换不同的数据来源。

建议支持四种模式：

- `未暂存`
  - 数据来源：Git worktree 相对 index 的改动
  - 主要接口：`getChanges` / `getDiff`
  - 冲突文件（unmerged）：index 中没有 stage 0，`git diff` 会输出 `diff --cc` 合并格式，预览组件不支持。冲突文件统一比较 `HEAD` 到工作目录：patch 用 `git diff HEAD -- <path>`，全文对比用 `HEAD:<path>` 与工作文件，行数用同一范围的 numstat。冲突标记作为新增行显示
- `已暂存`
  - 数据来源：Git index 相对 `HEAD` 的改动
  - 主要接口：`getChanges` / `getDiff`
- `全部分支更改`
  - 数据来源：上游与 HEAD 共同基点到工作目录的净差异，包含已提交未推送与未提交修改；列表、行数及预览共用此范围。未跟踪文件沿用有界统计，忽略文件不计入
  - 主要接口：`getBranchComparison`
  - 统计范围：workspace 是仓库子目录时，`numstat` 与截断时的 `--shortstat` 都把该子目录作为 pathspec 交给 Git，输出预算只花在当前 workspace 上。不能先对整个仓库读取再过滤，否则其他目录的改动会先占满上限，当前 workspace 的文件被静默丢掉。跨出 workspace 的重命名按范围内的新增或删除显示。pathspec 一律用 `:(top,literal)<path>` 字面匹配：Git 默认按通配解释，目录名为 `sub*` 时会匹配同级的 `subx/`，让同级目录占用输出预算并计入总数。冲突检测、冲突行数和冲突文件 diff 的单文件 pathspec 同样按字面传入
  - 差异过大：`git diff --numstat` 输出超过 Git 输出上限（512 KB）时不报错。服务只保留已读到的完整记录，并返回 `truncation`：`limitBytes` 为触发的上限；`total` 为真实总数（`git diff --shortstat` 加未跟踪文件统计，只在截断时执行，读取失败为 `null`）。“删除后重建”的文件（基点里有、当前为未跟踪）按基点内容到工作文件比较。截断时读到的记录不完整，对不在已读记录里的未跟踪路径按路径向 Git 补查删除记录；列表与总数用同一结论：重建文件只算一个文件，行数用重建后的差异替换删除记录。列表顶部提示“改动文件过多，只显示了 N 个文件”，右侧 `?` 按钮的浮层说明原因、上限、已显示/总数、比较对象和处理方法。顶部 Changes 显示真实总行数；`total` 为 `null` 时显示“差异过大”，不把部分行数当总数。超时仍是读取失败
  - 失败隔离：Review 面板的 `refresh` 仍是一次快照。分支对比失败时，服务返回 `branchComparison: null` 和结构化的 `branchComparisonError`，不让整个快照失败；未暂存、已暂存照常显示，只有选中“全部分支更改”时显示该错误。`git status` 失败仍使整个面板失败，因为所有来源都依赖它
  - 没有共同历史：`git merge-base` 退出码 1 且无输出表示上游与当前分支没有共同提交（引用无效是退出码 128，按普通失败处理）。服务返回 `code: "no-common-history"` 和上游分支名；界面显示“无法和上游分支比较”，`?` 浮层说明常见原因（上游选错、force push、浅克隆）和处理方法。不自动退回比较 HEAD 或上游最新提交，避免隐藏上游选错的问题。其他失败为 `code: "failed"`，显示 Git 原始错误

```text
refresh ─┬─ getStatus            失败 → 整个面板错误
         ├─ getIdentity
         └─ getBranchComparison  失败 → branchComparisonError（只影响分支来源）
                                   ├─ no-common-history（merge-base 退出码 1、无输出）
                                   └─ failed（其他错误，带原始信息）
                                 超限 → changes 部分 + truncation { limitBytes, total }
```

- `上一轮更改`
  - 数据来源：当前会话投影 latestFileChanges 指向的最新有修改轮次，按现有 fileChanges 查询读取真实明细；运行中按版本更新，空轮保留
  - 主要接口：现有 V4 会话共享订阅与 fileChanges 查询；与胶囊 View all changes 共用 Git Review 的 Last turn，不写入 `IGitService`

这里建议把“Git pane”理解为“统一的改动审阅面板”，而不是把每一种视图都硬塞成 Git service 的职责。

文件卡片各自展开、收起：展开一个文件不收起其他文件。切换来源时全部收起；刷新后已不存在的文件移出展开集合，仍存在的保持展开；查找跳到折叠文件里的命中时只展开该文件。

```text
expandedPaths: Set<path>
  点击文件   → 只切换该文件
  查找命中   → 加入命中文件
  刷新       → 移除已消失的路径
  切换来源   → 清空
```

其中：

- 前三种模式属于 Git 领域，走 `IGitService`
- `上一轮更改` 属于会话级改动审阅，只在 Git pane 里共用一套树和 diff 展示壳，保持只读

这样做的好处是：

- 保持 Git service 的边界清晰
- `上一轮更改` 不需要为了 UI 入口位置而伪装成 Git 数据
- 变更树、diff 面板、右侧审阅体验仍然可以复用一套组件

## 本地、远程、Web 的执行位置

### 本地 Desktop

- `createLocalServices()` 注册本地 `GitService`
- Git 命令在本机工作区执行

### Remote Desktop

- Git 必须像 `file/system/terminal` 一样，来自远端服务
- 不能在本机 host 里替远端 workspace 执行 Git
- 远端窗口只保留本地的 setting / credential / broadcast；Git 应归入远端服务集合

### Web

- Web 端不单独做 Git 实现
- 仍通过 websocket 后端服务提供 Git 能力

结论：

- Git 的执行位置必须和 workspace 的真实落点一致
- Git 服务的归属应该和 `file/system/terminal` 对齐，而不是和 `setting` 对齐

## 命令策略

推荐坚持使用系统 Git CLI，而不是引入 JS Git 实现。

原因：

- 能自然复用用户现有的 Git 安装与配置
- 兼容 `includeIf`、平台默认路径、Git for Windows 等真实环境
- 后续遇到 SSH、credential helper、换行符策略时更不容易偏离用户认知

建议命令：

- 仓库检测
  - `git rev-parse --show-toplevel`
- 状态
  - `git status --porcelain=v2 --branch -z`
- 读取身份
  - `git config --get user.name`
  - `git config --get user.email`
  - 需要来源时再用 `git config --list --show-origin --null`
- diff
  - `git diff --no-ext-diff --no-textconv -- <path>`
  - `git diff --cached --no-ext-diff --no-textconv -- <path>`
- 分支比较
  - `git merge-base @{upstream} HEAD` 解析基点，再执行 `git diff --no-ext-diff --no-textconv <base> --`；无 upstream 使用 HEAD，unborn 使用空树
- stage
  - `git add -- <path...>`
- unstage
  - `git restore --staged -- <path...>`
- 丢弃工作树改动
  - `git restore --worktree -- <path...>`
- 提交
  - `git commit -m <message>`

### Git 子进程安全调用约定

产品构造的 git 子进程必须经过 `GitCommandProvider.run`（`packages/services/src/git/providers/gitCommandProvider.ts`）。
调用方只传子命令与参数，不再自行拼接安全参数；入口统一做以下加固（`buildProductGitArgs` 与只读 filter 覆写）：

1. 固定前缀 `-c core.fsmonitor=`：自动查询不执行仓库配置的 fsmonitor 脚本。打开工作区不等于授权运行该脚本。
2. 子命令为 `diff`、`show`、`log` 时，紧跟子命令追加 `--no-ext-diff --no-textconv`。
   - `--no-ext-diff` 只禁止 external diff driver（`diff.external` 与 `diff.<driver>.command`），不禁止 `diff.<driver>.textconv`。
   - textconv 在输出 patch 时执行：`diff -p`、`--binary`、`--no-index`、`show`、`log -p`。
     `--numstat`、`--stat`、`--name-only`、`show <ref>:<path>` 不执行，追加参数对它们无副作用。
   - 两个参数必须同时带上，`--binary` 不会关闭 textconv。
3. 子命令为 `status`、`diff`、`diff-files`、`diff-index`、`diff-tree`、`show`、`log` 时，执行前按当前 `cwd` 与有效环境变量探测全部作用域（`local`、`worktree`、`global`、`system` 及 `include`/`includeIf`）下已声明的 filter driver，并在本次命令中全部禁用：
   - 探测命令：`git config --includes --null --name-only --get-regexp '^filter\..*\.(clean|smudge|process|required)$'`。只读取键名，避免超大配置值触发输出截断绕过。
   - 退出码 `1` 表示未配置任何 filter，直接执行目标命令；其他非 `0` 退出、超时、输出截断或键名不可解析时 fail-closed，不启动目标命令。
   - 对每个发现的 `<driver>` 同时覆写 4 个键：`filter.<driver>.clean=""`、`filter.<driver>.process=""`、`filter.<driver>.smudge=""`、`filter.<driver>.required="false"`。Git 将该 filter 视为无副作用直通（no-op passthrough），不会因 `required=true` 报错，且差异统计与预览基于原始内容。
   - 覆写通道：Git ≥ 2.31 通过环境变量 `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_<n>` / `GIT_CONFIG_VALUE_<n>` 注入（避免 `-c key=value` 按首个 `=` 切分导致含 `=` 的 driver 名绕过，也避免触碰 Windows 命令行长度限制）；Git < 2.31 或版本未知时，不含 `=` 的 driver 改用 `-c` 注入，含 `=` 的 driver 则 fail-closed。
   - `getGitCommandEnv()` 大小写无关地清理继承的 `GIT_CONFIG_COUNT`、`GIT_CONFIG_KEY_<n>`、`GIT_CONFIG_VALUE_<n>` 等仓库级环境变量，防止外部注入干扰。
   - 并发复用：仅在 `command.env` 为空时合并同一 `cwd` 的进行中探测请求（例如 `getStatus()` 的 3 条并行命令共用一次探测），请求结束后立即移除，不跨轮缓存。
4. 调用方不重复声明上述参数，避免漏加。`GitCommandExecutionResult.args` 保留调用方原始参数，只有实际 spawn 的 argv 与环境带加固配置。

预览与统计使用原始内容，worktree 补丁必须可应用到原始文件，不接受转换后的展示文本。
显式用户写操作（`add`、`restore`、`commit`、`switch`、`push`、`worktree`、`apply`）与用户显式执行的终端/Bash 命令不禁用 filter，保留用户的 LFS / 自定义 clean 与 smudge 流程。

已知边界与范围外：

- Git LFS 仓库中，未修改且命中 index stat 缓存的文件仍显示干净；若 LFS 文件仅 `mtime` 变化而内容未变，自动 `status` 在禁用 filter 下会短暂将其标记为已修改，执行常规 Git 操作后恢复。
- 子模块自带的 `.git/modules/<name>/config` 不在父仓库 `git config` 探测范围内。

- CLI 工作流（`apps/zcode-cli` 的 `workflow-git-world-read.ts`）是非自动执行的独立进程，沿用其固定 argv 契约（`--no-ext-diff --no-textconv`）。
- CLI 自动 git 快照（`apps/zcode-cli/packages/adapters/src/context/git-snapshot.ts`）使用自己的固定环境与配置覆写，并在执行自动 `status` 前采用同款全作用域 filter 探测与禁用逻辑。

回归验收：`pnpm test:git-invocation`，在临时目录创建同时带 `diff.external`、`diff.<driver>.textconv`、`core.fsmonitor`
以及 `filter.<driver>.clean` / `filter.<driver>.process`（覆盖 local、global、`include.path`、含 `=` 的 driver 名、`required=true`）
脚本的仓库；脚本只写调用标记并输出可区分的文本。先用原生 git 确认未加防护时标记会出现，再经 provider 调用
`diff`、`diff --numstat`、`show`、`log -p`、`--no-index`、`status`，即使调用方自带 `--no-ext-diff`，断言无标记、patch 与统计来自原文；并验证显式写操作（如 `git add`）仍保留 filter 语义。

## 仓库根目录与 workspace 路径

`workspacePath` 不一定等于 `repoRoot`。

例如：

- 用户打开的是 monorepo 根目录
- 用户打开的是 monorepo 下某个 package 子目录

因此 Git 域必须同时保留三类路径：

- `workspacePath`
- `repoRoot`
- `workspaceInRepoPath`

推荐行为：

- 服务层始终基于 `repoRoot` 执行 Git
- UI 默认展示“当前 workspace 作用域内”的文件
- 后续如果需要，再增加“显示整个仓库”开关

这样能避免 workspace 打开的是子目录时，直接看到整仓库其它区域变更而产生困惑。

## 日志与可观测性

根据项目约束，涉及交互和复杂状态切换的能力需要补日志。

建议：

- UI 层统一使用 `packages/ui/src/logger.ts`
- `GitCommandProvider` 不默认打印每条 Git 命令；Git 探测和状态查询属于高频内部细节，
  需要排查时优先在上层一次性生命周期、失败分支或专门调试入口补充有边界的日志。

不要记录：

- 完整环境变量
- 敏感 token
- credential helper 的敏感输出

## 与现有 side pane 的结合

当前右侧共享 pane 已经统一承载 `browser` 和 `code-viewer`。

推荐扩展为：

- `browser`
- `code-viewer`
- `git`

而不是在左侧 `WorkspaceSidebar` 再新增一个与 task 并列的大导航区。

原因：

- 当前左侧栏已经明确承担 workspace / task 导航
- Git 更像“当前工作区的操作上下文”，适合在右侧展开
- 可以直接复用现有可调宽度、面板切换、关闭逻辑

## 实施顺序建议

### Phase 1

- 新增 `IGitService`
- 本地 / 远程链路打通
- 仓库检测、状态、diff、stage/unstage、discard、commit
- UI 右侧 Git pane

### Phase 2

- 支持按 hunk 操作
- 支持更精细的 repo/workspace 范围切换
- 支持动态刷新与文件变化订阅

## 风险与待讨论项

- workspace 打开子目录时，Git 默认展示范围是“当前子树”还是“整个仓库”
- remote 模式下 Git 用户身份是展示远端有效配置，还是同时展示本地与远端来源
- Web 端是否需要完整提交能力，还是先只读
- v1 是否允许直接提交，还是先只做查看和暂存

## TODO

- 会话级回滚能力的边界与交互，后续单独设计
- 是否需要“基于 Git 的撤销”能力，后续单独评估
- 如果未来引入 Git checkpoint，再补独立设计文档
- Git pane 中 `上一轮更改` 的数据复用方式，后续结合现有 task store 再细化

## 当前推荐结论

- 架构上新增独立 `GitService`
- 执行位置跟随 workspace 所在环境
- Git UI 优先挂在右侧共享 pane
- 先做 Git pane 的仓库级基础能力，再逐步扩展更细粒度 Git 功能

待同步变更：getBranchComparison 有 upstream 时使用共同基点，无 upstream 时使用 HEAD，未有首个提交时使用空树；统计和 branch 预览使用同一规则，包含暂存、未暂存和未跟踪文件，不包含忽略文件。无 upstream 不推断已提交内容是否已同步。
