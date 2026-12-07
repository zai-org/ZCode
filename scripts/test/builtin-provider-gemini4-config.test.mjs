// Gemini 4 与 Google 原生协议的内置配置验收，规格见 docs/builtin-provider-maintenance/gemini-4.md。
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
const { compileModelOptionMaps } = await tsImport(
  pathToFileURL(resolve(root, "packages/model-option-map/src/option-maps.ts")).href,
  import.meta.url,
);

// 原有一项“全部已有成员与某基线 revision 完全相同”的不回归断言，每次他人改配置都要改基线
// （47 → 49 → 50 → 52），属于一次性范围检查。2026-12-04 删去，改为合并时用解析器全量比对写进 MR，
// 见 docs/builtin-provider-maintenance/validation.md。
const GEMINI4 = ["gemini-4-carbon", "gemini-4-neon", "gemini-4-hydrogen", "gemini-4-argon"];
const XHIGH_MODELS = new Set(["gemini-4-neon", "gemini-4-hydrogen"]);
const MAX_OUTPUT = 65536;
const CONTEXT_WINDOW = 1048576;
const NEW_TEMPLATES = {
  google: { after: "xai", apiType: "google-interactions", models: GEMINI4 },
  "opencode-go-google": {
    after: "opencode-go-chat",
    apiType: "google-generative-ai",
    models: ["gemini-4-argon"],
  },
  "opencode-zen-google": {
    after: "opencode-zen-chat",
    apiType: "google-generative-ai",
    models: GEMINI4,
  },
};

const readRelease = async (filename) =>
  JSON.parse(await readFile(resolve(root, "config/provider", filename), "utf8"));

const resolveInput = (template, modelId) => ({
  providerId: "custom",
  templateId: template.templateId,
  apiType: template.config.api.type,
  baseUrl: template.config.api.baseUrl,
  modelId,
});

// 求值器返回无原型对象；转成普通 JSON 后再比较最终请求体。
const finalBody = (config, reasoningLevel) =>
  JSON.parse(
    JSON.stringify(
      compileModelOptionMaps(config.optionSpecs).apply(
        {},
        { reasoningLevel, maxOutputTokens: config.optionSpecs.maxOutputTokens.max },
      ),
    ),
  );

for (const filename of ["zcode-builtin.json", "zcode-builtin.test.json"]) {
  const data = await readRelease(filename);
  const rules = decodeZCodeBuiltinRelease(data).config.modelConfigRules;
  const templates = data.config.providerConfigRules.templateRules;
  const templateIds = templates.map((t) => t.templateId);

  test(`${filename}: new Google templates sit after their anchors with the agreed members`, () => {
    for (const [templateId, expected] of Object.entries(NEW_TEMPLATES)) {
      const index = templateIds.indexOf(templateId);
      assert.equal(index, templateIds.indexOf(expected.after) + 1, templateId);
      const template = templates[index];
      assert.equal(template.config.api.type, expected.apiType);
      assert.deepEqual(template.config.builtinModelIds, expected.models);
      assert.equal(template.config.access.type, "api-key");
    }
    const openrouter = templates.find((t) => t.templateId === "openrouter");
    for (const id of GEMINI4) assert.ok(openrouter.config.builtinModelIds.includes(`google/${id}`));
  });

  test(`${filename}: Gemini 4 members resolve to the documented capabilities and final bodies`, () => {
    for (const templateId of Object.keys(NEW_TEMPLATES)) {
      const template = templates.find((t) => t.templateId === templateId);
      for (const modelId of template.config.builtinModelIds) {
        const config = rules.resolve(resolveInput(template, modelId)).toJSON();
        assert.equal(config.enabled, true, `${templateId}/${modelId}`);
        assert.equal(config.properties.contextWindow, CONTEXT_WINDOW);
        assert.equal(config.properties.supportsToolCall, true);
        assert.equal(config.properties.supportsJsonSchemaOutput, true);
        assert.equal(config.properties.supportsMidConversationSystem, false);
        assert.equal(config.properties.supportsNativeWebSearch, false);
        assert.deepEqual(config.properties.inputFormat, {
          supportsText: true,
          supportsImage: true,
          supportsVideo: true,
          supportsAudio: true,
          supportsPdf: true,
        });
        assert.equal(config.optionSpecs.maxOutputTokens.max, MAX_OUTPUT);
        const levels = XHIGH_MODELS.has(modelId)
          ? ["low", "medium", "high", "xhigh"]
          : ["low", "medium", "high"];
        assert.deepEqual(config.optionSpecs.reasoningLevel.values, levels);
        for (const level of levels) {
          const body = finalBody(config, level);
          if (template.config.api.type === "google-interactions") {
            assert.deepEqual(body, {
              generation_config: {
                thinking_level: level,
                thinking_summaries: "auto",
                max_output_tokens: MAX_OUTPUT,
              },
            });
          } else {
            assert.deepEqual(body, {
              generationConfig: {
                thinkingConfig: { thinkingLevel: level },
                maxOutputTokens: MAX_OUTPUT,
              },
            });
          }
        }
      }
    }
  });

  test(`${filename}: OpenRouter Gemini 4 members map effort on the Messages protocol`, () => {
    const openrouter = templates.find((t) => t.templateId === "openrouter");
    for (const id of GEMINI4) {
      const config = rules.resolve(resolveInput(openrouter, `google/${id}`)).toJSON();
      assert.equal(config.enabled, true);
      for (const level of config.optionSpecs.reasoningLevel.values) {
        assert.deepEqual(finalBody(config, level), {
          output_config: { effort: level },
          max_tokens: MAX_OUTPUT,
        });
      }
    }
  });

  test(`${filename}: custom providers on the Google protocols always get a complete config`, () => {
    for (const apiType of ["google-interactions", "google-generative-ai"]) {
      const config = rules
        .resolve({
          providerId: "custom",
          apiType,
          baseUrl: "https://example.com/v1beta",
          modelId: "some-future-model",
        })
        .toJSON();
      for (const level of config.optionSpecs.reasoningLevel.values) {
        assert.doesNotThrow(() => finalBody(config, level), apiType);
      }
    }
  });
}
