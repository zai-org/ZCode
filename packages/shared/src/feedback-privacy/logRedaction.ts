import { isTokenCountKeyName } from "./tokenCountKey.js";

// 日志脱敏：桌面端手动导出（exportLogs.ts）与反馈上传包（feedbackLogArchive.ts）共用的纯函数实现。
// 规则见 docs/feedback-log-export-alignment.md「上传包的日志脱敏」「本地手动导出的脱敏」。

// 私钥块：有 END 就删到 END（中间只允许 PEM 正文字符，可跨行，含 JSON 转义的 \n）；没有 END 只删到本行末尾。
// ZCT-2127738000349102080：原规则 `[\s\S]*?(?:END|$)` 没有 m 标志，找不到 END 时 `$` 匹配整段文本末尾，
// 主日志从 BEGIN 那一行起到文件末尾全被替换成一个占位符。限定字符集也避免从缺 END 的 BEGIN 一路吞到
// 后面另一把私钥的 END。
const PRIVATE_KEY_BLOCK_REGEX =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:[A-Za-z0-9+/=\s\\:,.-]*?-----END [A-Z0-9 ]*PRIVATE KEY-----|[^\r\n]*)/g;

/** 删除私钥块，范围不越过缺 END 时的行尾；工单正文与日志脱敏共用。 */
export function redactPrivateKeyBlocks(text: string, placeholder: string): string {
  return text.replace(PRIVATE_KEY_BLOCK_REGEX, placeholder);
}

/** 日志脱敏占位符；手动导出与反馈上传包共用。 */
export const LOG_REDACTED_PLACEHOLDER = "***REDACTED***";
const REDACTED_PLACEHOLDER = LOG_REDACTED_PLACEHOLDER;
// 敏感键名“族”：只要键名里包含这些子串就视为敏感（兜底通配），
// 从而覆盖自定义命名（如 db_password、my_secret、x-conn-string 等）而不必逐个精确列举。
// 注意：`token` / `auth` 等是宽松子串，配合下方白名单排除误伤项（如 input_tokens、author）。
const SENSITIVE_KEY_SUBSTRING_PATTERN = [
  "password",
  "passwd",
  "pwd",
  "secret",
  "token",
  "credential",
  "api(?:_|-)?key",
  "access(?:_|-)?key",
  "private(?:_|-)?key",
  "auth",
  "cookie",
  "dsn",
  "conn(?:ection)?(?:_|-)?str(?:ing)?",
  "database(?:_|-)?url",
  "db(?:_|-)?url",
].join("|");
const SENSITIVE_KEY_NAME_REGEX = new RegExp(`(?:${SENSITIVE_KEY_SUBSTRING_PATTERN})`, "i");
// 白名单：命中敏感子串但实际并非密钥的常见键名，避免脱掉排障需要的上下文。
// 不能把任意 "*_tokens" 都白名单化，否则 access_tokens/session_tokens 会被原样导出；
// 敏感键下的数字也会被脱敏，所以模型用量和预算的计数键必须逐个列出。计数键白名单与反馈上传、
// CLI 写盘共用 @zcode/shared 的 isTokenCountKeyName，这里只列手动导出自己的普通词：
// author/authority 含 "auth"，buildSnapshot 是快照耗时，误中了 "dsn" 子串。
const NON_SENSITIVE_KEY_NAME_ALLOWLIST_REGEX = new RegExp(
  "^(?:public_key|keywords?|tokenizer|build_snapshot|author(?:s|ity|ed)?)$".replaceAll(
    "_",
    "(?:_|-)?",
  ),
  "i",
);

function isSensitiveKeyName(keyName: string): boolean {
  if (isTokenCountKeyName(keyName) || NON_SENSITIVE_KEY_NAME_ALLOWLIST_REGEX.test(keyName)) {
    return false;
  }
  return SENSITIVE_KEY_NAME_REGEX.test(keyName);
}

