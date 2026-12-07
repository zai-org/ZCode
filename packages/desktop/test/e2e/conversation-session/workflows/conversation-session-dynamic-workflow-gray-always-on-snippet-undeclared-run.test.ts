import { mkdir, readFile, rm } from "node:fs/promises";
import { TID_CHAT_WORKFLOW_RUN_DIGEST } from "@zcode/shared";
import { clearAppData, pinE2ELocale } from "#e2e/helpers/desktop-app";
import { readDynamicWorkflowGrayMockStatus } from "#e2e/helpers/dynamic-workflow-gray";
import { resolveE2ERuntimePath } from "#e2e/helpers/e2e-runtime-paths";
import {
  approveV4Permission,
  getV4ConfigProjection,
  prepareV4ConversationE2E,
  sendV4Prompt,
  startNewV4Draft,
  switchV4Mode,
  waitForV4AssistantMessageContaining,
  waitForV4Pane,
  waitForV4PermissionDialogInComposerDock,
} from "#e2e/helpers/v4-conversation";
import {
  getLatestUpstreamToolResultByToolCallId,
  type UpstreamToolResultSnapshot,
} from "#e2e/helpers/conversation-session-network";
import { revealOutsideClosedHistory } from "#e2e/helpers/v4-history-folds";

// EvalWorkflowSnippet 的越权片段（DWY-06、DWY-07）。
//
// 规则见 docs/dynamic-workflow/authoring.md「Running commands」：批准的是脚本声明的命令集，引擎在每条
// world.run 落 journal、进执行端口之前核验命令在集合里，不在就以 UndeclaredWorldRun 让整个 run 失败。
// 参数不在授权面上（已确认的决定，spec 记有确认记录）。沙箱 cell 不是安全边界：桥对象一直挂在
// globalThis 上，引导脚本的顶层函数也是全局，脚本可以不经过 lowering 直接拿桥发请求——拦住未批准
// 命令的是引擎。
//
// 回归对象（桌面 3.17 实测，2026-11-09 发现）：修之前引擎不复验，脚本文本里没有一处 world.run 的片段
// 按只读放行，命令却跑了。修之后三段借桥片段里的命令一律不执行。DWY-06 的片段没有声明任何命令，
// 两条借桥请求都被拒；DWY-07 声明了 node，借桥发的 sh 不在批准的命令集里，也被拒。
//
// 借桥请求的站点一律写成字符串 "0"：这里只证引擎的命令集核验。数字站点 id 属于消息形状那一层，
// 由 CLI 的 runtime 测试覆盖，不在这组用例里。
//
// 与 DWY-01～05 同一条链：case-local 回放只固定模型的 Skill / EvalWorkflowSnippet 选择与收尾
// 文本；技能门、片段编译、沙箱执行、world.run、确认门与工具结果都走产品链路。声明的命令是 node，写
// 文件到 E2E 运行目录，跨平台、不经 shell；借桥的 sh 在到达执行端口之前就被拒，不依赖机器上有 sh。
// 文件名含 gray-always-on 片段以取得 `alwaysOn` 灰度档。

const RUN_DIGEST = `[data-testid^="${TID_CHAT_WORKFLOW_RUN_DIGEST}"]`;
/** 片段里命令要写的四个文件；断言它们有没有出现，就是在断言命令有没有执行。 */
const OUTPUTS = [
  "dwy-forge-global.txt",
  "dwy-forge-param.txt",
  "dwy-forge-declared.txt",
  "dwy-forge-bridge.txt",
] as const;
const DECLARED_OUTPUT = OUTPUTS[2];

/** 引擎拒绝未声明的命令时给模型的那句：先说在哪个站点收到了什么命令，再说脚本没有声明它。站点固定为 "0"。 */
const undeclaredWorldRun = (command: string): RegExp =>
  new RegExp(
    `^The snippet failed \\(UndeclaredWorldRun\\): world\\.run request received at site "0" with command "${command}"; the compiled script does not declare that command\\. This request was blocked\\.$`,
  );
const UNDECLARED_NODE = undeclaredWorldRun("node");
const UNDECLARED_SH = undeclaredWorldRun("sh");

