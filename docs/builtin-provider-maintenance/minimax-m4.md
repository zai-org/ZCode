# MiniMax M4 热更新与 MiniMax 默认启用收口

2026-12-04 经维护者确认实施，正式与测试配置为 revision 52。MiniMax 于 2026-12-03 发布 M4。本次让所有已支持 M4 的现有入口内置该型号（含按聚合入口处理的 TokenHub 中国站），并把 MiniMax 的默认启用收口为 M4 与 M3.1 Flash。只改配置、测试和本目录文档，复用现有协议，不新增模板或 Adapter。

## 编号与交付

revision 52 需要动态下发给现有客户端，因此只能基于线上 revision 50，不能包含 Google 协议模板。50 及以前的客户端只接受 `anthropic-messages`、`openai-chat-completions`、`openai-responses` 三种 `api.type`（`packages/provider/src/config/provider-data-schema.ts`）；整份配置含 Google 的新类型时解码失败，客户端保留旧配置，M4 永远到不了旧用户。

```
50（线上）
 ├─ 52 = 50 + 本次 MiniMax 改动      ← 动态下发
 └─ 51（staging，Google，未发版）
      └─ 53 = 52 + Google             ← 随客户端发版
```

52 在以 50 的提交为起点的分支上生成；该分支随后合入 staging，Google 改为 53。带 51 的客户端没有发版，所以 51 不对应任何已投放内容。

## 支持 M4 的入口（2026-12-04 核对，目录与文档结合）

