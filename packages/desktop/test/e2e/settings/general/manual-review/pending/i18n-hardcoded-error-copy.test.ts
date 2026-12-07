// I18N-ERR-01/02：原来写死中文的报错改为按界面语言显示（MR !3884）。
// 与手机 App 对齐新增的五种语言（es-ES、pt-BR、id-ID、hi-IN、tr-TR）也逐一覆盖，不能退回英文。
// 证据层 L3：真实设置页 MCP JSON 模式 / 真实 composer paste File → eager upload 失败。
// 英文界面不能出现中文，中文界面意思不变；附件「没有可读内容」必须直接失败、不进自动重试。
// 会话 runtime 回收重连额度耗尽、反馈截图读取失败、远程 workspace bind 失败等路径在 E2E 里
// 不能稳定构造，不在本用例覆盖。
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  TID_MCP_FORM_SAVE_BUTTON,
  TID_SETTINGS_PAGE,
  TID_SETTINGS_SECTION_NAV,
  TID_TASK_SETTINGS_BUTTON,
  TID_V4_ATTACHMENT,
  testId,
} from "@zcode/shared/test-ids";
import {
  clearAppData,
  clickTestIdByDom,
  getE2EAppDataPaths,
  waitForTestIdByDom,
} from "#e2e/helpers/desktop-app";
import {
  pasteV4ComposerFileAttachment,
  prepareV4ConversationE2E,
} from "#e2e/helpers/v4-conversation";

type Locale = "zh-CN" | "en-US" | "es-ES" | "pt-BR" | "id-ID" | "hi-IN" | "tr-TR";
const LOCALES: readonly Locale[] = ["en-US", "zh-CN", "es-ES", "pt-BR", "id-ID", "hi-IN", "tr-TR"];
type I18nTestWindow = Window & {
  __testActions?: { setLocale(locale: Locale): void };
  __i18nUploadStatusLog?: Array<{ name: string; status: string | undefined }>;
};

const CASE_TIMEOUT_MS = 480_000;
const HAN = /[㐀-鿿]/u;
const paths = getE2EAppDataPaths();
const artifactDir =
  process.env.ZCODE_E2E_ARTIFACT_DIR ?? join(paths.homeDir, "i18n-hardcoded-error-copy");

const MCP_EXPECTED: Record<Locale, string> = {
  "en-US": "JSON mode can only edit one MCP server at a time",
  "zh-CN": "JSON 模式暂时只支持一次编辑一个 MCP server",
  "es-ES": "El modo JSON solo puede editar un servidor MCP a la vez",
  "pt-BR": "O modo JSON só pode editar um servidor MCP por vez",
  "id-ID": "Mode JSON hanya dapat mengedit satu server MCP dalam satu waktu",
  "hi-IN": "JSON मोड में एक बार में केवल एक MCP सर्वर संपादित किया जा सकता है",
  "tr-TR": "JSON modu aynı anda yalnızca bir MCP sunucusunu düzenleyebilir",
};
const ATTACHMENT_EXPECTED: Record<Locale, RegExp> = {
  "en-US": /Attachment i18n-unreadable-en-US\.zip has no readable content\. Please add it again\./u,
  "zh-CN": /附件 i18n-unreadable-zh-CN\.zip 缺少可读取的内容，请重新添加。/u,
  "es-ES":
    /El adjunto i18n-unreadable-es-ES\.zip no tiene contenido legible\. Vuelve a añadirlo\./u,
  "pt-BR": /O anexo i18n-unreadable-pt-BR\.zip não tem conteúdo legível\. Adicione-o novamente\./u,
  "id-ID":
    /Lampiran i18n-unreadable-id-ID\.zip tidak memiliki konten yang dapat dibaca\. Tambahkan kembali lampiran tersebut\./u,
  "hi-IN": /अटैचमेंट i18n-unreadable-hi-IN\.zip में पढ़ने लायक कोई सामग्री नहीं है। कृपया इसे फिर से जोड़ें।/u,
  "tr-TR":
    /i18n-unreadable-tr-TR\.zip adlı ekin okunabilir içeriği yok\. Lütfen eki yeniden ekleyin\./u,
};

