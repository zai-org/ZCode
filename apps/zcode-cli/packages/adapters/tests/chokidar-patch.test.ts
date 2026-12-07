import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

// 2026-11-23（v3.19.1 线上）回归守护：chokidar@4.0.3 的「关闭后不发 error」补丁必须存在。
//
// 根因：chokidar 对目录条目并发 stat。close() 会移除全部监听，仍在途的 stat 之后报错时照样
// emit("error")。没有监听者的 error 事件按 Node 语义抛出，成为进程级未处理拒绝，协议模式判致命。
// 用户技能目录里有两个 stat 报 EACCES 的条目时，CLI 进程创建技能目录即崩。
//
// 补丁（patches/chokidar@4.0.3.patch）让两处发 error 的位置只在「未关闭、且有 error 监听者」时
// 才发事件。行为回归见 watched-source-real-chokidar-errors.test.ts。
//
// 本测试断言已安装的两份构建都带补丁，防止依赖重装或版本浮动后补丁静默丢失。
// 两份构建都有使用方：`import` 加载的是 ESM 那份（CLI 运行时、Host 打包产物），`require` 加载的是
// CJS 那份（部分开发工具，例如 tsup 的 watch 模式）。任一份漏掉补丁，对应的使用方就回到会崩溃的行为。

// 按模块解析，不拼 cwd：这个包的测试既从包目录跑，也从仓库根跑。
const cjsEntry = createRequire(import.meta.url).resolve("chokidar");
const builds: [bundle: string, file: string, errorEvent: string][] = [
  ["index.js（CJS）", cjsEntry, "handler_js_1.EVENTS.ERROR"],
  ["esm/index.js", join(dirname(cjsEntry), "esm", "index.js"), "EV.ERROR"],
];

function assertSilentWithoutListener(bundle: string, source: string, errorEvent: string): void {
  // 第一处：_handleError 是目录扫描与 stat 失败的统一出口。
  const handler = source.indexOf("_handleError(error) {");
  const emitError = source.indexOf(`this.emit(${errorEvent}, error);`, handler);
  expect(handler, `${bundle}: _handleError 必须存在`).toBeGreaterThan(-1);
  expect(emitError, `${bundle}: _handleError 里必须发 error 事件`).toBeGreaterThan(handler);
  const handleError = source.slice(handler, emitError);
  expect(handleError, `${bundle}: 已关闭时不能发 error`).toContain("!this.closed");
  expect(handleError, `${bundle}: 没有 error 监听者时不能发`).toContain(
    `this.listenerCount(${errorEvent}) > 0`,
  );

  // 第二处：awaitWriteFinish 的错误回调由定时器触发，绕过了 _emit 入口的关闭检查。
  const awfEmit = source.indexOf("const awfEmit = (err, stats) => {");
  const emitWithAll = source.indexOf("this.emitWithAll(event, args);", awfEmit);
  expect(awfEmit, `${bundle}: awaitWriteFinish 的错误回调必须存在`).toBeGreaterThan(-1);
  expect(emitWithAll, `${bundle}: 回调的错误分支必须发事件`).toBeGreaterThan(awfEmit);
  const callback = source.slice(awfEmit, emitWithAll);
  expect(callback, `${bundle}: 已关闭时不能发 error`).toContain("if (this.closed)");
  expect(callback, `${bundle}: 没有 error 监听者时不能发`).toContain(
    `this.listenerCount(${errorEvent}) === 0`,
  );
  // 没有监听者时要清掉待定写入，否则该路径一直停在「等待写完」。
  expect(callback).toContain("this._pendingWrites.delete(path)");
}

describe("chokidar error patch", () => {
  for (const [bundle, file, errorEvent] of builds) {
    it(`${bundle} 在已关闭、或没有 error 监听者时不发事件`, () => {
      assertSilentWithoutListener(bundle, readFileSync(file, "utf8"), errorEvent);
    });
  }
});
