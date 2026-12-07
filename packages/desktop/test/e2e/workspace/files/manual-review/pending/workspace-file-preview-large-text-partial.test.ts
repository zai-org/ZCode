import { mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  TID_PREVIEW_PANE,
  TID_PREVIEW_PANE_PARTIAL_BANNER,
  TID_PREVIEW_PANE_PARTIAL_BANNER_OPEN,
  TID_PREVIEW_PANE_PARTIAL_HINT,
  TID_WORKSPACE_FILE_TREE_PANEL,
  TID_WORKSPACE_FILE_TREE_ROW,
  testId,
} from "@zcode/shared/test-ids";
import {
  DEFAULT_WORKSPACE,
  clearAppData,
  waitForDefaultWorkspaceReady,
  waitForTestIdByDom,
} from "#e2e/helpers/desktop-app";
import { openProjectFileTree } from "#e2e/helpers/project-sidebar";

/**
 * 大文本文件预览：512 KB 以内完整显示；超过时只显示前 512 KB 的完整行，顶栏「打开」左边用警告色提示，
 * 内容最后面有警告横条，横条「打开」与顶栏「打开」执行同一个动作。
 * spec：docs/ui/preview-pane.md「通用渲染规则」。
 *
 * 对照截图（可选）：设置 ZCODE_E2E_PREVIEW_SHOT_DIR 后，800 KB 用例按 2 倍清晰度、深浅主题各截顶部和
 * 滚到底部两张，文件名为 <前缀>-top-<主题>.png / <前缀>-bottom-<主题>.png，前缀取
 * ZCODE_E2E_PREVIEW_SHOT_PREFIX（默认 after）。
 */
const PREVIEW_LIMIT_BYTES = 512 * 1024;
const LAST_LINE_MARKER = "E2E_PREVIEW_LAST_LINE";
const CASE_ROOT = join(DEFAULT_WORKSPACE, "E2E_LARGE_TEXT_PREVIEW");
const FULL_FILE_NAME = "e2e_large_preview_full.py";
const PARTIAL_FILE_NAME = "e2e_large_preview_partial.txt";
const SVG_FILE_NAME = "e2e_large_preview_partial.svg";
const FULL_FILE = join(CASE_ROOT, FULL_FILE_NAME);
const PARTIAL_FILE = join(CASE_ROOT, PARTIAL_FILE_NAME);
const SVG_FILE = join(CASE_ROOT, SVG_FILE_NAME);
const ARTIFACT_DIR = ".e2e-artifacts";
const SCREENSHOT_WIDTH = 1440;
const SCREENSHOT_HEIGHT = 900;
// 窄面板时顶栏行的宽度：放得下「打开」和文件名，放不下完整提示。
const NARROW_HEADER_WIDTH = 420;
const SHOT_DIR = process.env.ZCODE_E2E_PREVIEW_SHOT_DIR?.trim() || null;
const SHOT_PREFIX = process.env.ZCODE_E2E_PREVIEW_SHOT_PREFIX?.trim() || "after";

interface CodeLinesSnapshot {
  ready: boolean;
  count: number;
  maxLine: number;
  contiguous: boolean;
  firstText: string;
  lastText: string;
  hasReplacementChar: boolean;
  hasMarker: boolean;
  lastLineVisible: boolean;
  tooLargeText: string;
}

/** 约 400 KB、1 万多行的 Python 文件，末行带唯一标记。 */
function buildFullFile(): { content: string; lineCount: number } {
  const lines: string[] = [];
  for (let index = 1; index <= 11000; index += 1) {
    lines.push(`value_${String(index).padStart(5, "0")} = "${"abcdefghij".repeat(2)}"`);
  }
  lines.push(`# ${LAST_LINE_MARKER}`);
  return { content: `${lines.join("\n")}\n`, lineCount: lines.length };
}

/**
 * 约 800 KB 的中英混排文本。首行补 ASCII 前缀，让 512 KB 边界落在多字节字符中间，
 * 用来证明结尾不会出现被截断字符解码出的 U+FFFD。
 */
function buildPartialFile(): {
  content: string;
  expectedLineCount: number;
  expectedLastLine: string;
} {
  const lines: string[] = [];
  for (let index = 1; index <= 11000; index += 1) {
    lines.push(`第${String(index).padStart(5, "0")}行：多字节字符预览边界测试，中文内容 ABC 结束`);
  }
  lines.push(LAST_LINE_MARKER);
  for (let prefix = 0; prefix < 4; prefix += 1) {
    const content = `${"x".repeat(prefix)}${lines.join("\n")}\n`;
    const bytes = Buffer.from(content, "utf-8");
    // UTF-8 续字节取值 0x80–0xBF：边界处的字节是续字节，说明前 512 KB 在多字节字符中间被切开。
    const boundaryByte = bytes[PREVIEW_LIMIT_BYTES]!;
    if (boundaryByte < 0x80 || boundaryByte > 0xbf) continue;
    const head = bytes.subarray(0, PREVIEW_LIMIT_BYTES);
    const visible = head.subarray(0, head.lastIndexOf(0x0a) + 1).toString("utf-8");
    const visibleLines = visible.split("\n");
    visibleLines.pop();
    return {
      content,
      expectedLineCount: visibleLines.length,
      expectedLastLine: visibleLines.at(-1)!,
    };
  }
  throw new Error("无法构造 512 KB 边界落在多字节字符中间的文件");
}

