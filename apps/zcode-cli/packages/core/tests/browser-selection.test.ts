import { describe, expect, it } from "vitest";
import {
  defaultBrowserPreference,
  selectBrowserForUrl,
  selectDefaultBrowser,
  type BrowserInfo,
} from "../src/browser-client/index.js";

function info(
  id: string,
  type: BrowserInfo["type"],
  metadata?: Record<string, string>,
): BrowserInfo {
  return {
    id,
    generation: 1,
    type,
    name: id,
    capabilities: {},
    ...(metadata ? { metadata } : {}),
  };
}

describe("browser backend selection", () => {
  const iab = info("iab-1", "iab");
  const extension = info("ext-1", "extension");
  const preferredExtension = info("ext-2", "extension", { preferred: "true" });
  const cdp = info("cdp-1", "cdp");

  it("selects the default browser by backend priority", () => {
    expect(selectDefaultBrowser([cdp, extension, preferredExtension, iab])).toBe(iab);
    expect(selectDefaultBrowser([cdp, extension, preferredExtension])).toBe(preferredExtension);
    expect(selectDefaultBrowser([cdp, extension])).toBe(extension);
    expect(selectDefaultBrowser([cdp])).toBe(cdp);
    expect(selectDefaultBrowser([])).toBeUndefined();
    expect(
      selectDefaultBrowser([
        extension,
        info("ext-live", "extension", { profileIsLastUsed: "true" }),
      ])?.id,
    ).toBe("ext-live");
    expect(
      selectDefaultBrowser([extension, info("ext-first", "extension", { profileOrdering: "0" })])
        ?.id,
    ).toBe("ext-first");
  });

  it("routes localhost and file targets to IAB", () => {
    const tabs = new Map<string, string[]>();
    expect(selectBrowserForUrl([extension, iab], "http://localhost:3000", tabs)).toBe(iab);
    expect(selectBrowserForUrl([extension, iab], "file:///tmp/index.html", tabs)).toBe(iab);
  });

  it("ranks existing tabs by exact, path, host, then host hierarchy", () => {
    const infos = [iab, extension, preferredExtension, cdp];
    const exact = new Map<string, string[]>([
      [iab.id, ["https://example.com/other"]],
      [extension.id, ["https://example.com/app?q=1#old"]],
      [preferredExtension.id, ["https://child.example.com/app"]],
    ]);
    expect(selectBrowserForUrl(infos, "https://example.com/app?q=1#new", exact)).toBe(extension);

    const samePath = new Map<string, string[]>([
      [iab.id, ["https://example.com/app?other=1"]],
      [extension.id, ["https://example.com/other"]],
    ]);
    expect(selectBrowserForUrl(infos, "https://example.com/app?q=1", samePath)).toBe(iab);

    const hierarchy = new Map<string, string[]>([
      [extension.id, ["https://www.example.com/home"]],
      [preferredExtension.id, ["https://unrelated.test/"]],
    ]);
    expect(selectBrowserForUrl(infos, "https://example.com/path", hierarchy)).toBe(extension);
  });

  it("uses backend priority to break equal matches and rejects bad multi-backend URLs", () => {
    const equal = new Map<string, string[]>([
      [iab.id, ["https://example.com/"]],
      [preferredExtension.id, ["https://example.com/"]],
    ]);
    expect(selectBrowserForUrl([preferredExtension, iab], "https://example.com/", equal)).toBe(iab);
    expect(() => selectBrowserForUrl([iab, extension], "not a url", new Map())).toThrow(
      /Invalid browser target URL/,
    );
  });

  it("does not treat single-label hosts as parent/child hostnames", () => {
    expect(
      selectBrowserForUrl(
        [cdp, extension],
        "https://x.localhost/",
        new Map([[cdp.id, ["https://localhost/"]]]),
      ),
    ).toBe(extension);
  });

  describe("user default-browser setting", () => {
    const prefer = (name: string) => ({ defaultBrowserName: name });
    const chromePref = prefer("Google Chrome");
    const iabP = info("iab-1", "iab", chromePref);
    const chromeP = info("ext-chrome", "extension", {
      ...chromePref,
      browserName: "Google Chrome",
    });
    const preferredChromeP = info("ext-chrome-2", "extension", {
      ...chromePref,
      browserName: "Google Chrome",
      preferred: "true",
    });
    const edgeP = info("ext-edge", "extension", { ...chromePref, browserName: "Microsoft Edge" });

    it("selects only the chosen browser by default and never falls back to IAB or another browser", () => {
      expect(selectDefaultBrowser([iabP, edgeP, chromeP])).toBe(chromeP);
      expect(selectDefaultBrowser([iabP, chromeP, preferredChromeP])).toBe(preferredChromeP);
      expect(selectDefaultBrowser([iabP, edgeP])).toBeUndefined();
      expect(defaultBrowserPreference([iabP])).toBe("Google Chrome");
    });

    it("routes local targets and other backends' tab matches to the chosen browser", () => {
      const tabs = new Map<string, string[]>([
        [iabP.id, ["https://example.com/"]],
        [edgeP.id, ["https://example.com/"]],
      ]);
      const infos = [iabP, edgeP, chromeP];
      expect(selectBrowserForUrl(infos, "http://localhost:3000", new Map())).toBe(chromeP);
      expect(selectBrowserForUrl(infos, "file:///tmp/index.html", new Map())).toBe(chromeP);
      expect(selectBrowserForUrl(infos, "https://example.com/", tabs)).toBe(chromeP);
      expect(() => selectBrowserForUrl([iabP, edgeP], "https://example.com/", tabs)).toThrow(
        /No browser backend is available/,
      );
    });

    it("selects Edge when Edge is the chosen browser", () => {
      const edgePref = prefer("Microsoft Edge");
      const chromeE = info("ext-chrome", "extension", {
        ...edgePref,
        browserName: "Google Chrome",
      });
      const edgeE = info("ext-edge", "extension", { ...edgePref, browserName: "Microsoft Edge" });
      expect(selectDefaultBrowser([chromeE, edgeE])).toBe(edgeE);
    });

    it("keeps the original rules when no browser is chosen", () => {
      expect(defaultBrowserPreference([iab, extension])).toBeUndefined();
      expect(selectDefaultBrowser([extension, iab])).toBe(iab);
      expect(selectBrowserForUrl([extension, iab], "http://localhost:3000", new Map())).toBe(iab);
    });
  });
});
