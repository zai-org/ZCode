// Gemini 签名提取只搬运 google 命名空间的签名字段；见 docs/design/v2/model/google-gemini-protocols.md §4.3。
import { describe, expect, it } from "vitest";
import {
  extractGoogleProviderReplay,
  withoutGoogleSignature,
} from "../src/model/runner-normalization.js";

describe("extractGoogleProviderReplay", () => {
  it("keeps only Google signature fields", () => {
    expect(
      extractGoogleProviderReplay({
        google: { thoughtSignature: "sig-a", thought: true, groundingMetadata: {} },
        openai: { itemId: "item_1" },
      }),
    ).toEqual({ google: { thoughtSignature: "sig-a" } });
    expect(extractGoogleProviderReplay({ google: { signature: "sig-b" } })).toEqual({
      google: { signature: "sig-b" },
    });
  });

  it("returns undefined for other providers and empty signatures", () => {
    // Responses 的 itemId 若被回放，会改变已有协议请求；这里必须不带出。
    expect(extractGoogleProviderReplay({ openai: { itemId: "item_1" } })).toBeUndefined();
    expect(extractGoogleProviderReplay({ anthropic: { signature: "sig" } })).toBeUndefined();
    expect(extractGoogleProviderReplay({ google: { thoughtSignature: "" } })).toBeUndefined();
    expect(extractGoogleProviderReplay(undefined)).toBeUndefined();
  });
});

describe("withoutGoogleSignature", () => {
  it("removes Google signatures and keeps other namespaces and fields", () => {
    expect(
      withoutGoogleSignature({
        google: { signature: "sig", thought: true },
        anthropic: { signature: "keep" },
      }),
    ).toEqual({ google: { thought: true }, anthropic: { signature: "keep" } });
    expect(withoutGoogleSignature({ google: { thoughtSignature: "sig" } })).toBeUndefined();
  });
});