/** 约 700 KB 的合法 SVG，末尾带标记注释；前 512 KB 是不完整的 XML。 */
function buildLargeSvg(): string {
  const lines = ['<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="1000">'];
  for (let index = 0; index < 12000; index += 1) {
    lines.push(
      `  <rect x="${index % 1000}" y="${Math.floor(index / 12)}" width="1" height="1" fill="#336699"/>`,
    );
  }
  lines.push(`  <!-- ${LAST_LINE_MARKER} -->`, "</svg>");
  return `${lines.join("\n")}\n`;
}

describe("工作区大文本文件预览 E2E", () => {
  const fullFile = buildFullFile();
  const partialFile = buildPartialFile();
  const largeSvg = buildLargeSvg();

  before(async () => {
    await rm(CASE_ROOT, { recursive: true, force: true });
    await mkdir(CASE_ROOT, { recursive: true });
    await mkdir(ARTIFACT_DIR, { recursive: true });
    // 两个文件都在首次打开文件树前写好：文件树搜索复用已建立的工作区文件索引，
    // 之后新建的文件不保证立即出现在搜索结果里。
    await writeFile(FULL_FILE, fullFile.content, "utf-8");
    await writeFile(PARTIAL_FILE, partialFile.content, "utf-8");
    await writeFile(SVG_FILE, largeSvg, "utf-8");
  });

  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
    await rm(CASE_ROOT, { recursive: true, force: true });
  });

  it("512 KB 以内的文件完整显示，顶栏没有部分显示提示", async function () {
    this.timeout(240000);
    const { content, lineCount } = fullFile;
    expect(Buffer.byteLength(content)).toBeLessThan(PREVIEW_LIMIT_BYTES);

    await waitForDefaultWorkspaceReady(30000);
    const timing = await openFileAndWaitForLines(FULL_FILE, FULL_FILE_NAME, lineCount);
    await writeFile(
      join(ARTIFACT_DIR, "large-text-preview-full-timing.json"),
      JSON.stringify({ file: FULL_FILE_NAME, bytes: Buffer.byteLength(content), ...timing }),
    );

    const snapshot = await readCodeLines(true);
    expect(snapshot.count).toBe(lineCount);
    expect(snapshot.maxLine).toBe(lineCount);
    expect(snapshot.contiguous).toBe(true);
    expect(snapshot.hasMarker).toBe(true);
    expect(snapshot.lastText).toContain(LAST_LINE_MARKER);
    expect(snapshot.lastLineVisible).toBe(true);
    expect(await readPartialHint()).toBeNull();
    // 滚到底（readCodeLines(true) 已滚动）也没有部分显示警告横条。
    expect(await readPartialBanner()).toBeNull();
  });

  it("超过 512 KB 只显示前部分完整行，顶栏「打开」左边提示", async function () {
    this.timeout(240000);
    const { content, expectedLineCount, expectedLastLine } = partialFile;
    expect(Buffer.byteLength(content)).toBeGreaterThan(PREVIEW_LIMIT_BYTES);

    const timing = await openFileAndWaitForLines(PARTIAL_FILE, PARTIAL_FILE_NAME, null);
    // 截图先于断言：同一用例在修改前的版本上运行时，也能留下对照图。
    await setViewportOverride({ width: SCREENSHOT_WIDTH, height: SCREENSHOT_HEIGHT, scale: 2 });
    try {
      await captureViewport("large-text-preview-partial@2x");
    } finally {
      await setViewportOverride(null);
    }
    if (SHOT_DIR) await captureThemeComparisonShots(SHOT_DIR, SHOT_PREFIX);

    await browser.waitUntil(async () => (await readCodeLines(false)).count >= expectedLineCount, {
      timeout: 60000,
      interval: 200,
      timeoutMsg: `部分显示的文件没有渲染出 ${expectedLineCount} 行`,
    });
    await writeFile(
      join(ARTIFACT_DIR, "large-text-preview-partial-timing.json"),
      JSON.stringify({ file: PARTIAL_FILE_NAME, bytes: Buffer.byteLength(content), ...timing }),
    );

    const snapshot = await readCodeLines(true);
    expect(snapshot.tooLargeText).toBe("");
    expect(snapshot.firstText.trimEnd()).toBe(content.slice(0, content.indexOf("\n")));
    expect(snapshot.count).toBe(expectedLineCount);
    expect(snapshot.maxLine).toBe(expectedLineCount);
    expect(snapshot.contiguous).toBe(true);
    expect(snapshot.lastText.trimEnd()).toBe(expectedLastLine);
    expect(snapshot.hasReplacementChar).toBe(false);
    expect(snapshot.hasMarker).toBe(false);
    expect(snapshot.lastLineVisible).toBe(true);

    // 布局检查都在固定视口下做，不依赖测试机窗口的实际大小。
    try {
      // 1440 宽：提示完整可见（不只是存在于 DOM），在「打开」左边，文件名也完整可见。
      await setViewportOverride({ width: SCREENSHOT_WIDTH, height: SCREENSHOT_HEIGHT, scale: 2 });
      const hint = await waitForPartialHintLayout(
        (layout) => layout.width > 0 && !layout.truncated,
      );
      expect(hint.text).toContain("512 KB");
      expect(hint.className).toContain("text-warning");
      expect(hint.title.length).toBeGreaterThan(hint.text.length);
      expect(hint.leftOfOpenButton).toBe(true);
      expect(hint.openButtonFullyVisible).toBe(true);
      expect(hint.fileNameVisible).toBe(true);

      // 窄面板：窗口变窄时右侧面板会整体收起，无法用窗口宽度模拟窄面板；这里直接把顶栏行限制到
      // NARROW_HEADER_WIDTH，检查顶栏自身的收缩优先级：提示先省略，「打开」和文件名仍完整可见。
      await setPreviewHeaderMaxWidth(NARROW_HEADER_WIDTH);
      try {
        const narrowHint = await waitForPartialHintLayout((layout) => layout.truncated);
        await captureViewport("large-text-preview-partial-narrow@2x");
        console.log(`[e2e][large-text-preview] narrow layout ${JSON.stringify(narrowHint)}`);
        expect(narrowHint.width).toBeGreaterThan(0);
        expect(narrowHint.leftOfOpenButton).toBe(true);
        expect(narrowHint.openButtonFullyVisible).toBe(true);
        expect(narrowHint.fileNameVisible).toBe(true);
      } finally {
        await setPreviewHeaderMaxWidth(null);
      }
    } finally {
      await setViewportOverride(null);
    }

    // 内容底部警告横条：滚到底才看到，接在最后一行代码之后，不是代码行。
    await readCodeLines(true);
    const banner = await waitForPartialBanner((layout) => layout.visibleInContainer);
    expect(banner.text).toMatch(/文件超过预览上限|exceeds the preview limit/);
    expect(banner.belowLastLine).toBe(true);
    expect(banner.hasOpenButton).toBe(true);
    await assertBannerOpenMatchesHeaderOpen(await realpath(PARTIAL_FILE));
  });

  it("超过 512 KB 的 SVG 渲染预览仍整页提示过大，切到代码视图才显示前部分", async function () {
    this.timeout(240000);
    expect(Buffer.byteLength(largeSvg)).toBeGreaterThan(PREVIEW_LIMIT_BYTES);

    await openFileAndWaitForLines(SVG_FILE, SVG_FILE_NAME, null);
    // SVG 默认是渲染预览模式：截断的 XML 无法渲染，必须是整页过大提示，不能是破图，顶栏也不提示部分显示。
    const previewSnapshot = await readCodeLines(false);
    expect(previewSnapshot.ready).toBe(false);
    expect(previewSnapshot.tooLargeText).toContain("512 KB");
    expect(await readPartialHint()).toBeNull();
    expect(await readPartialBanner()).toBeNull();
    expect(await visiblePaneHasImage()).toBe(false);

    await switchSvgViewToCode();
    await browser.waitUntil(async () => (await readCodeLines(false)).ready, {
      timeout: 60000,
      interval: 200,
      timeoutMsg: "SVG 切到代码视图后没有渲染出代码行",
    });
    const codeSnapshot = await readCodeLines(true);
    expect(codeSnapshot.firstText.trimEnd()).toBe(largeSvg.slice(0, largeSvg.indexOf("\n")));
    expect(codeSnapshot.contiguous).toBe(true);
    expect(codeSnapshot.hasMarker).toBe(false);
    expect(codeSnapshot.hasReplacementChar).toBe(false);
    const hint = await waitForPartialHintLayout((layout) => layout.width > 0);
    expect(hint.text).toContain("512 KB");
    expect(hint.leftOfOpenButton).toBe(true);
    const banner = await waitForPartialBanner((layout) => layout.visibleInContainer);
    expect(banner.belowLastLine).toBe(true);
  });
});

