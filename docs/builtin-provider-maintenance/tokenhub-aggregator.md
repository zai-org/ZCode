# 腾讯 TokenHub 作为聚合入口

2026-12-04 维护者确认：TokenHub 是聚合入口，不只是腾讯混元入口。revision 52 起，`tencent-tokenhub-cn`（广州）与 `tencent-tokenhub-intl`（新加坡）在原有混元成员之后加入各家第三方主力型号，与 [MiniMax M4 热更新](./minimax-m4.md)一起动态下发。模板、协议（Chat Completions）和地址都不变。

## 背景

TokenHub 是腾讯云的大模型服务平台，一个 Key 调用腾讯混元和 DeepSeek、Kimi、GLM、MiMo、阶跃、MiniMax 等第三方模型。中国站与国际站 Key 不通用，不能跨站调用。revision 43 起这两个模板为接入混元而建，此前只有 `hy3`、`hy4-preview`。

## 选型

“主力型号”取各厂商官方模板中默认启用的型号，再按两站各自的模型表取交集；MiniMax 遵循“默认只启用 M4 与 M3.1 Flash”。同一型号有原厂直供别名（如 `deepseek/deepseek-v4-pro`）时用平台标准 ID。

| 厂商     | 中国站                                                  | 国际站                              |
| -------- | ------------------------------------------------------- | ----------------------------------- |
| MiniMax  | `minimax-m4`、`minimax-m3.1-flash`                      | `minimax-m3.1-flash`（国际站无 M4） |
| GLM      | `glm-5.4`、`glm-5.3`、`glm-5.3-flash`、`glm-5.3-flashx` | 同中国站                            |
| Kimi     | `kimi-k3.1-pro`、`kimi-k3.1-pro-highspeed`、`kimi-k3`   | 同中国站                            |
| DeepSeek | `deepseek-v4.1-flash`、`deepseek-v4-pro`                | 同中国站                            |
| MiMo     | `mimo-v2.6-pro`、`mimo-v2.6-flash`                      | 同中国站                            |
| 阶跃     | `step-5`                                                | `step-5-preview`（国际站无正式版）  |

全部默认启用，排在混元之后，按上表厂商顺序。Qwen 两站都没有语言模型，不加。

## 配置合同

协议均为 Chat Completions，档位按各型号官方支持的档位，用 TokenHub 文档写明的字段传递。都支持工具调用；不声明 PDF、音频、原生搜索和结构化输出（TokenHub 的 MiMo 只支持 `json_object`，各家 Schema 支持不一，沿用 Go Chat 的入口策略）。

| 型号                           | 上下文                      | 输出上限 | 图片               | 视频 | 思考档位                  | 请求映射                                                                                  |
| ------------------------------ | --------------------------- | -------- | ------------------ | ---- | ------------------------- | ----------------------------------------------------------------------------------------- |
| minimax-m4                     | 1,000,000                   | 262,144  | ✓                  | ✓    | low/medium/high/xhigh/max | `reasoning_effort` + `reasoning_split: true`                                              |
| minimax-m3.1-flash             | 1,000,000                   | 524,288  | ✓                  | ✓    | 同上                      | 同上                                                                                      |
| glm-5.4                        | 500,000（GLM-5.4 专属规则） | 128,000  | ✓                  | ✓    | low/high/max              | `reasoning_effort`                                                                        |
| glm-5.3                        | 500,000（GLM-5.3 专属规则） | 128,000  | —                  | —    | low/high/max              | `reasoning_effort`                                                                        |
| glm-5.3-flash / glm-5.3-flashx | 1,000,000                   | 128,000  | ✓                  | ✓    | low/high/max              | `reasoning_effort`                                                                        |
| kimi-k3.1-pro / -highspeed     | 1,000,000                   | 131,072  | ✓                  | —    | low/high/max              | `reasoning_effort`                                                                        |
| kimi-k3                        | 1,000,000                   | 131,072  | 中国站 ✓，国际站 — | —    | low/high/max              | `reasoning_effort`                                                                        |
| deepseek-v4.1-flash            | 1,000,000                   | 384,000  | ✓                  | —    | disabled/low/high/max     | disabled 发 `thinking.type=disabled`；其余发 `thinking.type=enabled` + `reasoning_effort` |
| deepseek-v4-pro                | 1,000,000                   | 384,000  | —                  | —    | 同上                      | 同上                                                                                      |
| mimo-v2.6-pro / -flash         | 1,000,000                   | 131,072  | ✓                  | ✓    | disabled/enabled          | `thinking.type`                                                                           |
| step-5 / step-5-preview        | 1,000,000                   | 64,000   | ✓                  | —    | low/medium/high           | `reasoning_effort`                                                                        |

取值依据（2026-12-04）：

- 容量与能力标签：[中国站模型列表](https://cloud.tencent.com/document/product/1823/130051)、[国际站模型列表](https://www.tencentcloud.com/document/product/1300/78934)。TokenHub 写的输出上限高于原厂时取原厂值（M4 原厂 262,144；Kimi 默认 131,072，与官方模板一致）。GLM-5.4、GLM-5.3 的 500,000 来自维护者此前确认、对所有入口生效的专属规则。
- 档位：[深度思考](https://cloud.tencent.com/document/product/1823/131208)与各厂商调用指南（[MiniMax](https://cloud.tencent.com/document/product/1823/132246)、[GLM](https://cloud.tencent.com/document/product/1823/132061)、[Kimi](https://cloud.tencent.com/document/product/1823/132232)、[DeepSeek](https://cloud.tencent.com/document/product/1823/132248)、[MiMo](https://cloud.tencent.com/document/product/1823/138677)）；档位集合与我们官方模板一致。
- **MiniMax 必须带 `reasoning_split: true`：** TokenHub 默认把思考用 `<think>…</think>` 夹在 `content` 里，产品适配层不解析该标签，不带会把思考显示成回答。M4 与 M3.1 Flash 不能关闭思考，不提供 disabled 档。TokenHub 未写 MiniMax 的档位字段，按 MiniMax 官方 OpenAI 兼容接口使用 `reasoning_effort`，待实测。
- Kimi 视频需要文件上传（`ms://`），产品不走该链路，不声明视频；国际站 K3 无图片标签。
- 阶跃在 TokenHub 没有调用指南，档位与官方模板一致，字段按 Chat 惯例用 `reasoning_effort`，待实测。

## 未决与风险

- 全部未用真实 Key 调用。重点待验证：MiniMax 的 `reasoning_effort` 与 `reasoning_split`、Kimi 多轮需回传 `reasoning_content`、阶跃档位字段、各型号图片输入。
- 未开通的模型调用返回 HTTP 402，需要用户在 TokenHub 控制台开通。
- `hy4-preview` 将于 2026-12-07 下线，维护者确认在 revision 52 从两站移除成员和精确规则；OpenCode Go 目录仍列该型号，Go 的成员保留。平台已有正式版 `hy4`、`hy4-flash`，本次未加入。
- 另有一点本次未处理：现有 `hy3` 的档位为 `none/high`，而深度思考页写 `hy3` 支持 `low/high/no_think`，`none` 是否被接受待核实。
