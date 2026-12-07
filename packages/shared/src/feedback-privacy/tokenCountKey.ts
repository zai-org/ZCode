// 计数键白名单：桌面端手动导出、反馈上传和 CLI 写盘脱敏共用这一份（docs/desktop/log-export-retention.md）。
// 敏感键名按 `token` 子串匹配，模型用量的计数键也会命中；白名单必须逐个列出，不能放行任意 `*_tokens`，
// 否则 access_tokens、session_tokens、refreshTokens 这类凭据会原样留下。

// provider 用量和预算字段的计数前缀（原手动导出规则）。前缀只由计数用词组成，不含 access/session/
// refresh/id/read/write 单独出现；覆盖 cache_read_input_tokens、ephemeral_5m_input_tokens、
// *_tokens_details、max_completion_tokens、*TokenCount，以及 cacheReadTokens、maxOutputTokens。
// 下面的 "_" 是键名分隔符占位，组装后统一换成“可选的 _ 或 -”（兼容 camelCase）。
const TOKEN_COUNT_KEY_PREFIX_PATTERN = [
  "prompt",
  "completion",
  "total",
  "input",
  "output",
  "reasoning",
  "max",
  "budget",
  "audio",
  "candidates",
  "thoughts",
  "accepted_prediction",
  "rejected_prediction",
  "tool_use_prompt",
  "max_output",
  "max_completion",
  "prompt_cache_(?:hit|miss)",
  "(?:un)?cached(?:_(?:read|write|content))?(?:_input)?",
  "cache_(?:read|write|creation)(?:_input)?",
  "ephemeral_\\d+[mh]_input",
].join("|");
const TOKEN_COUNT_KEY_REGEX = new RegExp(
  `^(?:token_count|(?:total_)?(?:${TOKEN_COUNT_KEY_PREFIX_PATTERN})_(?:tokens(?:_details)?|token_count))$`.replaceAll(
    "_",
    "(?:_|-)?",
  ),
  "i",
);

// ZCT-2124401327008817152：CLI 压缩、上下文用量和 AI SDK 用量明细里的计数键不符合上面的前缀，
// 诊断包里全被删掉，无法证明压缩为何连续触发。这里逐个列出（来自 CLI 源码和真实日志），
// 按去掉 `_`、`-` 并转小写后的名字比较；CLI 新增计数键时加在这里。
const CLI_TOKEN_COUNT_KEY_NAMES = new Set(
  [
    "autoCompactThresholdTokens",
    "baseTokenCount",
    "baselineMaxOutputTokens",
    "bufferTokens",
    "cacheTokens",
    "computedTotalTokens",
    "contextUsageTokenCount",
    "contextUsageTokens",
    "effectiveBudgetTokens",
    "estimatedTokenCount",
    "freeTokens",
    "incrementalTokenCount",
    "inheritedTokens",
    "inputBudgetTokens",
    "inputTokenDetails",
    "maxFileTokens",
    "maxTotalTokens",
    "modelMaxOutputTokens",
    "modelTokens",
    "noCacheTokens",
    "outputReserveTokens",
    "outputTokenDetails",
    "peakDayTokens",
    "percentTokens",
    "policyContextWindowTokens",
    "postCompactTokenCount",
    "postMicrocompactTokenCount",
    "preCompactTokenCount",
    "preMicrocompactTokenCount",
    "providerBaseTokenCount",
    "providerCacheReadTokens",
    "providerCacheWriteTokens",
    "providerContextTokens",
    "providerContextUsageTokenCount",
    "providerIncrementalTokenCount",
    "providerInputTokens",
    "providerOutputTokens",
    "providerTotalTokens",
    "requestedBudgetTokens",
    "spentTokens",
    "summaryReserveTokens",
    "textTokens",
    "thresholdTokens",
    "truePostCompactTokenCount",
    "usageCacheReadTokens",
    "usageCacheWriteTokens",
    "usageInputTokens",
    "usageOutputTokens",
    "usageReasoningTokens",
    "usageTotalTokens",
    "usedTokens",
  ].map((name) => name.toLowerCase()),
);

/** 键名是不是模型用量或预算的计数字段；是的话不算敏感键。 */
export function isTokenCountKeyName(key: string): boolean {
  return (
    TOKEN_COUNT_KEY_REGEX.test(key) ||
    CLI_TOKEN_COUNT_KEY_NAMES.has(key.replace(/[_-]/g, "").toLowerCase())
  );
}
