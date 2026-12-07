# 反馈诊断日志上传边界

反馈归档由 services 反馈域统一维护；desktop 只注入 CLI/CUA 日志来源，compact/full fallback 共用相同白名单和脱敏策略。本地手动导出与上传使用不同收集范围，手动导出仍在文件浏览器中显示结果。

反馈包含 app `logs/`、CLI `log/`、CLI `rollout/`、CUA `*.exit.log` 中当天的支持编码文本日志，以及 CLI `config.json` 的明确非敏感配置投影和不含主机名/用户目录的版本和系统摘要。CLI 配置只允许收集这一个明确文件；配置解析失败、未知字段、插件 options、MCP、网络和 hooks 不进入上传包，已保留的投影再经过与手动导出相同的日志脱敏（见下文「上传包的日志脱敏」）。禁止数据库、其他配置文件、会话/快照、密钥、二进制、符号链接进入上传包。单文件 8 MiB、总输入 32 MiB（compact 2 MiB）；普通日志超过单文件或剩余预算时，只读取固定快照末尾的有界窗口，舍弃首尾不完整行，仅保留可识别的独立日志记录，再做完整脱敏。配置和 CLI 内存记录必须完整解析，超限仍跳过。过期、无法解码或读取的文件跳过，禁止原始复制兜底。CLI `config.json` 不受当天时间窗口限制，rollout 和 CUA 日志仍只收集当天文件。

日期范围按归档开始时的本地时区计算，以文件最后修改时间筛选 `[当天 00:00，次日 00:00)`，不使用滚动 24 小时；跨年及夏令时仍按自然日处理。文件打开后再次检查修改时间。此规则是文件筛选，持续追加的文件可能包含更早的记录，不按每行时间戳切分。本地手动导出日志的日期范围保持原有契约。

正在追加的日志按打开后 `fstat` 确定的字节数进行有界读取，本次读取期间新增的尾部留待下一次归档，不因良性追加丢弃整个文件。提前读到 EOF 的文件跳过；读取结果仍经过编码检查和完整脱敏，不能原文上传。`about.txt` 记录已收集文件数，以及日志候选文件被跳过的数量和原因分类，不额外记录被跳过文件的名称或路径。

为避免一类日志耗尽其余来源的预算，在实际存在的来源之间预留字节与遍历额度；CLI 内存记录
仍优先处理。`about.txt` 增加截尾数量，细分非当天、硬链接、单文件/来源/总量限额等跳过原因，
不再把它们混为 `metadata-policy`。UTF-8/UTF-16 截尾保持完整字符与记录；无可识别记录则跳过。

崩溃诊断仅在导出时处理已有的 `ZCode agent process exited unexpectedly` 完整日志记录：
原始 `stderr` 继续按正文删除，只从有界尾部选择错误摘要和栈帧，经过共享 Agent 崩溃诊断器
及反馈脱敏生成 `agentCrash` 安全投影，保留错误类别、错误码、摘要、位置和指纹；不保留任意
stderr 对象转储、工具正文、环境变量或源码行。这条记录之外的日志行按「上传包的日志脱敏」处理。
安全投影完成后，先移除原始 stderr 再序列化，避免其中的转义引号经文本脱敏后破坏整个诊断对象。
错误栈按行处理：保留 `FATAL ERROR:`、`XxxError:` 的结构前缀，只从前缀后的摘要中剥离
附加键值字段；native 编号/地址帧与 JS `at` 帧不参与该字段剥离，仍经过完整隐私脱敏。native 帧同时识别
`0x` 前缀地址和 Windows 裸十六进制地址。裸地址仅接受已验证的 16 位地址、简单符号名
及十进制 `+offset`；只重建编号、地址、符号和偏移，不保留附加正文。无符号/偏移或未知
裸地址格式舍弃，不能只按地址前缀把日期、号码或任意编号正文投影为栈帧。原有 `0x`、
JS 栈和错误头分支不变，投影后仍完整脱敏。跨平台 fixture 覆盖两种格式及 LF/CRLF，真实 OOM 验收要求
ZIP 中帧与采集 tail 一致，不以平台跳过或只保留错误头通过。
字段匹配不得跨越换行。验收直接解析最终 ZIP 的 `agentCrash.errorStack`，检查错误头、
native 地址/函数、JS 行列位置与换行，同时确认附加字段和模拟敏感值没有泄漏；仅检查
`ERR_OUT_OF_MEMORY` 或分配采样不能证明错误栈保留。
只读导出不会调用 CLI、改变退出时机或添加进程生命周期依赖。

