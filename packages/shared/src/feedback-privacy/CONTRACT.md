# 反馈排障材料脱敏契约

纯函数模块，不做 IO、不持有状态：

- `redactFeedbackText(text, { diagnostic })`：输入工单正文或模型请求/回复原文，输出脱敏后的文本。调用方是
  反馈 HTTP 客户端（工单标题和描述）、UI 反馈草稿，以及 services 反馈归档里的 CLI `rollout/`
  （`diagnostic: true`）；只用于用户反馈的排障材料，不应用到模型请求或认证载荷。
- `sanitizeSensitiveLogChunk(chunk)`：桌面端手动导出（`exportLogs.ts`）的日志脱敏，输入由完整行组成的文本块。
- `redactDiagnosticLogText(text)`：反馈上传包里 app 日志、CLI 日志与 CLI 配置投影的脱敏，与手动导出同一份
  实现，另外删除行中间的敏感 `key=value` 并把用户目录换成 `[USER_PATH]`。
- `redactPrivateKeyBlocks(text, placeholder)`：私钥块删除，上面三条共用。
- `isTokenCountKeyName(key)`：计数键白名单，判断键名是不是模型用量或预算的计数字段。桌面端手动导出
  （`exportLogs.ts`）、反馈上传和 CLI 写盘脱敏共用这一份，不在各处另写计数键规则。

不变量：

- `redactFeedbackText`：凭据、私钥、URL 凭据、用户目录始终删除；`diagnostic: true` 时再删除正文字段和邮箱。
- 日志脱敏（手动导出、上传包）只删敏感键值、Bearer、令牌 query、连接串口令和私钥块，保留日志行、正文字段和
  URL 路径，占位符 `***REDACTED***`。
- 私钥块有 END 删到 END，没有 END 只删到本行末尾，不能吞掉后面的文本（ZCT-2127738000349102080）。
- 计数键白名单逐个列出，不放行任意 `*tokens`；白名单里的键不算敏感键。
- 已解析 JSON 里敏感键下的布尔和 `null` 保留，其他值（包括数字口令）删除；文本里的 `key=value` 只按键名判断。

规则与字段见 [反馈诊断日志上传边界](../../../../docs/feedback-log-export-alignment.md) 和
[日志导出的脱敏白名单](../../../../docs/desktop/log-export-retention.md#redaction-allowlist)。