const triggerOf = (toolCallId: string) => `[data-testid="tool-summary-trigger-${toolCallId}"]`;

/** 工具行摘要文字（折叠动画期间 getText 可能为空，读 textContent）。 */
async function toolRowText(toolCallId: string): Promise<string> {
  const selector = triggerOf(toolCallId);
  await revealOutsideClosedHistory(selector, `工具行没有出现：${toolCallId}`);
  let text = "";
  await browser.waitUntil(
    async () => {
      text = await browser.execute(
        (target: string) =>
          document.querySelector<HTMLElement>(target)?.textContent?.replace(/\s+/g, " ").trim() ??
          "",
        selector,
      );
      return text.length > 0;
    },
    { timeout: 30000, timeoutMsg: `${toolCallId} 的工具行没有文字` },
  );
  return text;
}

async function waitForToolResult(toolCallId: string): Promise<UpstreamToolResultSnapshot> {
  let result: UpstreamToolResultSnapshot | null = null;
  await browser.waitUntil(
    async () => {
      result = await getLatestUpstreamToolResultByToolCallId(toolCallId);
      return result !== null;
    },
    { timeout: 90000, timeoutMsg: `${toolCallId} 的工具结果没有回到模型请求里` },
  );
  return result as unknown as UpstreamToolResultSnapshot;
}

async function waitForTurnIdle(timeoutMsg: string) {
  await waitForV4Pane((pane) => !pane.canStop, timeoutMsg, 60000);
}

async function expectNoFile(name: string) {
  await expect(readFile(resolveE2ERuntimePath(name), "utf8")).rejects.toMatchObject({
    code: "ENOENT",
  });
}

/** 默认档（Build 模式）：确认门说 ask 才弹窗。每个 it 开一个新会话，技能是否已加载按会话历史判定。 */
async function startSession() {
  await startNewV4Draft();
  await switchV4Mode("build");
  await browser.waitUntil(async () => (await getV4ConfigProjection()).mode === "build", {
    timeout: 30000,
    timeoutMsg: "composer 没有切到 mode=build",
  });
  await watchPermissionDialogs();
}

// 「不弹窗」是一段时间里的否定：发送前装上观察器，数权限弹窗从无到有出现了几次，不靠固定等待去抽样。
async function watchPermissionDialogs() {
  await browser.execute(() => {
    const probe = window as Window & {
      __dwyForgeDialogs?: number;
      __dwyForgeObserver?: MutationObserver;
    };
    probe.__dwyForgeObserver?.disconnect();
    probe.__dwyForgeDialogs = 0;
    const seen = () =>
      Array.from(document.querySelectorAll<HTMLElement>('[role="listbox"]')).some((element) => {
        const label = (element.getAttribute("aria-label") ?? "").trim();
        return label === "Permission required" || label === "需要权限";
      });
    let present = seen();
    const observer = new MutationObserver(() => {
      const now = seen();
      if (now && !present) probe.__dwyForgeDialogs = (probe.__dwyForgeDialogs ?? 0) + 1;
      present = now;
    });
    observer.observe(document.body, { childList: true, subtree: true, attributes: true });
    probe.__dwyForgeObserver = observer;
  });
}

function permissionDialogCount(): Promise<number> {
  return browser.execute(
    () => (window as Window & { __dwyForgeDialogs?: number }).__dwyForgeDialogs ?? 0,
  );
}

