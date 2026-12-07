# Coding Plan Webview Upgrade E2E Cases

本文记录 Coding Plan 升级入口迁到官网 embedded webview 后，桌面端需要覆盖的 E2E case。范围限定在 desktop local workspace，接口使用 WDIO case-local mock server，不访问真实 BigModel / Z.AI 套餐接口。

## 覆盖原则

- 每条 case 都必须有独立 setup、action、assert，不把“打开过 webview”视为购买完成覆盖。
- 打开升级页后断言 Windows/Linux 的最小化、最大化、关闭窗口按钮可见且命中区域不被覆盖；macOS 不显示这组自绘按钮。按钮命令与关闭网页的区别由 `overlayWindowControls.test.ts` 回归。
- 官网 webview 完成支付后，App 的业务语义是：先关闭升级 webview，再刷新当前 Coding Plan provider。
- Provider 刷新通过当前 ProviderSettingsService / Account 凭据边界，至少覆盖购买完成之后的 `subscription/list` 与企业套餐查询；不能把账号凭据写入 Personal Provider Config。
- 本组 case 不发送模型请求，不生成 DeepSeek provider replay fixture。
- CPUW-01 初始即有 Personal/Start 权益，须通过真实 Account 控制面解析：初始 customerInfo 提供组织/项目，受控 mock profile 保留查询 Start 的 JWT，不用旧 Personal apiKey 伪造账号连接。库存 loading/error 文案同时覆盖中英文启动语言。

## Accepted Cases

当前鉴权以 [PAT 规格](../model-provider-project-access-token.md) 为准：账号初始化查询/创建专用 Key ID 后签发 PAT，已删除 Copy Secret。CPUW-01 核对 PAT 请求和 Copy=0、入口完整库存与 WebView 同一 funnel、刷新/重载不重复上报；CPUW-01/03 还断言账号凭据不泄漏到 Personal Config。购买完成之前冻结 request ledger 位置，只检查其后的权益刷新，不能用启动请求冒充购买回调证据；有效 PAT 允许复用，不要求购买后重新签发。

本例 mock PAT 有效期为 10 分钟，购买后订阅查询沿用本例已签发的 PAT；企业目录继续使用当前 family 的 OAuth。两类请求分开核对，不输出凭据内容。

当前回归：2026-10-14 macOS Electron，`desktop-e2e-tests-only-20261014c` 中 CPUW-01/03 均通过（2 passed，0 failed）。证据为同名本地 artifact 目录的 `summary.json`；不代表全部桌面 E2E 或 Windows/Linux 已验证。

| Case    | 场景                                                                             | Setup                                                                                     | Action                                       | Assertions                                                                                       |
| ------- | -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| CPUW-01 | 官网 webview 通知 App 关闭升级弹窗并刷新当前 provider                            | 已登录 BigModel，当前连接为个人 Coding Plan；本地 mock 支持专用 Key ID/PAT 和购买完成信号 | 头像菜单打开升级 webview，触发购买完成       | webview 关闭；完成后查询订阅和企业套餐；初始化签发 PAT，Copy=0，Personal Config 无账号凭据       |
| CPUW-02 | 官网 webview 外链/加载异常不回退旧内置购买面板                                   | mock 官网页加载失败或接口返回系统繁忙                                                     | 打开升级入口                                 | App 展示 webview shell 或 load-failure fallback；不渲染旧 `CodingPlanPurchasePanel` 个人套餐按钮 |
| CPUW-03 | Z.ai 官网 webview 通知 App 关闭升级弹窗并刷新当前 provider 与 Team Plan products | 已登录 Z.ai，webview 注入该 family OAuth 与 JWT，不注入 BigModel 凭据                     | 头像菜单打开升级 webview，触发 Z.ai 购买完成 | webview 关闭；完成后以 Z.ai 凭据查询订阅和企业套餐；Personal Config 无账号凭据                   |
| CPUW-CN | 国内账号主 JWT 交接与导航时序 | 国内关联账号，只交接主 JWT | 清理旧凭据之后、注入新凭据之前执行真实 `history.replaceState`；再模拟账号代次变化 | 页内导航后仍完成当前 JWT 注入；账号代次改变后拒绝旧 JWT；不交接上游 OAuth 和关联 token |

2026-12-01 macOS 回归：CPUW-CN 的页内导航交错在修复前稳定失败，修复后 CPUW-01、CPUW-CN、CPUW-03 全部通过。证据：`packages/desktop/.e2e-artifacts/desktop-e2e-20261201092654598-p38457-cbb69f27112312c1`。另用真实 App 国内账号验证加油包商品与已购记录均加载成功，profile 和商品查询返回 200。本轮未运行 Windows/Linux 或真实支付。

## Pruned Cases

| Decision | Pruned combinations                 | Reason                                                                                                        | Representative coverage                                                                                                                   |
| -------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| CPUW-P01 | Z.AI PayPal / Stripe 真支付完成     | 需要真实第三方支付授权，不能在桌面 CI 中稳定执行；App 侧完成语义由 Z.ai mock webview completion 覆盖          | CPUW-03 覆盖 Z.ai bridge + App close/refresh；支付方式内部保留单元/组件测试                                                               |
| CPUW-P02 | Mobile `/remote` webview completion | 手机远控不创建独立官网购买 webview；当前升级 webview 是桌面 renderer 本地弹层                                 | CPUW-01 保持 desktop local scope；远端 Environment 的 Provider Runtime 独立拥有配置与 Registry，不由本用例验证跨 Environment Provisioning |
| CPUW-P03 | 企业 Team Plan webview 完整购买     | 当前官网完成信号到 App 的关闭/刷新语义与个人套餐相同；企业产品刷新只需断言 `refreshTeamPlanProducts` 单元覆盖 | `modelProviderCodingPlan.test.ts` 覆盖 Team products refresh；CPUW-01 覆盖真实 webview IPC                                                |