| 入口                                        | 结论                               | 依据                                                                                                                                                                                                                                                                               |
| ------------------------------------------- | ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `minimax` 按量 API                          | 加入 `MiniMax-M4`                  | [文本生成指南](https://platform.minimax.cn/docs/guides/text-generation.md)：M4 已在 MiniMax API、M Plan 和 MiniMax Code 上线                                                                                                                                                       |
| `minimax-m-plan-cn`                         | 加入 `MiniMax-M4`                  | [M Plan](https://platform.minimax.cn/docs/m-plan/intro) 可用模型表：Go、Explore、Build、Scale 四档均含 M4                                                                                                                                                                          |
| `openrouter`                                | 加入 `minimax/minimax-m4`          | [模型目录](https://openrouter.ai/api/v1/models)、[端点目录](https://openrouter.ai/api/v1/models/minimax/minimax-m4/endpoints)：只有 MiniMax 一个路由                                                                                                                               |
| `opencode-go-messages`                      | 加入 `minimax-m4`                  | [Go 目录](https://opencode.ai/zen/go/v1/models)：M4 同时列 Chat 与 Messages                                                                                                                                                                                                        |
| `opencode-zen-*`                            | 不加                               | [Zen 目录](https://opencode.ai/zen/v1/models)与[文档](https://opencode.ai/docs/zen/)均未列 M4                                                                                                                                                                                      |
| `siliconflow-cn`                            | 不加                               | [模型广场](https://siliconflow.cn/models)与[更新日志](https://docs.siliconflow.cn/cn/release-notes/overview)（至 11-30）均无 M4                                                                                                                                                    |
| 火山方舟按量 API / Coding Plan / Agent Plan | 不加                               | [模型列表](https://docs.volcengine.com/docs/82379/1330310?lang=zh)、[Coding Plan](https://docs.volcengine.com/docs/ark/coding-plan-personal-model-release?lang=zh)、[Agent Plan](https://docs.volcengine.com/docs/ark/agent-plan-personal-model-release?lang=zh) 模型更新页均无 M4 |
| 百炼按量 API / Coding Plan / Token Plan     | 不加                               | [模型列表](https://help.aliyun.com/zh/model-studio/models)、[Coding Plan](https://help.aliyun.com/zh/model-studio/coding-plan)、[新发布模型](https://help.aliyun.com/zh/model-studio/newly-released-models) 均无 M4；Token Plan 文档不列模型                                       |
| `tencent-tokenhub-intl`                     | 不加 M4；加入 M3.1 Flash           | [国际站模型列表](https://www.tencentcloud.com/document/product/1300/78934)无 M4。TokenHub 按聚合入口处理，见[TokenHub 规格](./tokenhub-aggregator.md)                                                                                                                              |
| `tencent-tokenhub-cn`                       | 加入 `minimax-m4`（及 M3.1 Flash） | [模型列表](https://cloud.tencent.com/document/product/1823/130051)列 `minimax-m4`。维护者确认 TokenHub 是聚合入口，同批加入各家第三方主力型号；Chat 需带 `reasoning_split: true`，见[TokenHub 规格](./tokenhub-aggregator.md)                                                      |

## 配置合同

| 模板                        | 型号               | 上下文    | 输出上限 | 输入             | 思考档位与映射                                                               |
| --------------------------- | ------------------ | --------- | -------- | ---------------- | ---------------------------------------------------------------------------- |
| minimax / minimax-m-plan-cn | MiniMax-M4         | 1,000,000 | 262,144  | 文本、图片、视频 | low/medium/high/xhigh/max；`thinking.type=adaptive` + `output_config.effort` |
| openrouter                  | minimax/minimax-m4 | 1,000,000 | 262,144  | 文本、图片、视频 | 同五档；只发 `output_config.effort`                                          |
| opencode-go-messages        | minimax-m4         | 1,000,000 | 262,144  | 文本、图片       | 同五档；同原厂映射                                                           |
| opencode-go-messages        | minimax-m3.1-flash | 1,000,000 | 524,288  | 文本、图片、视频 | 同五档；同原厂映射                                                           |

- **思考不可关闭：** 官方 [Anthropic 兼容说明](https://platform.minimax.cn/docs/api-reference/text-anthropic-api)规定 M4 的 `thinking.type=disabled` 返回 400，`thinking.type` 只接受 `adaptive`，默认档位 max。修改前手动添加的 M4 走通用规则，得到 `disabled/enabled` 两档，选 disabled 会被拒绝，这是需要热更新的直接原因。
- **输出上限：** 官方 [Messages API](https://platform.minimax.cn/docs/api-reference/text-chat-anthropic)写明 M4 推荐 131,072、上限 262,144。OpenRouter 目录写 524,288，但它唯一的路由就是 MiniMax 自己，所以按原厂上限取 262,144。Go 目录同为 262,144。
- **输入：** 原厂文档写明原生支持文本、图片、视频；Go 目录的 M4 只列文本和图片，Go 入口不声明视频。都不声明 PDF、音频和原生搜索。
- **结构化输出：** OpenRouter 目录列 `response_format`，声明支持；原厂文档未写，Go Messages 沿用该站点现有策略，均不声明。
- **工具：** 都支持；官方 `tool_choice` 只接受 `auto`。
- 精确 templateId/modelId 规则覆盖宽规则，不新增共享家族规则。Go 的两个新成员使用模板精确规则，不新增站点规则。

## Go 的 MiniMax 统一到 Messages 模板

每个模板只有一种协议，Go 因此拆成 Chat、Messages、Responses 三个模板（[范围原则](./scope.md)）。此前 MiniMax 跟随 Go 当时推荐的协议分开：M3、M2.7、M2.5 在 Messages，M3.1 Flash 在 Chat。维护者确认 MiniMax 统一放在 `opencode-go-messages`：

- 新增 `minimax-m4` 与 `minimax-m3.1-flash`，放在该模板开头并默认启用。
- `opencode-go-chat` 的 `minimax-m3.1-flash` 保留成员与原参数，只改为默认关闭，避免用户已有的选择和个人配置失去对应成员。
- 依据是 [Go 文档](https://opencode.ai/docs/go/)“每个文本模型也能走其他 API”。M3.1 Flash 走 Go Messages 未经实测；Go 端点保持模板现有地址，不随文档换到 inference 路径。

## 默认启用收口

维护者确认 M4 明显强于其他 MiniMax 型号，各入口默认只启用 M4 与 M3.1 Flash：

| 入口                  | 默认启用                                       | 本次改为默认关闭                    |
| --------------------- | ---------------------------------------------- | ----------------------------------- |
| minimax               | MiniMax-M4、MiniMax-M3.1-Flash                 | MiniMax-M3                          |
| minimax-m-plan-cn     | MiniMax-M4、MiniMax-M3.1-Flash                 | 无（Preview 原已关闭）              |
| openrouter            | minimax/minimax-m4、minimax/minimax-m3.1-flash | minimax/minimax-m3                  |
| opencode-go-messages  | minimax-m4、minimax-m3.1-flash                 | minimax-m3                          |
| opencode-go-chat      | 无 MiniMax                                     | minimax-m3.1-flash（迁往 Messages） |
| opencode-zen-chat     | minimax-m3（不变）                             | 无                                  |
| tencent-tokenhub-cn   | minimax-m4、minimax-m3.1-flash（新增）         | 无                                  |
| tencent-tokenhub-intl | minimax-m3.1-flash（新增）                     | 无                                  |

Zen 没有 M4 与 M3.1 Flash，维护者确认暂不改动。默认关闭只改内置默认值：成员保留；用户显式启用过的仍按个人配置生效；正在执行的 Model 不原地切换。没有个人配置的用户在列表中不再默认看到 M3。官方未宣布 M3、M3.1 Flash 下线。

## 验证与交付

先在 revision 50 上写测试并确认失败，再改配置。测试 `scripts/test/builtin-provider-minimax-m4-config.test.mjs` 按[验证规范](./validation.md#仓库检查入口)只写不变量：任何入口的 M4 都是 1M 上下文、262,144 输出、五档且无 `disabled`；启用 M4 或 M3.1 Flash 的入口，其他 MiniMax 默认关闭；Go 的 MiniMax 在 Messages 模板。本次相对 50 只改了哪些成员，用解析器全量比对写进 MR，不入测试。

本次没有真实 Key 推理，也没有 UI E2E。待验证：四个入口的流式、两轮工具回传、五档思考、图片/视频与输出上限；Go Messages 下 M3.1 Flash 的实际可用性。

动态交付：上传新的版本化 URL，下载比对 hash 后切正式控制面指针，不覆盖 50 的 URL。回滚以更高 revision 恢复旧内容；只把指针改回 50 不能让已采用 52 的客户端降级。