运行时验收：`node packages/desktop/scripts/cli-diagnostic-evidence-smoke.mjs`，覆盖真实子进程
异常/OOM 到 ZIP 的证据链、full/compact 大日志、脱敏与采样位置，用量计数和开关值在
ZIP 中保留、数字口令仍被删除，以及下文「上传包的日志脱敏」的验收点（缺 END 的私钥行之后的日志行
保留、CLI JSONL 的 `message` 保留、URL 路径保留、rollout 模型原文仍按严格规则）；原始采样验证见
[内存诊断规格](monitoring/memory-diagnostics-log.md)。

正则不能保证识别任意自然语言隐私，日志默认勾选，表单保留范围和残留业务信息提示，用户可在提交前取消勾选；截图需用户主动添加和检查。

### 上传包的日志脱敏

上传包里的 app 日志（`logs/`）、CLI 日志（`log/*.jsonl`）、CUA `*.exit.log` 和 CLI 配置投影，与「帮助 → 导出日志」共用同一套脱敏：`packages/shared/src/feedback-privacy` 的 `redactDiagnosticLogText`，手动导出用的 `sanitizeSensitiveLogChunk` 是它的同一份实现（规则见下文「本地手动导出的脱敏」）。

- 删除的内容：敏感键（`token`、`secret`、`password`、`auth`、`cookie`、`dsn`、连接串等子串族，排除计数键白名单）下的值、`Authorization: Bearer …` 和其他 `Bearer` 令牌、URL 里的令牌 query（`?access_token=…`、`&api_key=…` 等）、连接串里的用户名和口令（`postgres://u:pass@h/db`）、私钥块。占位符是 `***REDACTED***`。
- 保留的内容：日志行本身、`message`、`content`、`data`、`result`、`args`、`text` 等正文字段、URL 的路径，以及邮箱。不再整行删除，也不再整值删除正文字段。
- 上传侧在手动导出规则之外多做两步，手动导出不做：一行中间的 `key=value`（`… login password=hunter2 ok`）按键名删除值，手动导出只认行首的赋值；用户目录（`/Users/…`、`/home/…`、`C:\Users\…`，含 JSON 转义的 `C:\\Users\\…`）替换成 `[USER_PATH]`。
- 私钥块：有 `-----END … PRIVATE KEY-----` 时删到 END（可跨行，中间只能是 PEM 正文字符）；没有 END 时只删到本行末尾，后面的日志行不受影响。工单正文的 `redactFeedbackText` 用同样的有界写法。手动导出按流式分块处理，跨块的多行私钥只能删掉 BEGIN 所在行。
- 计数键白名单 `isTokenCountKeyName` 与 CLI 写盘共用，规则见 [日志导出的脱敏白名单](desktop/log-export-retention.md#redaction-allowlist)。已解析 JSON 里敏感键下的布尔和 `null` 保留，数字口令（`{"password":123456}`）删除。
- 修复原因（ZCT-2127738000349102080）：上传包原先用工单正文的 `redactFeedbackText(…, { diagnostic: true })`，比手动导出严格得多。一是私钥规则没有 `m` 标志，找不到 END 时 `$` 匹配到整段文本末尾，主日志从那一行起到文件末尾被替换成一个 `[REDACTED]`，工单里此后 35 分钟日志全部丢失；二是 `message(s)`、`data`、`result`、`args`、`text` 等正文字段整值删除，CLI JSONL 的 `message` 全部变成占位符（11242/11242 行）；三是诊断文本里的 URL 路径一律删除。把关人确认上传按手动导出规则脱敏，不再按正文删除。

两类来源仍按严格规则，不放宽：

- CLI `rollout/`（`model-io-*.jsonl`，来源策略 `model-io`）是模型请求与回复原文，继续用 `redactFeedbackText(…, { diagnostic: true })`：凭据、私钥、URL 凭据、用户目录、邮箱删除，`content`、`message(s)`、`request`、`response`、`input`、`output`、`result`、`stdout`、`stderr` 等正文字段下的字符串、对象和数组整值删除（布尔和 `null` 保留），文本里含敏感键的行整行删除，URL 只保留协议、主机和端口。
- CLI 内存诊断记录（`cli-memory`）仍按 `sanitizeCliMemoryDiagnostic` 的结构化投影。

工单标题、描述、补充评论继续用 `redactFeedbackText` 的非 diagnostic 规则：用户正文保留普通排障链接的路径，但 webhook、重置、邀请、回调、下载、验证及令牌路径，以及带认证/签名参数的链接，隐藏整个路径；路径判定包含百分号编码形式，无法解码时保守隐藏；不修改用户主动填写的联系方式。

`redactFeedbackText` 的敏感键名族与手动导出不同（有 `passphrase`，没有 `auth`、`pwd`、`dsn`、连接串子串）；只有计数键白名单共用。ZCT-2124401327008817152 曾因只看键名删掉全部 `*Tokens`、`*TokenCount` 和 `has*` 开关，白名单由此而来。CLI JSONL 日志在写盘时已经由 CLI logger 脱敏，写成 `[Redacted]` 的值上传侧无法恢复，所以 CLI logger 引用同一份白名单，见 [CLI 日志规格](../apps/zcode-cli/docs/design/v2/logging.md)。

归档写入反馈临时目录，上传结束后由反馈服务清理，打包失败由 builder 清理。工单创建、取消和后台 job 的既有状态归属不变。验收场景见 [实施计划](plans/2026-09-18-feedback-upload-privacy.md)。

## 运行时安全诊断字段

Windows helper 的退出摘要和 Main 调度延迟汇总以固定标记及独立 JSON 对象写入现有 app 日志。仅保留随机运行标识、PID、固定原因/事件枚举、数字错误码/退出码、布尔状态和 count/max，不包含命令、路径、环境、业务正文或任意 stderr。

原生 helper 摘要在现有逐行 stderr 入口严格投影后落盘，不能依赖退出 tail 的原文幸存。复用现有 full/compact 上传及手动导出脱敏，不扩大收集范围。验收解析实际归档 entry，确认诊断字段保留且模拟凭据仍被移除。

## 本地手动导出的脱敏

手动导出（问号菜单、系统菜单「导出日志」）走 `packages/desktop/src/main/exportLogs.ts`，与上传包是两套收集范围；脱敏实现在 `packages/shared/src/feedback-privacy/logRedaction.ts`（`sanitizeSensitiveLogChunk`），上传包的日志脱敏复用同一份，按行流式进行：

- 整行能 `JSON.parse` 的（CLI `rollout/model-io-*.jsonl`、CLI JSONL 日志，以及整行是一个 JSON 字符串的行），按结构脱敏后重新序列化：敏感键名族（含 `token`、`auth`、`secret` 等子串，排除 LLM token 计数等白名单）下的字符串换成 `***REDACTED***`，敏感键下的对象/数组整体继承（其中的键也换成占位符，见下一条）；其余字符串按文本规则处理，字符串里嵌套的 JSON 递归处理。未命中敏感内容的行原样输出。导出后每行仍是合法 JSON。
- 敏感父字段下的对象键一律换成 `***REDACTED***`，重名时加 ` (2)` 这类序号（每个对象记住各占位符下一个可用序号，几万个键也是线性耗时，不会阻塞导出）：以 token 为键的映射（`{"token":{"tok_…":{…}}}`）里，键本身就是凭据，不一定带有连接串、URL、Bearer 这些可识别的形态。值仍按原规则处理（字符串、数字换成占位符，布尔和 null 保留），因此字段个数和开关状态还在。
- 非敏感父字段下的对象键按文本规则处理：连接串、带 token 的 URL、`Bearer …` 被用作键时同样脱敏（键名本身是否敏感仍按原键判断）；两个键脱敏后相同则给后者加 ` (2)` 这类序号，不互相覆盖。纯标识符的键不可能命中文本规则，直接跳过。
- 重写的行保留原始字面量：数字按原文写回（`JSON.parse` 的 source 文本 + `JSON.rawJSON`），超过 2^53 的整数和 `1.50` 这类写法不变；对象用无原型对象重建，`__proto__` 键不会被原型 setter 吞掉。只有命中脱敏的行才做这次保真解析。
- 标量按所在键的敏感性处理：
  - 敏感键（含从父键继承，如 `{"token":[123456]}` 的数组元素）下的数字换成字符串 `"***REDACTED***"`：纯数字口令、PIN 本身就是凭据。staging 原文本规则同样会替换它们，结构化脱敏不能在这里回退。
  - 敏感键下的布尔和 null 原样保留：只有 `true`/`false`/`null` 三个取值，承载不了凭据，保留后排障能看出 `hasAuth`、`token: null`（未配置）这类状态。
  - 非敏感键下的数字原样保留。模型用量里的计数键名含 `token` 子串，因此白名单逐个列出计数字段，与上传包、CLI 写盘共用 `isTokenCountKeyName`：provider 用量里的 `cache_read_input_tokens`、`cache_creation_input_tokens`、`ephemeral_5m_input_tokens`、`prompt_tokens_details`、`completion_tokens_details`、`max_completion_tokens`、`prompt_cache_hit_tokens` / `prompt_cache_miss_tokens`、`*TokenCount`，ZCode 内部 camelCase 的 `maxOutputTokens`、`cacheReadTokens` 等，以及 CLI 日志里逐个列出的计数键（`usageInputTokens`、`providerBaseTokenCount` 等）。白名单的前缀只由计数用词组成，不放行任意 `*_tokens`：`access_tokens`、`session_tokens`、`read_token`、`refreshTokens` 仍会脱敏。`buildSnapshot` 是快照耗时，因含 `dsn` 子串被误判，也列入白名单；它和 `public_key`、`tokenizer`、`author` 等普通词只属于手动导出的白名单，不是计数键。
- 结构化脱敏的递归深度上限是 256 层，字符串里嵌套的 JSON 与外层共用这个预算。超过上限的行整行换成 `{"exportRedaction":"line replaced: JSON nested deeper than 256 levels"}`（仍是合法 JSON），导出继续；逐层递归 5000 层就会栈溢出，中断整个导出。
- 其他行（app `logs/*.log`、格式化的 `config.json`、截断的 JSONL）按文本规则，结构化分支里的普通字符串也走同一套文本规则：
  - 双引号键下的裸值换成带引号的占位符。
  - 敏感键下的对象/数组值按括号配对（识别字符串里的括号和转义）整段换成带引号的占位符，内层键名不敏感也不会漏（`{"token":{"value":"…"}}`）。同一行内配不上（截断）就替换到行尾。只有开括号、后面没有内容的行是多行格式化 JSON 的开头，保持原样，后续行仍逐行按键名处理，文件结构不被破坏。
  - Bearer、URL query、连接串（`scheme://user:pass@host`）的值与 staging 规则一致，引号和反斜杠一律算内容：`p"a"s`、`ex'ample`、`ab\cd` 这类口令都整段替换。曾为保护文本里的内嵌 JSON 让这些规则在引号、反斜杠处停下，结果口令整段或部分原样导出（审查两次复现），已撤回。代价是文本行里内嵌的 JSON 可能被多替换一段（例如连接串吞到下一个字段的 `@`），只损失上下文，不泄露。
  - 私钥块（`-----BEGIN … PRIVATE KEY-----`）在分行前整体替换：同一块里有 END 就删到 END，没有 END 只删到本行末尾，不吞后面的日志行。这条规则随共享实现加入，手动导出此前不删私钥。
  - 已知限制（staging 同样存在）：逐行处理看不到跨行结构，多行格式化 JSON 里敏感父键下、键名本身不敏感的值不会被替换；口令里含未编码的 `/` 时连接串规则匹配不到。
- 修复原因：文本正则直接改 JSON 文本曾产生未加引号的占位符、吞掉 `\"` 的反斜杠、把对象值切掉半截，model-io 整行无法解析。验收：正式 E2E `packages/desktop/test/e2e/feedback/logs/export-logs-jsonl-redaction.test.ts`（ELR-01，2026-11-09 由 manual-review/pending 转正，进入默认 E2E 与 MR 增量 E2E）在隔离 HOME 的 rollout 目录和 CLI 日志目录放入样本，经菜单真实导出后逐行解析，并确认模拟密钥（含敏感键下的数字 `{"password":123456}`、`{"token":[123456]}`，口令带单引号、双引号、反斜杠的连接串，原始文本里带两个双引号的口令和 query 值、敏感键下的对象值、带反斜杠的 Bearer，作为对象键的连接串 / query / Bearer，顶层 JSON 字符串行，以及 5000 层嵌套的行）不在归档的任何条目中、usage 计数原样保留（含 CLI 日志的计数键，同一行里 `refreshTokens`、`access_tokens` 下的数字仍被替换）、重写行里的大整数 / `1.50` / `__proto__` 原样保留、超深的行被换成占位行。
