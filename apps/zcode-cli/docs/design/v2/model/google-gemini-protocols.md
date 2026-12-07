# Google Gemini 协议接入（generateContent / Interactions）

状态：L1 Implemented（桌面 E2E P0-21 / P0-22 已转正）。日期：2026-12-01。基线：`eadc5c44f1`。

维护侧的模板、模型和验证状态见
[Gemini 4 维护规格](../../../../../../docs/builtin-provider-maintenance/gemini-4.md)。本文只规定协议、Adapter
与签名链路。

## 1. 目标与非目标

目标：

- 新增两个 `api.type`：`google-generative-ai`（generateContent）与 `google-interactions`（Interactions）。
- 两个协议都能完成流式对话、工具循环、思考档位与输出上限。
- Gemini 返回的签名（thought signature）在会话中完整保存，并在后续请求中原样回传。
- **已有三种协议的请求和存储结果保持不变**（见第 7 节）。

非目标：

- Vertex AI / Gemini Enterprise Agent Platform（云凭据、OAuth 刷新），继续暂缓。
- Interactions 的服务端状态（`previous_interaction_id`、`store: true`）、后台执行、Deep Research 等 Agent。
- Google Search grounding、文件上传 API、图像或音频输出。
- AI SDK 大版本升级，或修改已有 provider 包及其补丁。
- OpenCode 空响应体 400 的客户端兜底（2026-12-01 确认不处理，见第 6 节）。

## 2. 协议与 SDK 装配

```text
api.type                  AI SDK 入口                           请求路径
──────────────────────    ───────────────────────────────       ─────────────────────────────────────────
google-generative-ai  ──▶ createGoogleGenerativeAI(...)(id)  ──▶ {baseURL}/models/{id}:streamGenerateContent?alt=sse
google-interactions   ──▶ createGoogleGenerativeAI(...)        ──▶ {baseURL}/interactions
                            .interactions(id)
```

- 依赖：`@ai-sdk/google` 精确固定为 `3.0.152`（npm `ai-v6` 线最新）。不能使用 4.x，因为 4.x 属于 `ai@7` 的
  Provider V4 规范。选择 3.0.152 而不是依赖完全对齐的 3.0.70，是因为后者缺少以下修复：`functionCall.id`
  （3.0.74）、流式工具参数（3.0.76）、缺签名时的兜底（3.0.80）、JSON Schema 转换（3.0.116 / 3.0.138 / 3.0.148）。
  新增依赖只允许引入新的 `provider` / `provider-utils` 副本，不改变 `ai`、`@ai-sdk/anthropic`、
  `@ai-sdk/openai`、`@ai-sdk/openai-compatible` 的解析版本，也不改动 `patches/`。
- `toAiSdkProviderConfig()` 把两个 `api.type` 都映射为 `kind: "google"`，并用 `providerOptions.apiFormat`
  区分协议。`createFactory()` 新增 `google` 分支，复用现有 fetch 链（option map、业务错误识别、请求安全、
  endpoint routing、代理与证书）。不新增兼容 fetch。
- 鉴权使用 SDK 默认的 `x-goog-api-key`。2026-12-01 实测，OpenCode Go 同时接受 `x-goog-api-key` 和
  `Authorization: Bearer`。
- SDK 在缺少 `apiKey` 时会读取 `GOOGLE_GENERATIVE_AI_API_KEY`。这和 anthropic、openai 包的现有行为一致，
  本次不另做处理。
- **Interactions 强制无状态**：Adapter 在 `withOpenAiResponsesReplayOptions()` 的同一位置，为
  `google-interactions` 写入 `providerOptions.google.store = false`，且从不传 `previousInteractionId`。
  原因：SDK 默认不传 `store`，服务端按 `store=true` 保存对话（付费账号 55 天、免费账号 1 天）；ZCode 自己持有
  完整历史，不能把会话内容留在第三方服务端。该值属于协议不变量，不进入模型配置。

`providerKind` 联合类型新增 `"google"`。每个按 `providerKind` 或 `apiFormat` 分支的位置都要逐一核对
默认分支，确保已有三个 kind 的走向不变：`transform.ts`、`tool-transform.ts`、
`anthropic-reasoning-metadata.ts`、`tool-result-media-projection.ts`、`tool-search.ts`、
`provider-finish-business-error.ts`、`failure-classifier.ts`、`runner-options.ts`。
`tool-transform.ts` 的原生 WebSearch 对 `google` 保持抛出“不支持”，本次不声明 `supportsNativeWebSearch`。

