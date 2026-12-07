import { join } from "node:path";
import { clearAppData } from "#e2e/helpers/desktop-app";
import {
  prepareV4ConversationE2E,
  sendV4Prompt,
  waitForV4Pane,
} from "#e2e/helpers/v4-conversation";

// MCT01：同一条已渲染消息里的代码块，深浅主题切换后必须跟着换配色。
// 覆盖两条路径：应用内手动换肤（store.setTheme）和主题设为「跟随系统」后系统外观切换
// （用 Electron nativeTheme.themeSource 模拟系统外观，renderer 会收到 prefers-color-scheme 变化）。
// 换色必须原地完成：用户单独切换的代码块换行、已打开的 Mermaid 大图在每一步都要保持。
const MARKER = "E2E_MESSAGE_CODE_THEME";
const TOKEN_TEXT = "greetingMessage";
// WCAG AA 正文对比度下限；配色停在另一主题时，代码文字和卡片背景的对比度会远低于它。
const MIN_CONTRAST = 4.5;
const TS_WRAP_BUTTON = '[data-language="ts"] button[aria-pressed]';
const MERMAID_PREVIEW_BUTTON = '[data-language="mermaid"] button:not([disabled])';
const OPEN_DIALOG = '[role="dialog"][data-state="open"]';

type Scheme = "light" | "dark";
type CodeProbe = {
  found: boolean;
  rootDark: boolean;
  tokenColor: string;
  background: string;
  contrast: number;
  tokenIsLight: boolean;
};

describe("消息代码块跟随深浅主题", () => {
  after(async () => {
    await browser.electron.execute((electron) => {
      electron.nativeTheme.themeSource = "system";
    });
    await clearAppData();
  });

  it("MCT01: 同一条消息浅→深→浅，手动换肤与跟随系统两条路径代码块都换配色", async () => {
    await prepareV4ConversationE2E();
    await sendV4Prompt(`${MARKER}: Reply with a TypeScript code block.`);
    await waitForV4Pane(
      (pane) => !pane.canStop && pane.timelineText.includes(`${MARKER}_DONE`),
      "代码块主题夹具未完成",
      60_000,
    );

    // 先制造两份只存在于代码块组件里的交互状态：TS 块切换换行、打开 Mermaid 大图。
    const wrapButton = await browser.$(TS_WRAP_BUTTON);
    await wrapButton.waitForClickable();
    const initialWrapPressed = await wrapButton.getAttribute("aria-pressed");
    await wrapButton.click();
    const expectedWrapPressed = initialWrapPressed === "true" ? "false" : "true";
    await browser.waitUntil(
      async () => (await wrapButton.getAttribute("aria-pressed")) === expectedWrapPressed,
      { timeout: 5_000, timeoutMsg: "代码块换行开关没有切换" },
    );
    const previewButton = await browser.$(MERMAID_PREVIEW_BUTTON);
    await previewButton.waitForClickable({ timeout: 20_000 });
    await previewButton.click();
    await browser.$(OPEN_DIALOG).waitForDisplayed({ timeout: 10_000 });
    const expectInteractiveStateKept = async (step: string, scheme: Scheme) => {
      // 换色后大图要保持打开，且图里的文字明暗跟随主题（深色主题浅字、浅色主题深字）。
      let last: {
        wrapPressed: string | null;
        previewOpen: boolean;
        labelLuminance: number | null;
      } = { wrapPressed: null, previewOpen: false, labelLuminance: null };
      try {
        await browser.waitUntil(
          async () => {
            last = await browser.execute(
              (wrapSelector, dialogSelector) => {
                const dialog = document.querySelector(dialogSelector);
                let labelLuminance: number | null = null;
                const label = Array.from(
                  dialog?.querySelectorAll<Element>('[role="img"] svg *') ?? [],
                ).find(
                  (element) =>
                    element.childElementCount === 0 && element.textContent?.trim() === "Light",
                );
                if (label) {
                  const style = getComputedStyle(label);
                  const color = label instanceof SVGElement ? style.fill : style.color;
                  const match = color.match(/rgba?\(([^)]+)\)/);
                  if (match) {
                    const [r, g, b] = match[1]!
                      .split(/[,\s/]+/)
                      .filter(Boolean)
                      .map(Number);
                    const channel = (v: number) => {
                      const c = v / 255;
                      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
                    };
                    labelLuminance =
                      0.2126 * channel(r!) + 0.7152 * channel(g!) + 0.0722 * channel(b!);
                  }
                }
                return {
                  wrapPressed:
                    document.querySelector(wrapSelector)?.getAttribute("aria-pressed") ?? null,
                  previewOpen: Boolean(dialog),
                  labelLuminance,
                };
              },
              TS_WRAP_BUTTON,
              OPEN_DIALOG,
            );
            return (
              last.wrapPressed === expectedWrapPressed &&
              last.previewOpen &&
              last.labelLuminance !== null &&
              (scheme === "dark" ? last.labelLuminance > 0.5 : last.labelLuminance < 0.2)
            );
          },
          { timeout: 10_000, interval: 250 },
        );
      } catch (error) {
        throw new Error(
          `MCT01 ${step} 期望换行=${expectedWrapPressed}、大图打开且文字为${scheme}配色，最后一次探测：${JSON.stringify(last)}`,
          { cause: error },
        );
      } finally {
        if (process.env.ZCODE_E2E_ARTIFACT_DIR) {
          await browser.saveScreenshot(
            join(
              process.env.ZCODE_E2E_ARTIFACT_DIR,
              `message-code-block-theme-${step}-${scheme}-preview.png`,
            ),
          );
        }
      }
    };

    // 路径一：应用手动换肤。
    for (const [step, theme, scheme] of [
      ["manual-1", "zai-light", "light"],
      ["manual-2", "zai-dark", "dark"],
      ["manual-3", "zai-light", "light"],
    ] as const) {
      await setAppTheme(theme);
      await expectCodeBlockFollows(scheme, step);
      await expectInteractiveStateKept(step, scheme);
    }

    // 路径二：主题设为跟随系统，再切系统外观。
    await setAppTheme("system");
    // 应用会把「跟随系统」异步同步到 nativeTheme.themeSource = "system"；
    // 等它落定后再模拟系统外观，避免被应用的同步覆盖。
    await browser.waitUntil(
      async () =>
        (await browser.electron.execute((electron) => electron.nativeTheme.themeSource)) ===
        "system",
      { timeout: 10_000, timeoutMsg: "跟随系统未同步到 nativeTheme" },
    );
    for (const [step, scheme] of [
      ["system-1", "light"],
      ["system-2", "dark"],
      ["system-3", "light"],
    ] as const) {
      await browser.electron.execute((electron, source) => {
        electron.nativeTheme.themeSource = source;
      }, scheme);
      await browser.waitUntil(
        async () =>
          (await browser.execute(
            () => window.matchMedia("(prefers-color-scheme: dark)").matches,
          )) ===
          (scheme === "dark"),
        { timeout: 10_000, timeoutMsg: `系统外观未切到 ${scheme}` },
      );
      await expectCodeBlockFollows(scheme, step);
      await expectInteractiveStateKept(step, scheme);
    }
  }).timeout(180_000);
});

