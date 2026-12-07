# Gemini 4 与 Google 原生协议

Status: `ready-for-agent`（配置与协议实现）；真实 API 验证分入口单列，见下文。

日期：2026-12-01。协议、Adapter 与签名链路见
[Google Gemini 协议接入](../../apps/zcode-cli/docs/design/v2/model/google-gemini-protocols.md)。

## 范围决定

2026-12-01 维护者确认以下决定。它们修改了[范围与原则](./scope.md)中“Google 原生协议暂缓”的结论：

1. 解除 Google 原生协议的暂缓，新增 `google-interactions` 与 `google-generative-ai` 两个 `api.type`，并新增
   `@ai-sdk/google` 依赖和 OpenCode Go 新路径的会话 Header 接线。Vertex 与云凭据继续暂缓。
2. 官方只建**一个** `google` 模板，使用 Google 推荐的 Interactions。OpenCode Go / Zen 只提供 generateContent
   入口，各建一个 Google 协议模板。
3. 内置模型只放 Gemini 4（元素周期表命名）。Gemini 3.x 与 2.5 不内置；Gemini 2.5 Pro / Flash 自 2026-12-01 起
   已由 Google 路由到其他模型。
4. OpenRouter 不提供 Google 原生协议，在已有 `openrouter` 模板（`anthropic-messages`）中新增 Gemini 4 成员。
5. 缺 Key 的入口记为“真实 API 未执行”，不阻塞配置提交，也不要求默认关闭。
6. OpenCode 服务端偶发的无响应体 400 不做客户端处理。

## 模板

| templateId            | 名称（zh-CN / en-US）         | `api.type`             | `baseUrl`                                          | 位置                       |
| --------------------- | ----------------------------- | ---------------------- | -------------------------------------------------- | -------------------------- |
| `google`              | Google Gemini / Google Gemini | `google-interactions`  | `https://generativelanguage.googleapis.com/v1beta` | 海外原厂区末尾，`xai` 之后 |
| `opencode-go-google`  | OpenCode Go (Google) / 同     | `google-generative-ai` | `https://opencode.ai/inference/go/google/v1beta`   | `opencode-go-chat` 之后    |
| `opencode-zen-google` | OpenCode Zen (Google) / 同    | `google-generative-ai` | `https://opencode.ai/inference/google/v1beta`      | `opencode-zen-chat` 之后   |

- Access 均为 `api-key`。`apiKeyManagementUrl`：`google` 用 `https://aistudio.google.com/apikey`；OpenCode 两个模板
  与现有 OpenCode 模板一致（`https://opencode.ai/auth`）。
- Logo：`google` 模板使用新增的内置 logo key `google`，素材为 Google 已认证 GitHub 组织头像（80x80，深浅主题共用），
  来源登记在 `model-provider-logo-sources.json`。OpenCode 模板沿用 `opencode`。
- 排序规则补充：同产品、同地区有多个协议时，顺序为 Responses → Messages → Chat → Google。Google 协议是新增
  协议，放在同产品末尾，不移动已有模板。
- 现有 OpenCode 模板仍使用 `/zen/go/v1`、`/zen/v1`，本次不修改。新模板使用官方文档中的 `/inference/...` 地址。

## 模型成员与默认启停

| 模板                  | 成员（顺序即 `builtinModelIds`）                                                                           | 默认启用                 |
| --------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------ |
| `google`              | `gemini-4-carbon`、`gemini-4-neon`、`gemini-4-hydrogen`、`gemini-4-argon`                                  | 全部启用                 |
| `opencode-go-google`  | `gemini-4-argon`                                                                                           | 启用                     |
| `opencode-zen-google` | `gemini-4-carbon`、`gemini-4-neon`、`gemini-4-hydrogen`、`gemini-4-argon`                                  | 全部启用                 |
| `openrouter`（已有）  | 新增 `google/gemini-4-carbon`、`google/gemini-4-neon`、`google/gemini-4-hydrogen`、`google/gemini-4-argon` | 新成员启用；已有成员不变 |

- Go 套餐页目前只列出 Argon；Hydrogen 已确认不在 Go 套餐内。Go 目录中的 `gemini-4-argon-contributor` 带产品后缀，
  使用条件未查清，不加入。
- OpenRouter 的 ID 取自其 `/google` 目录页。模型列表接口返回的 ID 形态异常（带 `anthropic/` 前缀和 `[1m]` 后缀），
  需要用真实 Key 核对后再确认；核对前按目录页 ID 配置。

## 模型规则

Gemini 4 家族的公共事实（具体 `modelMatch` 规则，不写宽规则命中其他家族）：