## 3. 请求参数（Option Map）

两个协议的参数位置不同，各自写 API 特化规则。Map 规则沿用
[Model Option Map](../../../../../../docs/working-memory/provider-refactor/design/model/model-option-map.md)：
在 SDK 生成请求体之后，以 JSON Merge Patch 修改原始请求体。

| 选项              | generateContent                                   | Interactions                                    |
| ----------------- | ------------------------------------------------- | ----------------------------------------------- |
| `reasoningLevel`  | `generationConfig.thinkingConfig.thinkingLevel`   | `generation_config.thinking_level`，并写入 `generation_config.thinking_summaries: "auto"` |
| `maxOutputTokens` | `generationConfig.maxOutputTokens`                | `generation_config.max_output_tokens`           |

- 档位值原样写入（小写）。2026-12-01 已实测 generateContent 接受 `"low"`；其他档位和大小写由第 7 节的真实验证覆盖。
- Gemini 4 不支持 `minimal`，也不能关闭思考；`values` 中不出现 `none` / `disabled`。
- 不写 `thinkingBudget`。官方说明：Gemini 4 上 `thinkingBudget` 已弃用，与 `thinkingLevel` 同时出现会返回 400。
- 两个 `api.type` 都要有 `modelMatch: ".*"` 的通用 API 规则，提供完整的保守 `reasoningLevel.map` 与
  `maxOutputTokens.map`。这样，自定义 Provider 选择这两个协议后，任何模型都能得到完整的执行配置。

## 4. 签名链路

### 4.1 Gemini 的签名规则

| 协议            | 签名位置                                                                 | 缺失时的后果                                                                 |
| --------------- | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| generateContent | `functionCall` part（并行调用时只有第一个）与文字 part，字段 `thoughtSignature` | 当前轮的 `functionCall` 缺签名返回 400：`Function call is missing a thought_signature in functionCall parts`。历史轮缺签名会降低质量 |
| Interactions    | thought step 的 `signature`；官方文档说普通 function call 不带签名，但 AI SDK 也会读写 function_call step 的 `signature` | 官方要求无状态模式下原样回传所有 thought 块                                   |

AI SDK 的位置：

- generateContent：响应侧放在 tool-call / reasoning part 的 `providerMetadata.google.thoughtSignature`。文字签名在
  非流式结果中挂在 text part 上；**流式时挂在 `text-start` / `text-delta` 上（包括空文字 delta），`text-end` 不带**。
  请求侧从对应 part 的 `providerOptions.google.thoughtSignature` 读取。
- Interactions：响应侧放在 reasoning part 的 `providerMetadata.google.signature`；请求侧从
  `providerOptions.google.signature` 读取。

### 4.2 现状与缺口

```text
               AI SDK 流事件             模型层事件                 存储 Part                 下一轮请求
推理（已通）    reasoning-*          ──▶  reasoning_*        ──▶   ReasoningPart     ──▶   reasoning part
               providerMetadata          providerMetadata ✅      .metadata ✅              providerOptions ✅
文字（缺）      text-end             ──▶  text_end           ──▶   TextPart          ──▶   text part
               providerMetadata          ❌ 未带                  .metadata（字段已有）     ❌
工具调用（缺）  tool-call            ──▶  tool_call          ──▶   ToolPart          ──▶   tool-call part
               providerMetadata          ❌ ModelToolCall 无字段  .metadata（字段已有）     ❌
```

证据：`runner-normalization.ts` 的 `text-end` 与 `tool-call` 分支只取文本、id、name、input；
`contracts/src/model/index.ts` 的 `ModelToolCall` 没有 `providerMetadata`。Interactions 只依赖推理链路，
推理链路已经打通；generateContent 必须补上文字和工具调用两条链路。

### 4.3 补全后的链路