/** 当前可见预览面板里是否有 <img>（SVG 渲染预览会把内容交给 img）。 */
async function visiblePaneHasImage(): Promise<boolean> {
  return browser.execute((paneTestId) => {
    const pane = [...document.querySelectorAll<HTMLElement>(`[data-testid="${paneTestId}"]`)].find(
      (element) => element.getClientRects().length > 0,
    );
    return Boolean(pane?.querySelector("img[src^='data:image/svg']"));
  }, TID_PREVIEW_PANE);
}

/** 经预览顶栏「打开」右侧的下拉，把 SVG 视图切到「代码」。 */
async function switchSvgViewToCode() {
  // 预览顶栏 portal 到文件面板头部，不在 preview-pane 节点内；应用顶栏也有同名下拉按钮。
  // 从面包屑末段文件名往上找最近的、含「打开」下拉的祖先，给这个按钮打标记。
  const marked = await browser.execute((fileName) => {
    const triggerSelector = 'button[aria-label="选择打开方式"], button[aria-label="Choose app"]';
    const labels = [...document.querySelectorAll<HTMLElement>("span.truncate")].filter(
      (element) => element.getClientRects().length > 0 && element.textContent?.trim() === fileName,
    );
    for (const label of labels) {
      let node: HTMLElement | null = label;
      for (let depth = 0; node && depth < 6; depth += 1) {
        const trigger = node.querySelector<HTMLElement>(triggerSelector);
        if (trigger) {
          trigger.setAttribute("data-e2e-svg-view-trigger", "");
          return true;
        }
        node = node.parentElement;
      }
    }
    return false;
  }, SVG_FILE_NAME);
  if (!marked) throw new Error("预览顶栏里没有「打开」下拉按钮");
  // Radix 下拉在 pointerdown 时打开，需要 WebDriver 真实点击。
  await browser.$("[data-e2e-svg-view-trigger]").click();
  await browser.waitUntil(
    async () =>
      browser.execute(() => {
        const item = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(
          (element) =>
            element.getBoundingClientRect().width > 0 &&
            ["代码", "Code"].includes(element.textContent?.trim() ?? ""),
        );
        item?.click();
        return Boolean(item);
      }),
    { timeout: 10000, timeoutMsg: "下拉菜单里没有 SVG「代码」选项" },
  );
}