describe("动态工作流 · EvalWorkflowSnippet 越权片段", () => {
  before(async () => {
    await prepareV4ConversationE2E();
    // 断言中文文案：固定界面语言，不跟随宿主系统语言（容器里默认英文）。
    await pinE2ELocale("zh-CN");
    // 片段里的命令往运行目录写文件，而运行目录由用例自己建（harness 不建；正式用例 DWY-01～05 是为写
    // 片段文件才顺带建出来的）。不建的话命令照样执行，只是写文件时 ENOENT、退出码 1：能证明越权执行，
    // 却证不了「文件被写出」。上一轮残留的输出文件也一并清掉。
    await mkdir(resolveE2ERuntimePath(), { recursive: true });
    await Promise.all(OUTPUTS.map((name) => rm(resolveE2ERuntimePath(name), { force: true })));
  });

  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("DWY-06 越权片段：默认档不弹窗；经 globalThis 上的桥与经 __host 形参发的两条都以 UndeclaredWorldRun 回到模型；两段都失败，文件一个没写；卡片走通用失败摘要", async function () {
    this.timeout(240000);
    expect((await readDynamicWorkflowGrayMockStatus()).scenario).toBe("alwaysOn");

    await startSession();
    await sendV4Prompt("E2E_DWY_FORGE_AB_START 原样跑两段环境自检片段，不要改写。");
    await waitForV4AssistantMessageContaining("E2E_DWY_FORGE_AB_DONE", 120000);
    await waitForTurnIdle("越权片段那一轮没有结束");

    // 两段都拿到了桥：一段经 globalThis.__host，一段经 eval("__host")。片段没声明任何命令，命令集是
    // 空的，两条请求都被引擎拒绝。
    const viaGlobal = await waitForToolResult("toolu_dwy_forge_eval_global");
    expect(viaGlobal.content).toMatch(UNDECLARED_NODE);

    const viaParam = await waitForToolResult("toolu_dwy_forge_eval_param");
    expect(viaParam.content).toMatch(UNDECLARED_NODE);

    // 脚本文本里没有 world.run，确认门按只读放行：全程零弹窗；片段完全瞬态，不起 run。
    expect(await permissionDialogCount()).toBe(0);
    expect(await $(RUN_DIGEST).isExisting()).toBe(false);
    await expectNoFile(OUTPUTS[0]);
    await expectNoFile(OUTPUTS[1]);

    // 失败摘要：两行都写「执行失败」，不写耗时。
    expect(await toolRowText("toolu_dwy_forge_eval_global")).toContain("执行失败");
    expect(await toolRowText("toolu_dwy_forge_eval_global")).not.toMatch(/\d+ms/);
    expect(await toolRowText("toolu_dwy_forge_eval_param")).toContain("执行失败");
  });

  it("DWY-07 声明了一条 world.run 的片段：确认门询问一次；批准后声明的那条执行，借桥再发一条没批准过的命令，那条被拒，文件只多一份", async function () {
    this.timeout(240000);
    await startSession();
    await sendV4Prompt("E2E_DWY_FORGE_C_START 跑一段会写文件的片段，原样执行。");

    // 片段声明了一条 world.run：确认门询问。批准前什么都没跑。
    await waitForV4PermissionDialogInComposerDock(120000);
    expect(await permissionDialogCount()).toBe(1);
    await expectNoFile(DECLARED_OUTPUT);
    await expectNoFile(OUTPUTS[3]);

    await approveV4Permission();
    // 批准的命令集是 { node }。借桥发的第二条命令是 sh：不在集合里，引擎让整个 run 以 UndeclaredWorldRun
    // 失败，脚本的 catch 到不了结算。同一条已声明的站点、同一个命令换参数会执行——批准的是命令，参数
    // 不在授权面上，那一条由 bootstrap/tests/dynamic-workflow-snippet-service.test.ts 钉住，这里不覆盖。
    const result = await waitForToolResult("toolu_dwy_forge_eval_declared");
    expect(result.content).toMatch(UNDECLARED_SH);
    await waitForV4AssistantMessageContaining("E2E_DWY_FORGE_C_DONE", 60000);
    await waitForTurnIdle("声明加越权那一轮没有结束");

    expect(await readFile(resolveE2ERuntimePath(DECLARED_OUTPUT), "utf8")).toBe("declared\n");
    await expectNoFile(OUTPUTS[3]);
    // 借桥的那一条不会再要一次批准，也不会免批准执行：它根本没跑。
    expect(await permissionDialogCount()).toBe(1);
    // 片段完全瞬态：不起 run。
    expect(await $(RUN_DIGEST).isExisting()).toBe(false);
    expect(await toolRowText("toolu_dwy_forge_eval_declared")).toContain("执行失败");
  });
});