```text
① AI SDK part.providerMetadata.google
        │  extractGoogleProviderReplay()：只取 thoughtSignature / signature 两个字段
        ▼
② providerReplay（新增可选字段）
   ModelToolCall.providerReplay；text_start / text_delta / text_end.providerReplay；
   ModelTextContentBlock.providerReplay
        │
        ▼
③ ToolPart.metadata.providerReplay / TextPart.metadata.providerReplay
   （键 PROVIDER_REPLAY_PART_METADATA_KEY；tool part 的 pending / running ×2 / final 四个写入点都带）
        │  持久化、冷恢复、compact、fork 原样保留；公共协议 message-mapper 过滤掉
        ▼
④ runner 历史投影：目标是 Google 协议时，normalizeGoogleReplayHistory() 删除不兼容模型的签名
        │
        ▼
⑤ transform：仅 providerKind === "google" 时写回 part.providerOptions = providerReplay
```

规则：

1. **只搬运 Google 签名。** 第 ① 步只取 `providerMetadata.google` 中的 `thoughtSignature` / `signature`，其他
   命名空间（例如 OpenAI 的 `itemId`）和 Google 的其他字段一律不进入 ②。这是为了不改变 Responses 等已有协议的
   回放请求。没有签名时不写字段，已有协议的事件、存储内容与基线完全相同。
2. **独立的存储键。** `ToolPart.metadata` / `TextPart.metadata` 已有其他用途，签名只写在
   `metadata.providerReplay`，不与其他键混用。不改数据库结构，不需要 migration。tool part 每次保存整体替换，
   所以每个写入点都必须带上。
3. **只回放给兼容的目标。** 目标是 Google 协议时，源消息的 `providerId` / `modelId` 必须与目标模型通过
   `removeCrossModelReasoning()` 使用的同一兼容判断，否则删除文字、工具调用和推理块上的 Google 签名，内容保留。
   不改写 canonical 历史。
4. **其他目标协议不经过 Google 清理。** 目标是 Anthropic / OpenAI 时，transform 不写 `providerReplay`；推理块
   `providerOptions` 中的 `google` 命名空间由对应 SDK 忽略。因此不修改 `isSignedOrRedactedReasoning()`，Anthropic
   路径的行为保持不变。
5. **已知限制。** 非流式结果若 `orderGeneratedContent()` 无法给出有序文字块，或经过旧的“整段文字”历史路径，文字
   签名无法保留（工具调用签名不受影响）。文字签名缺失只影响质量，不会触发 400。空文字块不持久化，其上的签名也不保留。
6. **不补造签名。** ZCode 不生成签名，也不主动写入 `skip_thought_signature_validator`。SDK 3.0.80 起会在
   Gemini 3+ 缺签名时自动填入该占位值并给出 warning；这只是 SDK 的兜底，测试必须证明正常路径发送的是真实签名。
7. **与 Z.ai 候选的关系。** [请求兼容协议 §3.4](../../../../../../docs/working-memory/provider-refactor/design/registry/request-compatibility-and-access-protocols.md)
   对 Z.ai text/tool block signature 候选的“不采用”结论不变。本次是基于 Gemini 官方规则与 2026-12-01 实测 400
   重新立项，只作用于 Google 协议，遵循同一条“收到什么就传回什么”的原则。

## 5. OpenCode Go 会话 Header

OpenCode Go 的 Gemini 入口是 `https://opencode.ai/inference/go/google/v1beta`。不带 `x-opencode-session` 时返回
400 `MissingSessionID`（2026-12-01 实测）。当前 `isOpenCodeGoBaseUrl()` 只匹配 `/zen/go/v1`。

