# User Message Row（当前事实）

V4 user row 以纯文本/附件呈现，并提供复制和编辑入口。进入编辑后，原消息保留占位，实际编辑在底部 composer 中完成。
行上的 `actions.canEdit` 由 CLI 投影裁决。勾选文件回退不提交；发送时才发 `editUserQuery`。编辑控件、可用性与冲突处理以[编辑态规格](./composer-edit-mode.md)为准。

Retry 不在 user row 上，它属于 assistant turn action，并发送 `retryTurn`。
