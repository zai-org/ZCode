# Coding Plan 加油包首期实现计划

> 按用户指令在当前任务执行，复用已确认原型；不另建任务。

**Goal:** 在个人套餐详情提供真实加油包余额、规则提示、购买与记录入口。

**Architecture:** 复用 UsageStats 服务和账号材料解析；余额与购买资格独立校验，前端只保留内存状态。桌面 UI 只显示卡片并打开既有内嵌官网，官网提供选包、报价确认、支付与记录查询；不在桌面重复接入支付，不改 Agent 协议或持久格式。

**Tech Stack:** TypeScript、React、Zod、现有 ApiClient、Radix Popover、桌面 WDIO E2E。

## 1. 先建立验收场景

- 修改 `packages/desktop/test/e2e/fixtures/entitlement-presentation.ts`：提供无包、未使用、微量使用、已使用、失败、限额响应。
- 修改 `packages/desktop/test/e2e/settings/providers/coding-plan-entitlement-presentation.test.ts`：验证 0/1/32% 已使用、信息提示、空态、错误态、资格和业务 token。
- 新增断言先运行，确认当前实现不具备卡片。

## 2. 接入只读数据

- 修改 `packages/shared/src/usage-stats.ts`：定义请求和返回契约，不放入 entitlement 持久快照。
- 修改 `packages/services/src/usage-stats/usageStats.ts`、`usageStatsService.ts`、`providers/bigmodelUsageQuotaProvider.ts`：新增只读方法，业务域与鉴权按 family 解析。
- 并行读取两个接口；未知响应、业务失败分别标记；账号变化直接拒绝旧结果。

## 3. 落地卡片

- 修改 `packages/ui/src/hooks/useUsageEntitlement.ts`：增加同域的内存查询 hook，响应必须匹配当前 service、账号和请求代次。
- 修改 `packages/ui/src/settings/model-provider-section/StatusCards.tsx`：复用现有卡片、按钮、Popover；仅个人套餐呈现，保留到期历史入口。
- 修改中英文语言包，其他语言沿用既有英文兜底；不写死海外价格/有效期。

## 4. 验证与交付

- 运行定向桌面 E2E 与受影响类型检查、Lint、格式、架构检查。
- 核对浅色、深色、窄窗和英文长文案；未运行平台和真实支付单列。
- 必要验证通过后，本地 Conventional Commit；不 push 或创建 MR。


## 5. 官网复用（用户已纠正实现边界）

- 撤销桌面原生收银台，桌面入口仅扩展既有 WebView 的地址和 tab。
- 设置页卡片与对话额度横幅打开的是同一个 WebView 页面；页面挂到 `document.body`，每个入口都铺满窗口，不受入口所在容器的 transform 影响。
- 在独立官网 worktree 中补加油包页面和业务接口，复用已有支付控件、账单、PayPal pending 与回跳。
- 验证桌面入口与官网行为分层执行；不通过原生模拟收银台替代官网验收。