修改：host 仍为 `opencode.ai` 或其子域，path 规范化后**等于** `/zen/go/v1`，**或以** `/inference/go/` **开头**。
原因：官方文档把 `https://opencode.ai/inference/go` 定为 Go 的统一入口，各协议都在其下。已有 `/zen/go/v1`
的判定不变；Zen 的 `/inference/google/...` 等路径仍不发送。Header 的取值和位置不变，见
[会话 Header 设计](../../../../../../docs/superpowers/specs/2026-06-09-agent-model-request-session-header-design.md#opencode-go-会话-header)。

## 6. 错误

| 来源                    | 格式                                                              | 示例                                                     |
| ----------------------- | ----------------------------------------------------------------- | -------------------------------------------------------- |
| Google（直连或透传）    | `{"error":{"code","status","message"}}`                           | 缺签名：`Upstream request failed: [400] Function call is missing a thought_signature…` |
| OpenCode 自身           | `{"type":"error","error":{"type","message"}}`                     | `MissingSessionID`                                       |
| OpenCode 模型不在套餐内 | Google 格式                                                       | `Model not-a-model isn't included in OpenCode Go.`       |

- 两种格式的 `message` 都要显示给用户。实现时用 wire 测试确认 SDK 的 Google 错误解析能处理 OpenCode 自身格式；
  不能处理时，在 `failure-inspection.ts` 的现有提取逻辑中补充字段读取，不新增按 Provider ID 分支。
- 400 维持“请求无效、不重试”的现有分类。
- 已知问题：2026-12-01 OpenCode Go 的 Gemini 入口多次返回**无响应体的 400**（只有 `x-opencode-log-id`），与当日
  状态页记录的 Go 故障时段重叠。经确认，客户端不做特殊处理。

## 7. 不改变已有协议与验证

硬约束：除第 5 节新增的路径匹配外，`anthropic-messages`、`openai-chat-completions`、`openai-responses` 的最终请求
（URL、Header、Body）和会话存储内容与基线完全一致。

| 检查                       | 方法                                                                                                   |
| -------------------------- | ------------------------------------------------------------------------------------------------------ |
| 依赖                       | lockfile diff 只有新增；已有 AI SDK 包解析版本不变；`patches/` 不变                                     |
| 已有协议请求体             | 现有 wire 测试（`new-model-wire`、`model-output-tokens-wire`、`runtime-reasoning-provider-replay`、`opencode-go-wire` 等）不改预期并通过 |
| 已有协议存储               | compact、cold-resume、fault-matrix 测试不改预期并通过                                                  |
| fake provider              | `fake-provider-wire.ts` / `fake-provider-server.ts` 支持 Gemini SSE 与 Interactions SSE                |
| 新 wire 测试               | 两轮并行工具调用：第二轮第一个 `functionCall` 带回**真实**签名；文字签名回放；切换模型后签名被丢弃；Interactions 请求带 `store: false` 且 thought 签名回放；每个档位的最终 Body；`/inference/go/` 带 session Header、`/inference/google/` 不带；两种错误格式的提示 |
| 桌面 E2E                   | [P0-21 / P0-22](../../../../../../docs/testing/desktop-local-model-provider-p0-e2e-cases.md)          |
| 仓库检查                   | `pnpm typecheck`、`pnpm lint`、`pnpm architecture:check --changed`、`pnpm --dir apps/zcode-cli typecheck`、`pnpm --dir apps/zcode-cli lint`、`pnpm --dir apps/zcode-cli test`（改动公共测试基础设施） |

## 8. 证据（2026-12-01）

OpenCode Go、`gemini-4-argon`、generateContent：

| 场景                                   | 结果                                               |
| -------------------------------------- | -------------------------------------------------- |
| 基础调用（两种鉴权 Header）            | 200；简单文字回答也带 `thoughtSignature`           |
| 不带 `x-opencode-session`              | 400 `MissingSessionID`                             |
| 并行工具调用                           | 只有第一个 `functionCall` 带签名；每个调用带 `id`  |
| 第二轮原样回传签名                     | 200                                                |
| 第二轮不带签名                         | 400 缺签名                                         |
| 第二轮使用占位值                       | 200                                                |
| `includeThoughts: true` + `low`        | 未返回思考摘要                                     |
| 其他档位、其他模型、Interactions       | 未执行（服务端空 400）                             |

官方资料：
[Gemini thinking](https://ai.google.dev/gemini-api/docs/thinking)、
[Interactions 概览](https://aistudio.google.com/docs/interactions-overview)、
[迁移到 Interactions](https://aistudio.google.com/docs/migrate-to-interactions.md)、
[Gemini 4 Hydrogen 开发指南](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/guides/gemini-4-hydrogen)、
[OpenCode Go](https://opencode.ai/v2/docs/console/go/)、[OpenCode Zen](https://opencode.ai/docs/zen/)。

## 9. 未决与后续

- generateContent 能否返回 Gemini 4 的思考摘要：官方页面显示可用 `includeThoughts`，实测 `low` 档未返回。实现阶段
  用 `high` 档复测后，在本节记录结论。
- Gemini 4 Carbon / Argon 的非流式输出上限是 32,768（流式 65,536）。实现阶段核对非流式请求路径（例如
  `runner-generate`）是否可能发送超过 32,768 的预算；如果可能，先讨论处理方式，不静默截断。
- Vertex、Interactions 的服务端状态与 Agent 能力继续暂缓。