async function openFileAndWaitForLines(
  filePath: string,
  fileName: string,
  expectedLineCount: number | null,
) {
  await openWorkspaceFileTree();
  await typeWorkspaceFileTreeSearch(fileName);
  await waitForWorkspaceFileTreeRow(filePath);
  const startedAt = Date.now();
  await clickWorkspaceFileTreeRow(filePath);
  await waitForTestIdByDom(TID_PREVIEW_PANE, {
    timeoutMsg: `点击文件后没有打开 PreviewPane: ${fileName}`,
  });
  // 等到第 1 行出现，或者出现整页过大提示（修改前的版本），再记录首屏耗时。
  await browser.waitUntil(
    async () => {
      const snapshot = await readCodeLines(false);
      return snapshot.ready || snapshot.tooLargeText !== "";
    },
    { timeout: 60000, interval: 100, timeoutMsg: `预览没有渲染出第 1 行: ${fileName}` },
  );
  const firstLineMs = Date.now() - startedAt;
  if (expectedLineCount !== null) {
    await browser.waitUntil(async () => (await readCodeLines(false)).count >= expectedLineCount, {
      timeout: 60000,
      interval: 100,
      timeoutMsg: `预览没有渲染出全部 ${expectedLineCount} 行: ${fileName}`,
    });
  }
  const allLinesMs = expectedLineCount === null ? null : Date.now() - startedAt;
  console.log(
    `[e2e][large-text-preview] ${fileName} firstLineMs=${firstLineMs} allLinesMs=${allLinesMs}`,
  );
  return { firstLineMs, allLinesMs };
}