| 字段                            | 值                                                                                         | 依据                                                     |
| ------------------------------- | ------------------------------------------------------------------------------------------ | -------------------------------------------------------- |
| `contextWindow`                 | 1,048,576（输入输出合计）                                                                  | 官方模型指南                                             |
| `inputFormat`                   | 文字、图片、PDF、视频、音频均为 `true`                                                     | Gemini API 模型目录                                      |
| `supportsToolCall`              | `true`                                                                                     | 官方；Argon 已实测并行工具调用                           |
| `supportsJsonSchemaOutput`      | `true`                                                                                     | 两个协议均支持响应 Schema                                |
| `supportsMidConversationSystem` | `false`                                                                                    | Gemini 只有开头的 system instruction                     |
| `supportsNativeWebSearch`       | `false`                                                                                    | 本次不接 Google Search                                   |
| `requiresMfjsToolSchema`        | `false`                                                                                    | SDK 负责 Schema 转换                                     |
| `maxOutputTokens.max`           | 65,536                                                                                     | 流式上限；Carbon / Argon 非流式为 32,768，见协议 spec §9 |
| `reasoningLevel.values`         | Carbon / Argon：`low`、`medium`、`high`；Neon / Hydrogen：`low`、`medium`、`high`、`xhigh` | 官方 thinking 文档；不支持 `minimal`，不能关闭           |

API 特化：

| `apiTypeMatch`         | `reasoningLevel.map`                                                                      | `maxOutputTokens.map`                                           |
| ---------------------- | ----------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `google-interactions`  | `{"generation_config": {"thinking_level": reasoningLevel, "thinking_summaries": "auto"}}` | `{"generation_config": {"max_output_tokens": maxOutputTokens}}` |
| `google-generative-ai` | `{"generationConfig": {"thinkingConfig": {"thinkingLevel": reasoningLevel}}}`             | `{"generationConfig": {"maxOutputTokens": maxOutputTokens}}`    |

- 两个 `api.type` 还需要 `modelMatch: ".*"` 的通用 API 规则，保证自定义 Provider 的任意模型都有完整的执行配置。
- OpenRouter：增加 `baseUrlMatch` 为 OpenRouter、`apiTypeMatch: "anthropic-messages"` 的站点规则，
  `reasoningLevel.map` 为 `{"output_config": {"effort": reasoningLevel}}`，与该站点其他非 Anthropic 模型一致。
  OpenRouter 文档说明 Gemini 4 Argon 的 effort 只接受 `low` / `medium` / `high` 且不能关闭思考；签名经
  `redacted_thinking` 块传递。两点均未实测。
- 新增规则只匹配 Gemini 4 型号或新增的 `api.type`，不改变任何已有成员的解析结果。实现时对已有全部成员做解析前后对比。

## 验证状态

| 入口 × 协议                             | 状态                                                                                                 |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `opencode-go-google` × `gemini-4-argon` | 部分实测（2026-12-01）：基础流、并行工具调用、签名回放、`low` 档通过；其余档位、输出上限、媒体未执行 |
| `opencode-zen-google` × 4 个模型        | 真实 API 未执行（缺 Zen Key）                                                                        |
| `google` × 4 个模型（Interactions）     | 真实 API 未执行（缺 Google AI Studio Key）                                                           |
| `openrouter` × 4 个 Gemini 4 成员       | 真实 API 未执行（缺 OpenRouter Key）                                                                 |

客户端链路另由桌面 E2E P0-21 / P0-22 用本地 replay 验证（2026-12-01 通过，见
[用例文档](../testing/desktop-local-model-provider-p0-e2e-cases.md)）；它只证明客户端请求与签名回放正确，不代表任一真实入口可用。

取得 Key 后按[验证规范](./validation.md#真实请求最小矩阵)执行。Gemini 的重点场景：两轮工具回传（签名）、每个
思考档位的最终 Body、Interactions 的 `store: false` 与思考摘要、OpenRouter 的 `redacted_thinking` 回放。

## 配置交付

- 正式 JSON 单源修改，`pnpm provider:config:sync-test` 派生测试配置；revision 52 → 53。原计划 47 → 48，但 48、49 已被 GLM-5.4、50 已被 GLM-5.3 上下文的线上发布占用（见 [GLM-5.4 规格](./glm-5-4.md)、[配置规范](./configuration.md#家族通用规则跟随最新主力版本)），2026-12-02 合入 staging 的 50 后编为 51；2026-12-04 MiniMax M4 与 TokenHub 第三方型号的热更新需要动态下发给旧客户端，以 52 先发（见 [M4 规格](./minimax-m4.md)），Google 合入 52 后顺延为 53。51 未投放。Google 增量本身不变。
- 本项只新增模板、成员和仅作用于新身份的规则，属于[授权边界](./scope.md#新增与既有变更的授权边界)中的新增项。
  `scripts/test/builtin-provider-gemini4-config.test.mjs` 验证新增内容；“已有成员解析结果不变”属于一次性范围检查，
  每次合并时用解析器全量比对确认并写进 MR（2026-12-04 合入 52 时：390 个入口 × 型号中只有 Google 的 13 个变化），不入永久测试。
- 旧客户端不认识新的 `api.type`，2026-12-01 确认这份配置**只随版本交付**，不做动态下发。
