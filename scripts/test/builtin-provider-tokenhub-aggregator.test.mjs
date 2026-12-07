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
// revision 52：TokenHub 按聚合入口加入第三方主力型号。规格见
// docs/builtin-provider-maintenance/tokenhub-aggregator.md。
// 断言下表每个型号在对应站点存在且配置符合规格；不断言成员列表恰好如此，后续增减型号不应被它拦住。
// hy4-preview 于 2026-12-07 下线，维护者确认从两站移除。

const EFFORT = '{"reasoning_effort": reasoningLevel}';
const MINIMAX = '{"reasoning_effort": reasoningLevel, "reasoning_split": true}';
const DEEPSEEK =
  'reasoningLevel == "disabled" ? {"thinking": {"type": "disabled"}} : {"thinking": {"type": "enabled"}, "reasoning_effort": reasoningLevel}';
const MIMO = '{"thinking": {"type": reasoningLevel == "enabled" ? "enabled" : "disabled"}}';
const FIVE = ["low", "medium", "high", "xhigh", "max"];
const LHM = ["low", "high", "max"];

// [modelId, contextWindow, maxOutput, image, video, levels, map]
const spec = (cn) => [
  ...(cn ? [["minimax-m4", 1000000, 262144, true, true, FIVE, MINIMAX]] : []),
  ["minimax-m3.1-flash", 1000000, 524288, true, true, FIVE, MINIMAX],
  ["glm-5.4", 500000, 128000, true, true, LHM, EFFORT],
  ["glm-5.3", 500000, 128000, false, false, LHM, EFFORT],
  ["glm-5.3-flash", 1000000, 128000, true, true, LHM, EFFORT],
  ["glm-5.3-flashx", 1000000, 128000, true, true, LHM, EFFORT],
  ["kimi-k3.1-pro", 1000000, 131072, true, false, LHM, EFFORT],
  ["kimi-k3.1-pro-highspeed", 1000000, 131072, true, false, LHM, EFFORT],
  ["kimi-k3", 1000000, 131072, cn, false, LHM, EFFORT],
  ["deepseek-v4.1-flash", 1000000, 384000, true, false, ["disabled", ...LHM], DEEPSEEK],
  ["deepseek-v4-pro", 1000000, 384000, false, false, ["disabled", ...LHM], DEEPSEEK],
  ["mimo-v2.6-pro", 1000000, 131072, true, true, ["disabled", "enabled"], MIMO],
  ["mimo-v2.6-flash", 1000000, 131072, true, true, ["disabled", "enabled"], MIMO],
  [
    cn ? "step-5" : "step-5-preview",
    1000000,
    64000,
    true,
    false,
    ["low", "medium", "high"],
    EFFORT,
  ],
];
const SITES = { "tencent-tokenhub-cn": true, "tencent-tokenhub-intl": false };

for (const filename of ["zcode-builtin.json", "zcode-builtin.test.json"]) {
  const data = JSON.parse(await readFile(resolve(root, "config/provider", filename), "utf8"));
  const rules = decodeZCodeBuiltinRelease(data).config.modelConfigRules;
  const template = (d, id) =>
    d.config.providerConfigRules.templateRules.find((t) => t.templateId === id);

  for (const [templateId, cn] of Object.entries(SITES)) {
    test(`${filename}: ${templateId} lists the third-party models with the documented config`, () => {
      const t = template(data, templateId);
      assert.ok(!t.config.builtinModelIds.includes("hy4-preview"));
      const input = {
        providerId: "custom",
        templateId,
        apiType: t.config.api.type,
        baseUrl: t.config.api.baseUrl,
      };
      for (const [modelId, ctx, out, image, video, levels, map] of spec(cn)) {
        const where = `${templateId} / ${modelId}`;
        assert.ok(t.config.builtinModelIds.includes(modelId), where);
        const r = rules.resolve({ ...input, modelId }).toJSON();
        assert.equal(r.enabled, true, where);
        assert.equal(r.properties.contextWindow, ctx, where);
        assert.deepEqual(
          r.properties.inputFormat,
          {
            supportsText: true,
            supportsImage: image,
            supportsVideo: video,
            supportsAudio: false,
            supportsPdf: false,
          },
          where,
        );
        assert.equal(r.properties.supportsToolCall, true, where);
        assert.equal(r.properties.supportsJsonSchemaOutput, false, where);
        assert.equal(r.properties.supportsNativeWebSearch, false, where);
        assert.deepEqual(r.optionSpecs.reasoningLevel.values, levels, where);
        assert.equal(r.optionSpecs.reasoningLevel.map, map, where);
        assert.equal(r.optionSpecs.maxOutputTokens.max, out, where);
      }
    });
  }
}
