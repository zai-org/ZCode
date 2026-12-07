import { afterEach, describe, expect, it, vi } from "vitest";
import type { HttpClientPort } from "@zcode/contracts";
import { createCodingPlanApiKeyResolver } from "../src/auth/coding-plan-api-key.js";

const DAY_MS = 24 * 60 * 60 * 1000;

afterEach(() => vi.useRealTimers());

/**
 * ZCT-2124785841883095040：本机时钟比服务端快 24 小时，服务端按真实时间签发的
 * PAT（expiresAt = 服务端签发时刻 + expiresIn）在本机看来已经过期，每次签发都被判
 * project_token_invalid_response。本地有效期只能按「签发请求发出时刻 + expiresIn」计算。
 */
describe.each(["bigmodel", "zai"] as const)("%s PAT 本机时钟偏差", (family) => {
  function fixture(options: { serverNowMs: () => number; issueDelayMs?: number }) {
    let issues = 0;
    const request = vi.fn(async ({ url }: { url: string }) => {
      let data: unknown;
      if (url.endsWith("getCustomerInfo"))
        data = { organizations: [{ organizationId: "org", projects: [{ projectId: "project" }] }] };
      else if (url.endsWith("api_keys")) data = [{ apiKey: "key", name: "zcode-api-key" }];
      else {
        issues++;
        // 签发耗时由测试控制：本机时钟在请求期间前进，服务端时钟同步前进。
        if (options.issueDelayMs) vi.setSystemTime(Date.now() + options.issueDelayMs);
        data = {
          accessToken: `pat-${issues}`,
          tokenType: "Bearer",
          expiresIn: 600,
          expiresAt: Math.floor(options.serverNowMs() / 1000) + 600,
        };
      }
      return { status: 200, body: new TextEncoder().encode(JSON.stringify({ code: 0, data })) };
    });
    const observe = vi.fn();
    const resolver = createCodingPlanApiKeyResolver({
      httpClient: { request } as unknown as HttpClientPort,
      observe,
    });
    return { resolver, observe, issues: () => issues };
  }
  const input = { family, accessToken: "oauth", accountIdentity: "user" };

  it("本机偏快 24 小时仍接受新签发的 PAT，并按相对有效期缓存与刷新", async () => {
    vi.useFakeTimers();
    const localStart = Date.now();
    vi.setSystemTime(localStart + DAY_MS);
    const f = fixture({ serverNowMs: () => Date.now() - DAY_MS });

    await expect(f.resolver.resolve(input)).resolves.toBe("pat-1");
    // 提前 120 秒加最多 60 秒抖动刷新：420 秒内必须命中缓存。
    vi.setSystemTime(localStart + DAY_MS + 419_000);
    await expect(f.resolver.resolve(input)).resolves.toBe("pat-1");
    expect(f.issues()).toBe(1);
    // 超过 480 秒必然进入刷新，新 PAT 同样按相对有效期接受。
    vi.setSystemTime(localStart + DAY_MS + 481_000);
    await expect(f.resolver.resolve(input)).resolves.toBe("pat-2");
    expect(f.issues()).toBe(2);
    expect(
      f.observe.mock.calls.some(([event]) => event.code === "project_token_invalid_response"),
    ).toBe(false);
  });

  it("本机偏慢 24 小时同样按相对有效期过期，不会延长使用", async () => {
    vi.useFakeTimers();
    const localStart = Date.now();
    const f = fixture({ serverNowMs: () => Date.now() + DAY_MS });

    await expect(f.resolver.resolve(input)).resolves.toBe("pat-1");
    vi.setSystemTime(localStart + 600_000);
    await expect(f.resolver.resolve(input)).resolves.toBe("pat-2");
    expect(f.issues()).toBe(2);
  });

  it("签发耗时超过 expiresIn 时仍按无效响应拒绝", async () => {
    vi.useFakeTimers();
    const f = fixture({ serverNowMs: () => Date.now(), issueDelayMs: 601_000 });

    await expect(f.resolver.resolve(input)).rejects.toThrow(/^project_token_invalid_response$/);
  });
});
