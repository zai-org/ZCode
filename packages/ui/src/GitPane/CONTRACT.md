# git-review-ui

Review 面板（`GitPane`）分支来源的提示组件与纯函数。目录里已有的 `helpers.ts`、`fileChangeFindSearch.ts` 也归属本模块。规格见 [Git 架构设计](../../../../docs/git/architecture.md)「全部分支更改」。

不变量：

- 唯一数据源是 `gitService.refresh` 的同一份快照：`branchComparison.truncation` 与 `branchComparisonError`。本模块不发起 Git 请求，不解析错误字符串，错误类型由服务按 Git 退出码给出。
- 分支对比的错误只影响分支来源；未暂存、已暂存不读这里的状态。
- 截断时不把部分行数当总数：总数只用服务给出的 `truncation.total`，为 `null` 时不显示总数。
- `?` 说明浮层沿用设置页 `ModelConfigHelp` 的交互：鼠标移入、键盘聚焦、触屏点击都能打开；内容走 i18n，颜色只用语义 token。