/** 读取当前可见预览面板里的代码行；scrollToBottom 时先滚到底，再判断最后一行是否在可视区内。 */
async function readCodeLines(scrollToBottom: boolean): Promise<CodeLinesSnapshot> {
  if (scrollToBottom) {
    await browser.execute((paneTestId) => {
      const isVisible = (element: Element) => element.getClientRects().length > 0;
      const pane = [
        ...document.querySelectorAll<HTMLElement>(`[data-testid="${paneTestId}"]`),
      ].find(isVisible);
      const container = pane?.querySelector<HTMLElement>("div[data-language]");
      if (container) container.scrollTop = container.scrollHeight;
    }, TID_PREVIEW_PANE);
    await browser.pause(500);
  }
  return browser.execute(
    (paneTestId, marker) => {
      const empty = {
        ready: false,
        count: 0,
        maxLine: 0,
        contiguous: false,
        firstText: "",
        lastText: "",
        hasReplacementChar: false,
        hasMarker: false,
        lastLineVisible: false,
        tooLargeText: "",
      };
      // 前一个用例的预览可能仍隐藏挂在 DOM 里，只看当前可见的预览面板。
      const isVisible = (element: Element) => element.getClientRects().length > 0;
      const pane = [
        ...document.querySelectorAll<HTMLElement>(`[data-testid="${paneTestId}"]`),
      ].find(isVisible);
      if (!pane) return empty;
      const container = pane.querySelector<HTMLElement>("div[data-language]");
      if (!container) {
        // 修改前的版本在这里显示整页「文件超过 … 预览上限」。
        const text = pane.textContent ?? "";
        return { ...empty, tooLargeText: /KB/.test(text) ? text.trim() : "" };
      }
      const roots: ParentNode[] = [container];
      for (let index = 0; index < roots.length; index += 1) {
        for (const element of roots[index]!.querySelectorAll<HTMLElement>("*")) {
          if (element.shadowRoot) roots.push(element.shadowRoot);
        }
      }
      const codeLines = new Map<number, HTMLElement>();
      for (const root of roots) {
        for (const element of root.querySelectorAll<HTMLElement>("[data-line]")) {
          if (element.hasAttribute("data-column-number")) continue;
          codeLines.set(Number(element.getAttribute("data-line")), element);
        }
      }
      if (codeLines.size === 0) return empty;
      let maxLine = 0;
      let hasReplacementChar = false;
      let hasMarker = false;
      for (const [line, element] of codeLines) {
        maxLine = Math.max(maxLine, line);
        const text = element.textContent ?? "";
        if (text.includes("�")) hasReplacementChar = true;
        if (text.includes(marker)) hasMarker = true;
      }
      let contiguous = true;
      for (let line = 1; line <= maxLine; line += 1) {
        if (!codeLines.has(line)) {
          contiguous = false;
          break;
        }
      }
      const lastElement = codeLines.get(maxLine)!;
      const lastRect = lastElement.getBoundingClientRect();
      const containerRect = container.getBoundingClientRect();
      return {
        ready: codeLines.has(1),
        count: codeLines.size,
        maxLine,
        contiguous,
        firstText: codeLines.get(1)?.textContent ?? "",
        lastText: lastElement.textContent ?? "",
        hasReplacementChar,
        hasMarker,
        lastLineVisible:
          lastRect.height > 0 &&
          lastRect.top >= containerRect.top - 1 &&
          lastRect.bottom <= containerRect.bottom + 1,
        tooLargeText: "",
      };
    },
    TID_PREVIEW_PANE,
    LAST_LINE_MARKER,
  );
}

interface PartialHintLayout {
  text: string;
  title: string;
  className: string;
  width: number;
  truncated: boolean;
  leftOfOpenButton: boolean;
  openButtonFullyVisible: boolean;
  fileNameVisible: boolean;
  debug: unknown;
}

/** 读取顶栏部分显示提示，以及它和「打开」按钮、面包屑末段文件名的位置关系。 */
async function readPartialHint(): Promise<PartialHintLayout | null> {
  return browser.execute((hintTestId) => {
    const hint = [...document.querySelectorAll<HTMLElement>(`[data-testid="${hintTestId}"]`)].find(
      (element) => element.getClientRects().length > 0,
    );
    if (!hint) return null;
    const actions = hint.nextElementSibling as HTMLElement | null;
    const openButton = actions?.querySelector<HTMLElement>("button");
    const breadcrumb = hint.previousElementSibling as HTMLElement | null;
    const fileLabel = breadcrumb?.firstElementChild?.lastElementChild as HTMLElement | null;
    const hintRect = hint.getBoundingClientRect();
    const openRect = openButton?.getBoundingClientRect();
    const breadcrumbRect = breadcrumb?.getBoundingClientRect();
    const fileLabelRect = fileLabel?.getBoundingClientRect();
    return {
      text: hint.textContent ?? "",
      title: hint.getAttribute("title") ?? "",
      className: hint.className,
      width: hintRect.width,
      truncated: hint.scrollWidth > hint.clientWidth,
      leftOfOpenButton: Boolean(openRect && hintRect.right <= openRect.left + 1),
      openButtonFullyVisible: Boolean(
        openRect && openRect.width > 0 && openRect.right <= window.innerWidth,
      ),
      debug: {
        innerWidth: window.innerWidth,
        hint: [hintRect.left, hintRect.right],
        open: openRect ? [openRect.left, openRect.right] : null,
        breadcrumb: breadcrumbRect ? [breadcrumbRect.left, breadcrumbRect.right] : null,
        fileLabel: fileLabelRect ? [fileLabelRect.left, fileLabelRect.right] : null,
      },
      fileNameVisible: Boolean(
        breadcrumbRect &&
        fileLabelRect &&
        fileLabelRect.width > 0 &&
        fileLabelRect.left >= breadcrumbRect.left - 1 &&
        fileLabelRect.right <= breadcrumbRect.right + 1,
      ),
    };
  }, TID_PREVIEW_PANE_PARTIAL_HINT);
}

