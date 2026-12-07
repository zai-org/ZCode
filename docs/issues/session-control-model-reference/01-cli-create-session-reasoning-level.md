# 01 — 独立 CLI 位置的 CreateSession 不支持选择推理档位

Status: needs-triage

## 现象

`ListModels` 的说明告诉调用方：在 id 后追加 `$<level>` 就能选档位，并可以原样填入 `CreateSession` 的 `model`。这在 App 位置已经生效，见[扩展进程规格 §18.1 H10](../../plugins/extension-host.md)。独立 CLI 位置还没有实现。

1. `CreateSession` 带 `providerId/modelId$level`：回执是 `creation: "unknown"`、`firstInput: "unknown"`，并带一个不存在的会话引用。
2. 不带档位：只能得到注册表默认档位，就是最后一档。
3. 只给 `modelId`、不带 Provider：字段说明允许这种写法，CLI 位置报 `Provider Registry 中不存在 Model`。
4. `ListModels` 列出闲时套餐和加速卡的模型行。App 的模型视图不包含隐藏 Provider，所以 App 位置选这些行时只得到 `Model selection is missing or ambiguous`，没有说明原因。

以上都是读代码得出的结论，没有在独立 CLI 里运行验证。

## 证据

- CLI 位置把 `input.model` 原样交给 `createRootApp({ model })`：`apps/zcode-cli/packages/bootstrap/src/cli-session-control/module.ts` 的 `createSession`。
- 字符串入口只按第一个 `/` 切分：`apps/zcode-cli/packages/bootstrap/src/app/provider-registry-selection.ts` 的 `parseProviderQualifiedModelSelection`。
- `setModel` 失败后关闭应用并抛错，调用方回 `creation: "unknown"` 和 `ref(sessionId)`：`apps/zcode-cli/packages/bootstrap/src/app/create-app.ts`、`apps/zcode-cli/packages/bootstrap/src/cli-session-control/module.ts`。
- 字符串入口的 `setModel` 不保留 options：`apps/zcode-cli/packages/bootstrap/src/app/session-facade.ts`。
- `ListModels` 的说明：`apps/zcode-cli/packages/core/src/tool/handlers/list-models.ts`。它读 CLI 的 Provider Registry，`disabledReason` 恒不出现：`apps/zcode-cli/packages/bootstrap/src/app/model-catalog-port.ts`。
- App 的模型视图过滤隐藏 Provider：`packages/provider/src/facades.ts` 的 `ModelSelectionView` 构造。

## 影响

- Agent 在独立 CLI 里按 `ListModels` 的说明调用会失败，回执里的会话引用不可用。
- App 位置不能通过 `CreateSession` 使用闲时套餐和加速卡模型，失败消息不能指引调用方换一行。

## 关联观察（App 位置）：创建回执重试期间目录变化

请求已经创建过会话，之后模型目录移除了那个档位。用同一个 `requestId` 重试时，Host 先解析 `model`，报 `invalid_input`，调用方拿不到已经创建的会话。

- 证据（临时探针，不入库）：`findCreationReceipts` 返回已有回执，模型的档位只剩 `high`，`p/m$low` 得到 `invalid_input`。
- 原因：创建回执在 Host 预留会话 ID 时落盘，早于 CLI 接纳。重试同时是丢 ACK 后的恢复路径，所以 Host 会重新解析 `model`，再按原命令 ID 重发。目录变了，解析就失败。这是既有的重解析顺序，不是档位后缀引入的。
- 处理方向（未定）：把首次解析出的选择随创建回执一起持久化，重试直接复用，不再解析。这要改回执的存储结构，需要单独评估。不能改成“有回执就不发命令”：回执不等于 CLI 已接纳，那样丢 ACK 的请求会停在 `created` 却没有会话。

## 处理方向（未定）

- CLI 位置采用与 App 位置相同的解析规则：同一个字符串有「模型 id」和「模型 id + `$<level>`」两种读法，只成立一种时用它，两种都成立时拒绝。
- `ListModels` 的目录与 App 的模型视图对齐，或者让 `disabledReason` 标出 App 位置不可用的行。
- 做完后让两种位置共用的 `modelSchema` 说明统一写明 `$<level>`。
- 可选改进：把 App 位置的模型解析移到 `prepareCreation` 之前。这样没有根目录的项目不会在输入非法时先建出根目录。