async function setLocale(locale: Locale): Promise<void> {
  await browser.execute((value) => {
    (window as I18nTestWindow).__testActions!.setLocale(value);
  }, locale);
  await browser.waitUntil(
    async () => (await browser.execute(() => document.documentElement.lang)) === locale,
    { timeout: 10_000, timeoutMsg: `界面语言没有切到 ${locale}` },
  );
}

async function openMcpCreateForm(): Promise<void> {
  await clickTestIdByDom(TID_TASK_SETTINGS_BUTTON, { timeout: 15_000 });
  await waitForTestIdByDom(TID_SETTINGS_PAGE, { timeout: 15_000 });
  await clickTestIdByDom(testId(TID_SETTINGS_SECTION_NAV, "mcp"), { timeout: 15_000 });
  await browser.waitUntil(
    () =>
      browser.execute(() => {
        const create = document.querySelector<HTMLElement>(
          '[data-settings-create-action="settings.mcp.create.open"]',
        );
        create?.click();
        return Boolean(create);
      }),
    { timeout: 15_000, timeoutMsg: "MCP 设置页没有「添加」入口" },
  );
  await waitForTestIdByDom(TID_MCP_FORM_SAVE_BUTTON, { timeout: 15_000 });
}

async function clickModeTab(label: string): Promise<void> {
  const tab = await browser.$(`button[role="tab"]=${label}`);
  await tab.waitForClickable({ timeout: 10_000 });
  await tab.click();
}

/** 「表单」页签的文字随语言变，取 JSON 之外的那个页签。 */
async function clickFormModeTab(): Promise<void> {
  const tabs = await browser.$$('button[role="tab"]');
  for (const tab of tabs) {
    if ((await tab.getText()).trim() !== "JSON") {
      await tab.waitForClickable({ timeout: 10_000 });
      await tab.click();
      return;
    }
  }
  throw new Error("MCP 表单没有找到「表单」页签");
}

async function readMcpJsonError(): Promise<string> {
  let text = "";
  await browser.waitUntil(
    async () => {
      text = await browser.execute(() => {
        const textarea = document.querySelector("textarea.font-mono");
        const error = textarea?.parentElement?.querySelector("p.text-destructive");
        return error?.textContent?.trim() ?? "";
      });
      return text.length > 0;
    },
    { timeout: 10_000, timeoutMsg: "切回表单后 JSON 模式下没有出现错误提示" },
  );
  return text;
}

async function fillMcpJson(json: string): Promise<void> {
  const filled = await browser.execute((value) => {
    const textarea = document.querySelector<HTMLTextAreaElement>("textarea.font-mono");
    if (!textarea) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    setter?.call(textarea, value);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  }, json);
  expect(filled).toBe(true);
}

async function installUploadStatusRecorder(attachmentPrefix: string): Promise<void> {
  await browser.execute((prefix) => {
    const w = window as I18nTestWindow;
    w.__i18nUploadStatusLog = [];
    const record = () => {
      // 只看附件本体：重试按钮、进度圈等子元素的 testid 也以同一前缀开头，但没有上传状态。
      for (const node of document.querySelectorAll<HTMLElement>(
        `[data-testid^="${prefix}-"][data-upload-status]`,
      )) {
        const name = node.innerText.split("\n")[0] ?? "";
        const status = node.dataset.uploadStatus;
        const log = w.__i18nUploadStatusLog!;
        const last = [...log].reverse().find((entry) => entry.name === name);
        if (!last || last.status !== status) log.push({ name, status });
      }
    };
    new MutationObserver(record).observe(document.body, {
      attributes: true,
      attributeFilter: ["data-upload-status"],
      childList: true,
      subtree: true,
    });
    record();
  }, attachmentPrefix);
}