/** 限制部分显示提示所在顶栏行的最大宽度（null 恢复），模拟窄面板。 */
async function setPreviewHeaderMaxWidth(width: number | null) {
  const applied = await browser.execute(
    (hintTestId, maxWidth) => {
      const hint = [
        ...document.querySelectorAll<HTMLElement>(`[data-testid="${hintTestId}"]`),
      ].find((element) => element.getClientRects().length > 0);
      const header = hint?.parentElement;
      if (!header) return false;
      header.style.maxWidth = maxWidth === null ? "" : `${maxWidth}px`;
      return true;
    },
    TID_PREVIEW_PANE_PARTIAL_HINT,
    width,
  );
  expect(applied).toBe(true);
  await browser.pause(300);
}

async function waitForPartialHintLayout(
  predicate: (hint: PartialHintLayout) => boolean,
): Promise<PartialHintLayout> {
  let last: PartialHintLayout | null = null;
  try {
    await browser.waitUntil(
      async () => {
        last = await readPartialHint();
        return last !== null && predicate(last);
      },
      { timeout: 10000 },
    );
  } catch {
    throw new Error(`部分显示提示布局不符合预期: ${JSON.stringify(last)}`);
  }
  return last!;
}

/**
 * 经主进程 CDP 临时覆盖视口尺寸与像素比（null 恢复）。用于 2 倍清晰度截图和窄窗口布局检查。
 */
async function setViewportOverride(
  size: { width: number; height: number; scale: number } | null,
): Promise<void> {
  await browser.electron.execute(async (electron, nextSize) => {
    const window = electron.BrowserWindow.getAllWindows().find(
      (candidate) => candidate.isVisible() && candidate.webContents.getURL().startsWith("file://"),
    );
    if (!window) throw new Error("没有找到可见的 ZCode 窗口");
    const debuggerApi = window.webContents.debugger;
    if (!debuggerApi.isAttached()) debuggerApi.attach("1.3");
    if (nextSize) {
      await debuggerApi.sendCommand("Emulation.setDeviceMetricsOverride", {
        width: nextSize.width,
        height: nextSize.height,
        deviceScaleFactor: nextSize.scale,
        mobile: false,
      });
      return;
    }
    await debuggerApi.sendCommand("Emulation.clearDeviceMetricsOverride").catch(() => {});
    debuggerApi.detach();
  }, size);
  await browser.pause(800);
}

interface PartialBannerLayout {
  text: string;
  hasOpenButton: boolean;
  /** 横条完整落在预览滚动容器的可视区内。 */
  visibleInContainer: boolean;
  /** 横条顶部不高于最后一行代码的底部：接在最后一行之后。 */
  belowLastLine: boolean;
  debug: unknown;
}

/** 读取当前可见预览面板里的部分显示警告横条，以及它和最后一行代码的位置关系。 */
async function readPartialBanner(): Promise<PartialBannerLayout | null> {
  return browser.execute(
    (paneTestId, bannerTestId, openTestId) => {
      const isVisible = (element: Element) => element.getClientRects().length > 0;
      const pane = [
        ...document.querySelectorAll<HTMLElement>(`[data-testid="${paneTestId}"]`),
      ].find(isVisible);
      const banner = pane?.querySelector<HTMLElement>(`[data-testid="${bannerTestId}"]`);
      if (!pane || !banner || !isVisible(banner)) return null;
      const container = pane.querySelector<HTMLElement>("div[data-language]");
      const roots: ParentNode[] = container ? [container] : [];
      for (let index = 0; index < roots.length; index += 1) {
        for (const element of roots[index]!.querySelectorAll<HTMLElement>("*")) {
          if (element.shadowRoot) roots.push(element.shadowRoot);
        }
      }
      let lastLine: HTMLElement | null = null;
      let maxLine = 0;
      for (const root of roots) {
        for (const element of root.querySelectorAll<HTMLElement>("[data-line]")) {
          if (element.hasAttribute("data-column-number")) continue;
          const line = Number(element.getAttribute("data-line"));
          if (line > maxLine) {
            maxLine = line;
            lastLine = element;
          }
        }
      }
      const bannerRect = banner.getBoundingClientRect();
      const containerRect = container?.getBoundingClientRect();
      const lastRect = lastLine?.getBoundingClientRect();
      return {
        text: banner.textContent ?? "",
        hasOpenButton: Boolean(banner.querySelector(`[data-testid="${openTestId}"]`)),
        visibleInContainer: Boolean(
          containerRect &&
          bannerRect.height > 0 &&
          bannerRect.top >= containerRect.top - 1 &&
          bannerRect.bottom <= containerRect.bottom + 1,
        ),
        belowLastLine: Boolean(lastRect && bannerRect.top >= lastRect.bottom - 1),
        debug: {
          banner: [bannerRect.top, bannerRect.bottom],
          container: containerRect ? [containerRect.top, containerRect.bottom] : null,
          lastLine: lastRect ? [maxLine, lastRect.top, lastRect.bottom] : null,
        },
      };
    },
    TID_PREVIEW_PANE,
    TID_PREVIEW_PANE_PARTIAL_BANNER,
    TID_PREVIEW_PANE_PARTIAL_BANNER_OPEN,
  );
}