async function setAppTheme(theme: string) {
  await browser.execute((next) => {
    const actions = (
      window as typeof window & {
        __testActions?: { setTheme: (theme: string) => void };
      }
    ).__testActions;
    if (!actions) throw new Error("Missing presentation actions");
    actions.setTheme(next);
  }, theme);
}

async function expectCodeBlockFollows(scheme: Scheme, step: string) {
  let last: CodeProbe | undefined;
  try {
    await browser.waitUntil(
      async () => {
        last = await probeCodeBlock();
        return (
          last.found &&
          last.rootDark === (scheme === "dark") &&
          last.tokenIsLight === (scheme === "dark") &&
          last.contrast >= MIN_CONTRAST
        );
      },
      { timeout: 10_000, interval: 250 },
    );
  } catch (error) {
    // waitUntil 超时只会报「timed out」；带上步骤、目标明暗和最后一次探测结果，
    // 区分「没找到 token」和「找到了但配色/对比度不对」。
    throw new Error(`MCT01 ${step} 期望 ${scheme}，最后一次探测：${JSON.stringify(last ?? null)}`, {
      cause: error,
    });
  } finally {
    if (process.env.ZCODE_E2E_ARTIFACT_DIR) {
      await browser.saveScreenshot(
        join(process.env.ZCODE_E2E_ARTIFACT_DIR, `message-code-block-theme-${step}-${scheme}.png`),
      );
    }
  }
}

async function probeCodeBlock(): Promise<CodeProbe> {
  return browser.execute((tokenText) => {
    const empty = {
      found: false,
      rootDark: document.documentElement.classList.contains("dark"),
      tokenColor: "",
      background: "",
      contrast: 0,
      tokenIsLight: false,
    };
    // @pierre/diffs 把代码渲染在 shadow root 里，要穿透查找。
    const findToken = (root: ParentNode): HTMLElement | null => {
      const walker = document.createTreeWalker(root as Node, NodeFilter.SHOW_ELEMENT);
      let node = walker.currentNode as Element | null;
      while (node) {
        const element = node as HTMLElement;
        if (element.childElementCount === 0 && element.textContent?.trim() === tokenText) {
          return element;
        }
        if (element.shadowRoot) {
          const inner = findToken(element.shadowRoot);
          if (inner) return inner;
        }
        node = walker.nextNode() as Element | null;
      }
      return null;
    };
    const token = findToken(document.body);
    if (!token) return empty;
    const parse = (value: string) => {
      const match = value.match(/rgba?\(([^)]+)\)/);
      if (!match) return null;
      const [r, g, b, a = "1"] = match[1]!.split(/[,\s/]+/).filter(Boolean);
      return { r: Number(r), g: Number(g), b: Number(b), a: Number(a) };
    };
    const luminance = (c: { r: number; g: number; b: number }) => {
      const channel = (v: number) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * channel(c.r) + 0.7152 * channel(c.g) + 0.0722 * channel(c.b);
    };
    // 沿祖先链（含 shadow host）找第一个不透明背景，作为代码文字实际落在上面的底色。
    let background = "";
    let current: Node | null = token;
    while (current) {
      if (current instanceof HTMLElement) {
        const bg = getComputedStyle(current).backgroundColor;
        const parsed = parse(bg);
        if (parsed && parsed.a > 0.5) {
          background = bg;
          break;
        }
      }
      const parent: Node | null = current.parentNode;
      current = parent instanceof ShadowRoot ? parent.host : parent;
    }
    const tokenColor = getComputedStyle(token).color;
    const fg = parse(tokenColor);
    const bg = parse(background);
    if (!fg || !bg) return { ...empty, found: true, tokenColor, background };
    const lf = luminance(fg);
    const lb = luminance(bg);
    const contrast = (Math.max(lf, lb) + 0.05) / (Math.min(lf, lb) + 0.05);
    return {
      found: true,
      rootDark: document.documentElement.classList.contains("dark"),
      tokenColor,
      background,
      contrast: Math.round(contrast * 100) / 100,
      tokenIsLight: lf > 0.18,
    };
  }, TOKEN_TEXT);
}
