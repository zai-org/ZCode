// 经设备的 source-settings attachment 调用 Window Host 暴露的频道（设置页远端设备 Scope 使用的同一种连接，
// docs/git/worktree.md §6.1）。Direct URL 设备不在设置页的设备选择中（设备来自远程设备管理快照），
// 用例经平台入口申请 attachment，再复用它的端口按 RPC 编码直接调用。
import { BufferReader, BufferWriter, deserialize, serialize, VSBuffer } from "@zcode/rpc";
import { InternalChannels } from "@zcode/shared";

interface SourceSettingsRpcProbe {
  sourceServerId: string;
  port?: MessagePort;
  call(request: number[], prefixes: number[][]): Promise<number[]>;
}
declare global {
  interface Window {
    __sourceSettingsRpcProbe?: SourceSettingsRpcProbe;
  }
}
// 与 renderer 的 ChannelClient（从 0 递增）和项目探针（-9400 起）错开。
let requestId = -9800;

/** 申请一个新的 source-settings attachment，并保存 main 投递给 renderer 的端口。 */
export async function attachSourceSettingsRpcProbe(sourceServerId: string): Promise<void> {
  await browser.execute(
    (type, id) => {
      const probe: SourceSettingsRpcProbe = {
        sourceServerId: id,
        call(request, prefixes) {
          const target = probe.port;
          if (!target) throw new Error("source-settings port unavailable");
          return new Promise((resolve) => {
            const receive = (event: MessageEvent) => {
              if (!(event.data instanceof Uint8Array)) return;
              if (
                !prefixes.some((prefix) =>
                  prefix.every((byte, index) => event.data[index] === byte),
                )
              )
                return;
              target.removeEventListener("message", receive);
              resolve(Array.from(event.data));
            };
            target.addEventListener("message", receive);
            target.postMessage(Uint8Array.from(request));
          });
        },
      };
      // renderer 自己的处理器也会收到同一个端口并建立 ChannelClient；两边共用端口，按请求 ID 区分响应。
      const capture = (event: MessageEvent) => {
        const data = event.data as { type?: string; sourceServerId?: string } | null;
        if (data?.type !== type || data.sourceServerId !== id || !event.ports[0]) return;
        probe.port = event.ports[0];
        window.removeEventListener("message", capture);
      };
      window.addEventListener("message", capture);
      window.__sourceSettingsRpcProbe = probe;
      const platform = (
        window as unknown as {
          zcode?: { requestSourceSettingsAttachment?(sourceServerId: string): Promise<unknown> };
        }
      ).zcode;
      if (!platform?.requestSourceSettingsAttachment)
        throw new Error("requestSourceSettingsAttachment unavailable");
      void platform.requestSourceSettingsAttachment(id);
    },
    InternalChannels.SourceSettingsServicePort,
    sourceServerId,
  );
  await browser.waitUntil(
    () => browser.execute(() => Boolean(window.__sourceSettingsRpcProbe?.port)),
    { timeout: 30_000, timeoutMsg: "没有收到 source-settings attachment 端口" },
  );
}

export async function callSourceSettings<T>(
  channel: string,
  command: string,
  args: unknown[] = [],
): Promise<T> {
  const id = requestId--;
  const writer = new BufferWriter();
  serialize(writer, [100, id, channel, command]);
  serialize(writer, args);
  const prefixes = [201, 202, 203].map((type) => {
    const prefix = new BufferWriter();
    serialize(prefix, [type, id]);
    return Array.from(prefix.buffer.buffer);
  });
  const response = await browser.execute(
    (request, prefixes) => window.__sourceSettingsRpcProbe!.call(request, prefixes),
    Array.from(writer.buffer.buffer),
    prefixes,
  );
  const reader = new BufferReader(VSBuffer.wrap(Uint8Array.from(response)));
  const header = deserialize(reader) as [number, number];
  const body = deserialize(reader);
  if (header[0] !== 201) throw new Error(typeof body === "string" ? body : body.message);
  return body as T;
}
