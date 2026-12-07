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
// revision 52：MiniMax M4。规格见 docs/builtin-provider-maintenance/minimax-m4.md。
// 只断言“M4 出现在哪里都成立”的不变量和维护者确认的默认启用规则，不断言哪些入口有 M4；
// 某次改动的范围用交付时的全量比对写进 MR 证据，不写成永久测试。

const FIVE_LEVELS = ["low", "medium", "high", "xhigh", "max"];
const isM4 = (modelId) => /^minimax-m4$/i.test(modelId.split("/").at(-1));
const isM31Flash = (modelId) => /^minimax-m3\.1-flash$/i.test(modelId.split("/").at(-1));
const isMiniMax = (modelId) => /minimax/i.test(modelId);

// 已知入口的差异项；新入口只受通用不变量约束。
const ENTRY_DETAILS = {
  minimax: { video: true, json: false },
  "minimax-m-plan-cn": { video: true, json: false },
  openrouter: { video: true, json: true },
  // Go 目录的 M4 只列文本与图片。
  "opencode-go-messages": { video: false, json: false },
  "tencent-tokenhub-cn": { video: true, json: false },
};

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
  const entries = entriesOf(data);
  const resolveIn = (e, modelId) => rules.resolve({ ...e.input, modelId }).toJSON();

  test(`${filename}: every built-in M4 has the documented capability and cannot disable thinking`, () => {
    let found = 0;
    for (const e of entries) {
      for (const modelId of e.models.filter(isM4)) {
        found++;
        const where = `${e.id} / ${modelId}`;
        const r = resolveIn(e, modelId);
        assert.equal(r.enabled, true, where);
        assert.equal(r.properties.contextWindow, 1000000, where);
        // 原厂上限 262,144；聚合目录写得更高时也按原厂取值。
        assert.equal(r.optionSpecs.maxOutputTokens.max, 262144, where);
        assert.equal(r.properties.inputFormat.supportsImage, true, where);
        assert.equal(r.properties.inputFormat.supportsPdf, false, where);
        assert.equal(r.properties.supportsToolCall, true, where);
        // 官方：M4 的 thinking 不能关闭，disabled 返回 400。
        assert.deepEqual(r.optionSpecs.reasoningLevel.values, FIVE_LEVELS, where);
        const detail = ENTRY_DETAILS[e.id];
        if (detail) {
          assert.equal(r.properties.inputFormat.supportsVideo, detail.video, where);
          assert.equal(r.properties.supportsJsonSchemaOutput, detail.json, where);
        }
      }
    }
    assert.ok(found > 0);
  });

  test(`${filename}: where M4 or M3.1 Flash is enabled, other MiniMax models default off`, () => {
    for (const e of entries) {
      const enabled = e.models.filter((m) => isMiniMax(m) && resolveIn(e, m).enabled);
      if (!enabled.some((m) => isM4(m) || isM31Flash(m))) continue;
      assert.deepEqual(
        enabled.filter((m) => !isM4(m) && !isM31Flash(m)),
        [],
        e.id,
      );
    }
  });

  test(`${filename}: Go MiniMax lives in the Messages template`, () => {
    const find = (id) => entries.find((e) => e.id === id);
    const messages = find("opencode-go-messages");
    for (const modelId of ["minimax-m4", "minimax-m3.1-flash"]) {
      assert.equal(resolveIn(messages, modelId).enabled, true, modelId);
    }
    // Chat 中的旧成员保留以对应用户已有选择，只默认关闭。
    const chat = find("opencode-go-chat");
    assert.ok(chat.models.includes("minimax-m3.1-flash"));
    assert.equal(resolveIn(chat, "minimax-m3.1-flash").enabled, false);
  });
}