async function pasteUnreadableAttachment(filename: string): Promise<string> {
  // 内存里的 zip：没有本机路径，也不是文本，序列化后无可上传内容 → UnreadableAttachmentError。
  await pasteV4ComposerFileAttachment(filename, {
    base64: "UEsFBgAAAAAAAAAAAAAAAAAAAAAAAA==",
    mimeType: "application/zip",
  });
  let text = "";
  await browser.waitUntil(
    async () => {
      text = await browser.execute(
        (prefix, name) => {
          for (const node of document.querySelectorAll<HTMLElement>(
            `[data-testid^="${prefix}-"]`,
          )) {
            if (!node.innerText.includes(name) || node.dataset.uploadStatus !== "failed") continue;
            const labels = [...node.querySelectorAll("[aria-label],[title]")].map(
              (el) => `${el.getAttribute("aria-label") ?? ""} ${el.getAttribute("title") ?? ""}`,
            );
            return `${node.innerText}\n${labels.join("\n")}`;
          }
          return "";
        },
        TID_V4_ATTACHMENT,
        filename,
      );
      return text.length > 0;
    },
    { timeout: 20_000, timeoutMsg: `${filename} 没有进入上传失败状态` },
  );
  return text;
}

describe("I18N-ERR：写死的中文报错按界面语言显示", () => {
  before(async () => {
    await mkdir(artifactDir, { recursive: true });
  });

  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("I18N-ERR-01：附件没有可读内容时按语言提示，且不自动重试", async function () {
    this.timeout(CASE_TIMEOUT_MS);
    await prepareV4ConversationE2E({ skipProvider: true });
    await installUploadStatusRecorder(TID_V4_ATTACHMENT);

    for (const locale of LOCALES) {
      const filename = `i18n-unreadable-${locale}.zip`;
      await setLocale(locale);
      const text = await pasteUnreadableAttachment(filename);
      await browser.saveScreenshot(join(artifactDir, `I18N-ERR-01-${locale}.png`));
      expect(text).toMatch(ATTACHMENT_EXPECTED[locale]);
      if (locale !== "zh-CN") expect(text).not.toMatch(HAN);
      expect(text).not.toContain("unreadable-attachment:");
    }

    // 「没有可读内容」重试也只会得到同样结果：失败后不能再回到 queued/uploading。
    const log = await browser.execute(() => (window as I18nTestWindow).__i18nUploadStatusLog ?? []);
    for (const filename of LOCALES.map((locale) => `i18n-unreadable-${locale}.zip`)) {
      const statuses = log
        .filter((entry) => entry.name.includes(filename))
        .map((entry) => entry.status);
      const failedAt = statuses.indexOf("failed");
      expect(failedAt).toBeGreaterThanOrEqual(0);
      expect(statuses.slice(failedAt + 1)).toEqual([]);
      console.log(`[I18N-ERR-01] ${filename} 状态序列: ${statuses.join(" → ")}`);
    }
  });

  it("I18N-ERR-02：MCP JSON 模式结构错误按语言提示", async function () {
    this.timeout(CASE_TIMEOUT_MS);
    const twoServers = JSON.stringify(
      {
        mcpServers: {
          first: { type: "http", url: "https://example.com/a" },
          second: { type: "http", url: "https://example.com/b" },
        },
      },
      null,
      2,
    );
    for (const locale of LOCALES) {
      await setLocale(locale);
      await browser.keys("Escape");
      await openMcpCreateForm();
      await clickModeTab("JSON");
      await fillMcpJson(twoServers);
      await clickFormModeTab();
      const message = await readMcpJsonError();
      await browser.saveScreenshot(join(artifactDir, `I18N-ERR-02-${locale}.png`));
      expect(message).toBe(MCP_EXPECTED[locale]);
      if (locale !== "zh-CN") expect(message).not.toMatch(HAN);
    }
  });
});
