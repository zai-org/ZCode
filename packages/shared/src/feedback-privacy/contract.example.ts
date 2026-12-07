import { isTokenCountKeyName, redactDiagnosticLogText, redactFeedbackText } from "./contract.js";

// 模型请求/回复原文（CLI rollout）：凭据和正文删除，用量计数与开关保留，便于排查压缩和额度问题。
export const diagnosticLogExample: string = redactFeedbackText(
  JSON.stringify({ apiKey: "sk-example", inputTokens: 812345, hasAccessToken: false }),
  { diagnostic: true },
);

// 计数键白名单逐个列出：用量计数是计数键，refreshTokens 这类凭据名不是。
export const tokenCountKeyExample: readonly boolean[] = [
  isTokenCountKeyName("usageInputTokens"),
  isTokenCountKeyName("refreshTokens"),
];

// 上传包日志：与手动导出同一套脱敏，只删凭据，保留 message 和 URL 路径；缺 END 的私钥只删到本行末尾。
export const uploadLogExample: string = redactDiagnosticLogText(
  [
    JSON.stringify({ message: "GET https://api.example.com/v1/chat?access_token=abc", token: "x" }),
    // 使用 FAKE_SECRET 占位标记测试缺 END 的单行私钥头脱敏，避免触发开源私钥门禁。
    "-----BEGIN RSA PRIVATE KEY----- FAKE_SECRET truncated",
    "[2026-12-01 19:38:37.000] [info] next line kept",
  ].join("\n"),
);
