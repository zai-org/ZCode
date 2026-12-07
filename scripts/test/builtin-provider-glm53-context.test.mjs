import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { tsImport } from "tsx/esm/api";

const root = resolve(import.meta.dirname, "../..");
const { decodeZCodeBuiltinRelease } = await tsImport(
  pathToFileURL(resolve(root, "packages/provider-node/src/zcode-builtin-release.ts")).href,
  import.meta.url,
);
// revision 50：维护者确认 GLM-5.3 标准版上下文为 500,000，所有入口相同；Flash / FlashX 不在范围内。
// 只断言“GLM-5.3 出现在哪里都成立”的不变量，不断言哪些入口有它。某次改动只动了哪些入口，
// 用交付时的全量比对写进 MR 证据，不写成永久测试（曾两次误拦合理的后续改动）。
const GLM53_CONTEXT_WINDOW = 500000;
const isGlm53 = (modelId) => /^glm-5\.3$/i.test(modelId.split("/").at(-1));

const entriesOf = (data) => {
  const pc = data.config.providerConfigRules;
  return [
    ...pc.templateRules.map((t) => ({
      id: t.templateId,
      input: {
        providerId: "custom",
        templateId: t.templateId,
        apiType: t.config.api.type,
        baseUrl: t.config.api.baseUrl,
      },
      models: t.config.builtinModelIds,
    })),
    ...pc.providerRules.map((p) => ({
      id: p.providerId,
      input: {
        providerId: p.providerId,
        apiType: p.config.api?.type,
        baseUrl: p.config.api?.baseUrl,
      },
      models: p.config.builtinModelIds,
    })),
  ];
};

for (const filename of ["zcode-builtin.json", "zcode-builtin.test.json"]) {
  const data = JSON.parse(await readFile(resolve(root, "config/provider", filename), "utf8"));
  const rules = decodeZCodeBuiltinRelease(data).config.modelConfigRules;

  test(`${filename}: every built-in GLM-5.3 resolves to 500k`, () => {
    let found = 0;
    for (const e of entriesOf(data)) {
      for (const modelId of e.models.filter(isGlm53)) {
        found++;
        const actual = rules.resolve({ ...e.input, modelId }).toJSON();
        assert.equal(actual.properties.contextWindow, GLM53_CONTEXT_WINDOW, `${e.id} / ${modelId}`);
      }
    }
    assert.ok(found > 0);
  });

  test(`${filename}: prefixed GLM-5.3 gets 500k; Flash variants keep 1M`, () => {
    const input = {
      providerId: "custom",
      apiType: "anthropic-messages",
      baseUrl: "https://example.com/api",
    };
    for (const modelId of ["glm-5.3", "vendor/GLM-5.3"]) {
      assert.equal(rules.resolve({ ...input, modelId }).toJSON().properties.contextWindow, 500000);
    }
    for (const modelId of ["GLM-5.3-Flash", "glm-5.3-flashx", "vendor/glm-5.3-flash"]) {
      assert.equal(rules.resolve({ ...input, modelId }).toJSON().properties.contextWindow, 1000000);
    }
  });
}