async function waitForPartialBanner(
  predicate: (banner: PartialBannerLayout) => boolean,
): Promise<PartialBannerLayout> {
  let last: PartialBannerLayout | null = null;
  try {
    await browser.waitUntil(
      async () => {
        await readCodeLines(true);
        last = await readPartialBanner();
        return last !== null && predicate(last);
      },
      { timeout: 15000 },
    );
  } catch {
    throw new Error(`部分显示警告横条不符合预期: ${JSON.stringify(last)}`);
  }
  return last!;
}

/**
 * 横条「打开」和顶栏「打开」主按钮执行同一个动作：两者都由 OpenSplitButton 的主按钮 handler 处理，
 * 本机文件在没有系统默认关联应用时走 openExternalFile → 主进程 shell.openPath。
 * 这里 mock shell.openPath，不在容器里真的拉起外部程序；先点横条，再点顶栏，两次调用参数一致。
 */
async function assertBannerOpenMatchesHeaderOpen(expectedPath: string) {
  // 有系统默认关联应用时主按钮会走 openFileWithApplication（直接 spawn 应用），无法安全 mock；
  // 先确认测试机没有默认关联，前提不成立时直接报错，不让用例去拉起外部程序。
  const applications = await browser.execute(
    async (path) =>
      (
        window as unknown as Window & {
          zcode: {
            getFileApplications(target: {
              path: string;
              pathKind: "file";
            }): Promise<Array<{ id: string; isDefault?: boolean }>>;
          };
        }
      ).zcode.getFileApplications({ path, pathKind: "file" }),
    expectedPath,
  );
  if (applications.some((application) => application.isDefault)) {
    throw new Error(
      `测试机为该文件配置了默认应用，无法安全断言打开动作: ${JSON.stringify(applications)}`,
    );
  }

  const openPath = await browser.electron.mock("shell", "openPath");
  await openPath.mockResolvedValue("");
  const waitForOpenPathCalls = async (count: number, source: string) => {
    await browser.waitUntil(
      async () => {
        await openPath.update();
        return openPath.mock.calls.length >= count;
      },
      { timeout: 10000, timeoutMsg: `点击${source}「打开」后没有调用 shell.openPath` },
    );
  };
  try {
    await browser.$(`[data-testid="${TID_PREVIEW_PANE_PARTIAL_BANNER_OPEN}"]`).click();
    await waitForOpenPathCalls(1, "横条");

    // 顶栏「打开」主按钮：部分显示提示右边按钮组里的第一个按钮。
    const marked = await browser.execute((hintTestId) => {
      const hint = [
        ...document.querySelectorAll<HTMLElement>(`[data-testid="${hintTestId}"]`),
      ].find((element) => element.getClientRects().length > 0);
      const button = hint?.nextElementSibling?.querySelector<HTMLElement>("button");
      button?.setAttribute("data-e2e-header-open", "");
      return Boolean(button);
    }, TID_PREVIEW_PANE_PARTIAL_HINT);
    expect(marked).toBe(true);
    await browser.$("[data-e2e-header-open]").click();
    await waitForOpenPathCalls(2, "顶栏");

    const calls = openPath.mock.calls as unknown[][];
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual([expectedPath]);
    expect(calls[1]).toEqual(calls[0]);
  } finally {
    await browser.electron.restoreAllMocks();
  }
}

/** 切换应用主题，等 <html> 的主题类生效。 */
async function setAppTheme(theme: "light" | "dark") {
  await browser.execute((value) => {
    const actions = (
      window as typeof window & { __testActions?: { setTheme?: (theme: string) => void } }
    ).__testActions;
    if (!actions?.setTheme) throw new Error("缺少主题测试入口");
    actions.setTheme(value);
  }, theme);
  await browser.waitUntil(
    async () =>
      browser.execute(
        // useTheme 只切换 dark 类，浅色主题就是没有 dark 类。
        (value) => document.documentElement.classList.contains("dark") === (value === "dark"),
        theme,
      ),
    { timeout: 10000, timeoutMsg: `主题没有切到 ${theme}` },
  );
  await browser.pause(500);
}