## Fixture Contract

- WDIO mock server 负责：
  - `/coding-plan`：模拟官网 embedded 页面。
  - `/api/v2/releases/latest`
  - `/api/v1/client/configs`
  - `/api/biz/customer/getCustomerInfo`
  - `/api/biz/v1/organization/:organizationId/projects/:projectId/api_keys`
  - `/api/biz/v1/organization/:organizationId/projects/:projectId/api_keys/:apiKeyId/access_tokens`
  - `/api/biz/subscription/list`
  - `/api/monitor/usage/quota/limit`
- mock server 提供 `/__e2e/coding-plan/requests` 供 spec 断言请求。
- `CPUW-01` / `CPUW-03` 使用 `fast-text` timing，不依赖真实流式模型请求。
- Coding Plan webview origin 是 Vite 构建期常量。定向运行和默认全量 glob 都必须在
  desktop build 前启动同一个 shard-owned mock origin；不能等到 worker `beforeSession`
  才注入 origin。
- 同一全量 shard 可能依次运行 sold-out、system-busy 和 refresh-provider。mock origin
  在 shard 生命周期内保持不变，每个 upgrade worker 在启动 Electron 前通过测试控制端点
  重置 `scenario`、购买状态与 request ledger；其它 worker 不得关闭 launcher-owned server。

## 加油包增量验收

- CTP-CREDITS-ROLLOUT：BigModel 开启时，设置页显示卡片。切到仅海外开启后，点击原购买入口会刷新配置并阻止打开 WebView。对话保留额度提示，隐藏购买和记录按钮。重新开启后可从对话打开购买页，再次关闭开关时保留已打开的页面。
- CTP-CREDITS-ROLLOUT 文案：关掉开关后，10% 横幅仅显示套餐额度。重新开启后显示正常加油包说明，余额接口失败且只有额度快照时显示中性的额度耗尽提示。开关关闭或开启但余额接口失败时，个人模型请求返回 `1308` 或 `1310`，横幅均显示平台提供的重置时间。
- CTP-CREDITS-ROLLOUT 并发：个人套餐已有 10% 提醒且加油包开启。模型请求返回并发错误后，出现模型错误横幅，关闭错误后也不出现加油包提示。
- CTP-CREDITS-ELIGIBILITY：模拟月限额用完、无购买资格、商品为空、版本不支持、商品接口失败。两处都显示对应原因并保留已购记录，设置页禁用购买并保留可用余额，对话不显示购买。刷新后资格恢复时可再次购买。
- CTP-CREDITS-CONVERSATION（已通过）：个人 10% 提醒 → 打开购买 → 完成通知保留 WebView → 返回原对话 → 耗尽有包自动使用提示 → 历史入口 → 关闭提醒。提醒不自动发送消息。
- CTP-CREDITS / CTP-CREDITS-CONVERSATION 铺满窗口：设置页和对话横幅打开购买、已购记录时，`coding-plan-upgrade-surface` 都与窗口同大。横幅在输入区的 transform 层里，弹层未挂到 body 时只铺满输入区。
- CTP-CREDITS-CONVERSATION 关闭按钮：在 1440、780 与最小窗口宽度 480 下，横幅关闭按钮中心点的最上层元素是按钮本身。
- 加油包取消通过 Close 频道返回；订阅 PurchaseComplete 仍关闭并刷新。可信 origin 与当前 provider 双重约束完成通知。

2026-12-01 补齐复验：CTP-CREDITS / CTP-CREDITS-CONVERSATION 2 项通过（`desktop-e2e-20261201-102035-770`），最终排版复验 1 项通过（`desktop-e2e-20261201-102305-176`）；CPUW-01/CN/03 在独立购买夹具中 3 项通过（`desktop-e2e-20261201-102200-532`）。以上 artifact 均位于 `packages/desktop/.e2e-artifacts/`。

2026-12-02 macOS 开关回归通过 3 项。证据见 `packages/desktop/.e2e-artifacts/desktop-e2e-20261202-090816-222/summary.json`。

2026-12-02 CR-01 文案复验通过 3 项。修复前的错误文案见 `desktop-e2e-20261202-092552-134`。修复后的剩余额度、余额失败和两条平台限额响应见 `desktop-e2e-20261202-092909-340`。

2026-12-02 并发修复后，加油包桌面回归 3 项通过。个人套餐的 `3009` 错误、关闭操作与入口显隐证据见 `desktop-e2e-20261202-094056-736`。

2026-12-02 余额失败与模型限额组合复验通过 3 项。`desktop-e2e-20261202-100635-003` 复现了开启开关时丢失 `1308` 重置提示。`desktop-e2e-20261202-100824-036` 验证开关开启且余额失败时，`1308` 和 `1310` 都显示平台的重置信息。

2026-12-02 购买资格收口后，加油包 macOS 桌面回归 4 项通过。五种购买限制、余额与历史入口独立可用、资格恢复的证据见 `desktop-e2e-20261202-104310-554`。

2026-12-07 修复横幅弹层定位：修复前 CTP-CREDITS-CONVERSATION 在「加油包页没有铺满窗口」处失败，CTP-CREDITS 通过（`desktop-e2e-20261207065133369-p12403-050b8f4bf973fc07`）；修复后 `coding-plan-entitlement-presentation.test.ts` 14 项通过（`desktop-e2e-20261207071310816-p26121-b361baffd33d27cd`），CPUW-01/CN/03 3 项通过（`desktop-e2e-20261207070852244-p24507-f8355a425200eade`）。仅 macOS。