// 以下正则先宽松捕获“键名 + 值”，再由 isSensitiveKeyName 决定是否脱敏，
// 这样键名黑名单不再是硬编码列表，而是“敏感族 + 通配 + 白名单例外”。
// 第三个分支只取对象/数组的开括号，由 redactJsonStyleValues 按括号配对整段替换（见该函数）。
const JSON_STYLE_SENSITIVE_VALUE_REGEX =
  /(["'])([A-Za-z0-9_.-]+)\1(\s*:\s*)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[[{]|[^,\r\n}\]]+)/g;
const ASSIGNMENT_STYLE_SENSITIVE_VALUE_REGEX =
  /((?:^|\n)[ \t]*)([A-Za-z0-9_.-]+)([ \t]*=[ \t]*)([^\r\n#]+)/g;
const HEADER_STYLE_SENSITIVE_VALUE_REGEX =
  /((?:^|\n)[ \t]*)([A-Za-z0-9-]+)([ \t]*:[ \t]*)([^\r\n]+)/g;
// Bearer、URL query、连接串三条规则与 staging 一致：值里的引号和反斜杠一律当内容。
// JSONL 行已按结构脱敏，这里只处理已解码的字符串和解析不了的文本行；为保护文本里内嵌的 JSON
// 而在引号处停下，会让 `p"a"s`、`ex'ample` 这类口令整段或部分原样导出（审查两次复现）。
// 代价是文本行里的内嵌 JSON 可能被多替换一段（例如吞到下一个字段的 @），只损失上下文，不泄露。
const BEARER_TOKEN_REGEX = /(Bearer\s+)([^\s"']+)/g;
const QUERY_TOKEN_REGEX =
  /([?&](?:key|api(?:_|-)?key|access(?:_|-)?token|refresh(?:_|-)?token|token|password|passwd|pwd|secret|client(?:_|-)?secret|auth(?:_|-)?token|session(?:_|-)?token)=)([^&#\s]+)/gi;
// 按“值形态”脱敏：连接串 scheme://user:pass@host 里的凭据部分，
// 不依赖键名即可覆盖 postgres/mysql/mongodb/redis/amqp 等数据库连接信息。保留 scheme 与 host 便于排障。
// 用户名段允许为空以覆盖 redis://:password@host；口令段贪婪匹配到最后一个 @（host 段不含 @），
// 这样口令里含裸 @（如 P@ssw0rd）也能整段脱敏，不残留片段。
const CONNECTION_STRING_CREDENTIALS_REGEX =
  /\b([a-z][a-z0-9+.-]*:\/\/)([^:/\s]*):([^/\s]+)@(?=[^@/\s])/gi;
// 结构化脱敏的递归深度上限。真实日志不到几十层；超限的行整行换成占位行，避免栈溢出中断导出。
const MAX_JSON_REDACTION_DEPTH = 256;
const JSON_DEPTH_EXCEEDED = Symbol("json-redaction-depth-exceeded");
const JSON_DEPTH_EXCEEDED_LINE = JSON.stringify({
  exportRedaction: `line replaced: JSON nested deeper than ${MAX_JSON_REDACTION_DEPTH} levels`,
});

function redactValue(rawValue: string, quoteBareValue = false): string {
  const leadingSpaces = rawValue.match(/^\s*/)?.[0] ?? "";
  const trailingSpaces = rawValue.match(/\s*$/)?.[0] ?? "";
  const core = rawValue.trim();
  // JSON 键（双引号）下的裸值（数字、布尔、null）换成带引号的占位符，保证该行仍是合法 JSON。
  const quote =
    core.startsWith('"') && core.endsWith('"')
      ? '"'
      : core.startsWith("'") && core.endsWith("'")
        ? "'"
        : quoteBareValue
          ? '"'
          : "";
  const redacted = quote ? `${quote}${REDACTED_PLACEHOLDER}${quote}` : REDACTED_PLACEHOLDER;
  return `${leadingSpaces}${redacted}${trailingSpaces}`;
}

function redactHeaderValue(rawValue: string): string {
  const trimmed = rawValue.trim();
  if (/^bearer\s+/i.test(trimmed)) {
    return trimmed.replace(/^bearer\s+.+$/i, `Bearer ${REDACTED_PLACEHOLDER}`);
  }
  return REDACTED_PLACEHOLDER;
}

function redactConnectionStringCredentials(rawContent: string): string {
  // postgres://admin:secret@host → postgres://***REDACTED***:***REDACTED***@host
  return rawContent.replace(
    CONNECTION_STRING_CREDENTIALS_REGEX,
    (_match, scheme: string) => `${scheme}${REDACTED_PLACEHOLDER}:${REDACTED_PLACEHOLDER}@`,
  );
}

/** 从开括号位置起按字符串感知的括号配对找结束位置（结束括号之后）；同一行内配不上返回 -1。 */
function findBracketedValueEnd(content: string, start: number): number {
  let depth = 0;
  let stringQuote = "";
  for (let index = start; index < content.length; index += 1) {
    const char = content[index];
    if (char === "\n" || char === "\r") return -1;
    if (stringQuote) {
      if (char === "\\") index += 1;
      else if (char === stringQuote) stringQuote = "";
      continue;
    }
    if (char === '"' || char === "'") stringQuote = char;
    else if (char === "{" || char === "[") depth += 1;
    else if (char === "}" || char === "]") {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
  }
  return -1;
}

/**
 * 文本里 `"key": value` 形式的敏感值。对象/数组值不能只看第一个字段：内层键名不敏感时
 * （`{"token":{"value":"…"}}`）凭据会原样导出，因此按括号配对整段换成带引号的占位符；
 * 同一行内配不上（截断的 JSON）就替换到行尾。只有开括号、后面没有内容的行是多行格式化 JSON
 * （config.json）的开头，保持原样，后续行仍逐行按键名脱敏，不破坏文件结构。
 */
function redactJsonStyleValues(content: string): string {
  const pattern = JSON_STYLE_SENSITIVE_VALUE_REGEX;
  pattern.lastIndex = 0;
  let output = "";
  let cursor = 0;
  for (let match = pattern.exec(content); match; match = pattern.exec(content)) {
    // 四个捕获组在正则里都是必选的，默认值只为满足 noUncheckedIndexedAccess。
    const [whole, quote = '"', keyName = "", , rawValue = ""] = match;
    if (!isSensitiveKeyName(keyName)) continue;
    const valueStart = match.index + whole.length - rawValue.length;
    let valueEnd = valueStart + rawValue.length;
    let replacement: string;
    if (rawValue === "{" || rawValue === "[") {
      const bracketEnd = findBracketedValueEnd(content, valueStart);
      if (bracketEnd === -1) {
        const lineBreak = content.slice(valueStart).search(/[\r\n]/);
        const lineEnd = lineBreak === -1 ? content.length : valueStart + lineBreak;
        if (content.slice(valueStart + 1, lineEnd).trim() === "") continue;
        valueEnd = lineEnd;
      } else {
        valueEnd = bracketEnd;
      }
      replacement = `${quote}${REDACTED_PLACEHOLDER}${quote}`;
    } else {
      replacement = redactValue(rawValue, quote === '"');
    }
    output += content.slice(cursor, valueStart) + replacement;
    cursor = valueEnd;
    pattern.lastIndex = valueEnd;
  }
  pattern.lastIndex = 0;
  return output + content.slice(cursor);
}

function sanitizeSensitiveLogContent(rawContent: string): string {
  // 导出日志不能按文件原样拷贝：会把用户配置和协议日志里的 token/apiKey 一并带出。
  // 线上排障需要“保留文件结构和上下文”，但不应该泄露密钥本体；
  // 这里在导出阶段统一对常见敏感值做脱敏，字段和日志行仍完整保留，支持继续定位问题。
  // 键名不再是硬编码黑名单，而是“敏感键名族 + 子串通配 + 白名单例外”（isSensitiveKeyName），
  // 并叠加按值形态的连接串脱敏，以覆盖数据库连接串等自定义命名的敏感信息。
  return redactJsonStyleValues(redactConnectionStringCredentials(rawContent))
    .replace(
      ASSIGNMENT_STYLE_SENSITIVE_VALUE_REGEX,
      (match, prefix: string, keyName: string, separator: string, rawValue: string) =>
        isSensitiveKeyName(keyName)
          ? `${prefix}${keyName}${separator}${redactValue(rawValue)}`
          : match,
    )
    .replace(
      HEADER_STYLE_SENSITIVE_VALUE_REGEX,
      (match, prefix: string, headerName: string, separator: string, rawValue: string) =>
        isSensitiveKeyName(headerName)
          ? `${prefix}${headerName}${separator}${redactHeaderValue(rawValue)}`
          : match,
    )
    .replace(BEARER_TOKEN_REGEX, `$1${REDACTED_PLACEHOLDER}`)
    .replace(QUERY_TOKEN_REGEX, `$1${REDACTED_PLACEHOLDER}`);
}

/** 普通字符串和文本行的脱敏规则；手动导出用 sanitizeSensitiveLogContent，上传包在其后多做一步。 */
type TextRule = (text: string) => string;

interface JsonRedactionState {
  changed: boolean;
  textRule: TextRule;
}

type JsonRedactionResult =
  | { kind: "invalid" }
  | { kind: "unchanged" }
  | { kind: "changed"; text: string };

// TS 6 的 lib 还没有 JSON.rawJSON / JSON.isRawJSON 的声明；Electron 44（V8 15）已支持。
const RAW_JSON = JSON as unknown as {
  rawJSON?: (text: string) => unknown;
  isRawJSON?: (value: unknown) => boolean;
};

function isRawJsonNumber(value: unknown): boolean {
  return RAW_JSON.isRawJSON?.(value) === true;
}

/**
 * 重写一行时数字按原始字面量写回：超过 2^53 的整数（请求 id、纳秒时间戳）和 `1.50` 这类写法
 * 经 Number 往返会被改写。只包装往返后会变的数字，其余仍是普通 number。
 */
function parseJsonPreservingNumbers(text: string): unknown {
  const rawJSON = RAW_JSON.rawJSON;
  if (!rawJSON) return JSON.parse(text) as unknown;
  return JSON.parse(text, (_key, value: unknown, context?: { source?: string }) =>
    typeof value === "number" && context?.source !== undefined && String(value) !== context.source
      ? rawJSON(context.source)
      : value,
  ) as unknown;
}

/**
 * 解析并脱敏一段 JSON 文本。先用普通 JSON.parse 判断是否需要改；只有需要改时才按原始数字字面量
 * 重新解析再写回，未命中的行不承担 reviver 的开销，也不会被重新序列化。
 */
function redactJsonText(text: string, depth: number, textRule: TextRule): JsonRedactionResult {
  const parsed = parseJsonLine(text);
  if (parsed === undefined) return { kind: "invalid" };
  const probe: JsonRedactionState = { changed: false, textRule };
  redactJsonValue(parsed.value, false, probe, depth);
  if (!probe.changed) return { kind: "unchanged" };
  const state: JsonRedactionState = { changed: false, textRule };
  const redacted = redactJsonValue(parseJsonPreservingNumbers(text), false, state, depth);
  return { kind: "changed", text: JSON.stringify(redacted) };
}

function redactJsonStringValue(value: string, state: JsonRedactionState, depth: number): string {
  const trimmed = value.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    // 字符串里嵌着的 JSON（请求体、工具参数）按结构递归，否则内层的 api_key 会被当成普通文本漏掉。
    // 嵌套 JSON 与外层共用深度预算，字符串里一层套一层也不能绕过上限。
    const nested = redactJsonText(trimmed, depth + 1, state.textRule);
    if (nested.kind === "unchanged") return value;
    if (nested.kind === "changed") {
      state.changed = true;
      return nested.text;
    }
  }
  const sanitized = state.textRule(value);
  if (sanitized !== value) state.changed = true;
  return sanitized;
}

/**
 * 对象键也可能是凭据：连接串、带 token 的 URL、`Bearer …` 被当作键时，按值形态脱敏后再写回。
 * 两个键脱敏后可能相同，加序号避免后写的覆盖先写的。
 *
 * `nextSuffix` 按对象记录每个脱敏结果下次从哪个序号试起：敏感父字段下的键全部脱敏成同一个占位符，
 * 每个键都从 ` (2)` 重新试会是 O(n²)，一行几千个键就会长时间阻塞主进程。试过的候选都已被占用，
 * 占用只增不减（结果对象只增加键、原对象不变），所以接着上次往后试，结果与逐个从头试完全相同。
 */
function redactJsonObjectKey(
  key: string,
  source: object,
  result: Record<string, unknown>,
  nextSuffix: Map<string, number>,
  state: JsonRedactionState,
  sensitive: boolean,
): string {
  let sanitized: string;
  if (sensitive) {
    // 敏感父字段下的键本身就可能是凭据（`{"token":{"tok_…":{…}}}` 这类以 token 为键的映射），
    // 不能指望它带有连接串、URL、Bearer 等可识别的形态：和值一样整体换成占位符，重名加序号。
    sanitized = REDACTED_PLACEHOLDER;
  } else {
    // 绝大多数键是标识符：文本规则都要求 `://`、`=`、`:`、空格、`?`、`&` 或引号之一，纯标识符
    // 不可能命中，跳过以免每个键都跑一遍全部正则（本机 10 万行日志里这一步占了新增耗时的大头）。
    if (!/[^\w.$-]/.test(key)) return key;
    sanitized = state.textRule(key);
    if (sanitized === key) return key;
  }
  state.changed = true;
  // 序号 1 表示不加后缀的原样结果。
  let index = nextSuffix.get(sanitized) ?? 1;
  let candidate = index === 1 ? sanitized : `${sanitized} (${index})`;
  while (Object.hasOwn(result, candidate) || Object.hasOwn(source, candidate)) {
    index += 1;
    candidate = `${sanitized} (${index})`;
  }
  nextSuffix.set(sanitized, index + 1);
  return candidate;
}

function redactJsonValue(
  value: unknown,
  sensitive: boolean,
  state: JsonRedactionState,
  depth = 0,
): unknown {
  if (depth > MAX_JSON_REDACTION_DEPTH) throw JSON_DEPTH_EXCEEDED;
  if (typeof value === "string") {
    if (sensitive) {
      state.changed = true;
      return REDACTED_PLACEHOLDER;
    }
    return redactJsonStringValue(value, state, depth);
  }
  const isNumber = typeof value === "number" || isRawJsonNumber(value);
  if (isNumber && sensitive) {
    // 数字可能就是凭据本身（纯数字密码、PIN）：敏感键下换成字符串占位符，该行仍是合法 JSON。
    // 非敏感键下的数字（token 计数、耗时）原样保留；计数键靠上面的白名单免于误伤。
    state.changed = true;
    return REDACTED_PLACEHOLDER;
  }
  if (isNumber) return value;
  if (Array.isArray(value)) {
    return value.map((item) => redactJsonValue(item, sensitive, state, depth + 1));
  }
  if (value !== null && typeof value === "object") {
    // 用无原型对象重建：普通 {} 上写 `__proto__` 会触发原型 setter，这个键会从导出里消失。
    const result = Object.create(null) as Record<string, unknown>;
    const nextSuffix = new Map<string, number>();
    for (const [key, item] of Object.entries(value)) {
      // 键名是否敏感按原键判断；父字段已敏感时，键自己也按敏感处理。
      const outputKey = redactJsonObjectKey(key, value, result, nextSuffix, state, sensitive);
      result[outputKey] = redactJsonValue(
        item,
        sensitive || isSensitiveKeyName(key),
        state,
        depth + 1,
      );
    }
    return result;
  }
  // 布尔和 null 只有 true/false/null 三个取值，承载不了凭据，即使在敏感键下（auth 开关、
  // token: null 表示未配置）也原样保留，排障时能看出“有没有配置”。
  return value;
}

function parseJsonLine(line: string): { value: unknown } | undefined {
  try {
    return { value: JSON.parse(line) as unknown };
  } catch {
    return undefined;
  }
}

/**
 * 整行是 JSON（model-io / CLI 日志的 JSONL）时按结构脱敏再序列化，导出后每行仍能 JSON.parse。
 * 根因：文本正则直接改 JSON 文本，会留下未加引号的占位符、吞掉 `\"` 的反斜杠、把对象值切掉半截。
 * 未命中敏感内容的行原样输出；命中的行重写时数字保留原始字面量。
 * 顶层是 JSON 字符串的行（`"{\"password\":…}"`）也按结构处理，否则转义后的内层凭据只经过文本规则。
 */
function sanitizeSensitiveJsonLine(line: string, textRule: TextRule): string | undefined {
  const trimmed = line.trim();
  if (!/^[[{"]/.test(trimmed)) return undefined;
  let result: JsonRedactionResult;
  try {
    result = redactJsonText(trimmed, 0, textRule);
  } catch (error) {
    // 超深的行无法安全逐层判断，整行换成说明占位（仍是合法 JSON），导出继续，原文不进归档。
    if (error === JSON_DEPTH_EXCEEDED) return JSON_DEPTH_EXCEEDED_LINE;
    throw error;
  }
  if (result.kind === "invalid") return undefined;
  if (result.kind === "unchanged") return line;
  const leading = line.match(/^\s*/)?.[0] ?? "";
  const trailing = line.match(/\s*$/)?.[0] ?? "";
  return `${leading}${result.text}${trailing}`;
}

function sanitizeLogLines(chunk: string, textRule: TextRule): string {
  // 私钥块可能跨行，必须在分行前整体替换；其余规则逐行处理。
  return redactPrivateKeyBlocks(chunk, REDACTED_PLACEHOLDER).replace(
    /[^\r\n]+/g,
    (line) => sanitizeSensitiveJsonLine(line, textRule) ?? textRule(line),
  );
}

/** 手动导出（帮助 → 导出日志）的逐块脱敏入口；chunk 须由完整行组成。 */
export function sanitizeSensitiveLogChunk(chunk: string): string {
  return sanitizeLogLines(chunk, sanitizeSensitiveLogContent);
}

// 手动导出的赋值规则只认行首的 `key=value`（配置文件、env 行）；日志行里的赋值在行中间
// （`[时间] [info] login password=hunter2`），反馈上传包按键名再删一次。裸值删到空白、`,;&` 为止，
// `password=true}sk-…` 这类括号后的内容一并删除；值遇到引号、反斜杠就停，替换不会跨出 JSON 字符串。
// 带引号的值整段替换，含 JSON 转义引号（\"…\"）的写法也算。
// 带引号的值后面必须是分隔符，否则 `{"a":"password=","b":1}` 里的 `","` 会被当成值，改坏 JSON。
const INLINE_ASSIGNMENT_REGEX =
  /(?<![\w.-])([A-Za-z][\w.-]*)([ \t]*=[ \t]*)((?:"(?:[^"\\\r\n]|\\.)*"|'[^'\r\n]*')(?=[\s,;&)}\]]|$)|\\"(?:[^"\\\r\n]|\\[^"])*\\"|[^\s,;&"'\\]+)/g;
// 用户目录：前面不能紧跟标识符字符，避免改写 URL 路径里的 /home/；Windows 路径兼容 JSON 转义的双反斜杠。
// 末尾不吞反斜杠，避免把 JSON 字符串里的 \" 拆开。
const USER_PATH_REGEX =
  /(?<![\w.-])(?:\/(?:Users|home)\/|[a-z]:\\{1,2}Users\\{1,2})[^\s"'<>]*[^\s"'<>\\]/gi;

function sanitizeDiagnosticTextValue(text: string): string {
  return sanitizeSensitiveLogContent(text).replace(
    INLINE_ASSIGNMENT_REGEX,
    (match, keyName: string, separator: string, rawValue: string) =>
      isSensitiveKeyName(keyName) ? `${keyName}${separator}${redactValue(rawValue)}` : match,
  );
}

/**
 * 反馈上传包里 app 日志、CLI 日志与 CLI 配置投影的脱敏，与手动导出共用同一套规则。
 * ZCT-2127738000349102080：上传包原先用工单正文的 redactFeedbackText diagnostic 规则，私钥规则
 * 缺 END 时删到文件末尾、message/data/result 等正文字段整值删除、URL 路径一律删除，日志无法排障。
 * 现在只删敏感键值、Bearer、令牌 query、连接串口令和私钥块，保留日志行、正文字段与 URL 路径；
 * 上传侧在手动导出规则之外再删行中间的敏感赋值，并把用户目录换成 [USER_PATH]。
 */
export function redactDiagnosticLogText(text: string): string {
  return sanitizeLogLines(text, sanitizeDiagnosticTextValue).replace(
    USER_PATH_REGEX,
    "[USER_PATH]",
  );
}