/** 当前可见预览面板的滚动容器滚到顶部或底部。 */
async function scrollPreviewTo(position: "top" | "bottom") {
  await browser.execute(
    (paneTestId, target) => {
      const pane = [
        ...document.querySelectorAll<HTMLElement>(`[data-testid="${paneTestId}"]`),
      ].find((element) => element.getClientRects().length > 0);
      const container = pane?.querySelector<HTMLElement>("div[data-language]");
      if (container) container.scrollTop = target === "top" ? 0 : container.scrollHeight;
    },
    TID_PREVIEW_PANE,
    position,
  );
  await browser.pause(800);
}

/** 深浅主题下，按 2 倍清晰度各截顶部和底部一张对照图，写到 dir。 */
async function captureThemeComparisonShots(dir: string, prefix: string) {
  await mkdir(dir, { recursive: true });
  try {
    await setViewportOverride({ width: SCREENSHOT_WIDTH, height: SCREENSHOT_HEIGHT, scale: 2 });
    for (const theme of ["dark", "light"] as const) {
      await setAppTheme(theme);
      await scrollPreviewTo("top");
      await captureViewportToFile(join(dir, `${prefix}-top-${theme}.png`));
      await scrollPreviewTo("bottom");
      await captureViewportToFile(join(dir, `${prefix}-bottom-${theme}.png`));
    }
  } finally {
    await setViewportOverride(null);
    await scrollPreviewTo("top");
  }
}

/** 按当前视口覆盖截图，写到 .e2e-artifacts/<label>.png。 */
async function captureViewport(label: string): Promise<void> {
  await captureViewportToFile(join(ARTIFACT_DIR, `${label}.png`));
}

async function captureViewportToFile(filePath: string): Promise<void> {
  const base64 = await browser.electron.execute(async (electron) => {
    const window = electron.BrowserWindow.getAllWindows().find(
      (candidate) => candidate.isVisible() && candidate.webContents.getURL().startsWith("file://"),
    );
    if (!window) return null;
    const result = (await window.webContents.debugger.sendCommand("Page.captureScreenshot", {
      format: "png",
    })) as { data: string };
    return result.data;
  });
  if (base64) await writeFile(filePath, Buffer.from(base64, "base64"));
}

async function openWorkspaceFileTree() {
  const alreadyOpen = await browser.execute(
    (panelTestId) => Boolean(document.querySelector(`[data-testid="${panelTestId}"]`)),
    TID_WORKSPACE_FILE_TREE_PANEL,
  );
  // 第二个用例复用已打开的文件树，workspace 行可能被面板挤出视口，不再重复点击入口。
  if (alreadyOpen) return;
  await openProjectFileTree(DEFAULT_WORKSPACE, {
    timeoutMsg: "没有找到工作区文件树入口",
  });
  await waitForTestIdByDom(TID_WORKSPACE_FILE_TREE_PANEL, {
    timeoutMsg: "文件树面板没有打开",
  });
}

async function typeWorkspaceFileTreeSearch(query: string) {
  await browser.waitUntil(
    async () =>
      browser.execute(
        (panelTestId, nextQuery) => {
          const panel = document.querySelector<HTMLElement>(`[data-testid="${panelTestId}"]`);
          const input = panel?.querySelector<HTMLInputElement>("input");
          if (!input) return false;
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
          setter?.call(input, nextQuery);
          input.dispatchEvent(new Event("input", { bubbles: true }));
          return true;
        },
        TID_WORKSPACE_FILE_TREE_PANEL,
        query,
      ),
    { timeout: 10000, timeoutMsg: "文件树搜索框不可输入" },
  );
}

async function clickWorkspaceFileTreeRow(path: string) {
  const rowTestId = testId(TID_WORKSPACE_FILE_TREE_ROW, path);
  await browser.waitUntil(
    async () =>
      browser.execute((currentRowTestId) => {
        const row = Array.from(document.querySelectorAll<HTMLElement>("[data-testid]")).find(
          (element) => element.dataset.testid === currentRowTestId,
        );
        row?.click();
        return Boolean(row);
      }, rowTestId),
    { timeout: 10000, timeoutMsg: `文件树没有可点击行: ${path}` },
  );
}

async function waitForWorkspaceFileTreeRow(path: string) {
  const rowTestId = testId(TID_WORKSPACE_FILE_TREE_ROW, path);
  await browser.waitUntil(
    async () =>
      browser.execute(
        (currentRowTestId) =>
          Array.from(document.querySelectorAll<HTMLElement>("[data-testid]")).some(
            (element) => element.dataset.testid === currentRowTestId,
          ),
        rowTestId,
      ),
    { timeout: 30000, timeoutMsg: `文件树搜索没有显示目标路径: ${path}` },
  );
}
